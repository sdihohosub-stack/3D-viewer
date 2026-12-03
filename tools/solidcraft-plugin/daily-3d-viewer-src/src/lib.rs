//! Daily Design 3D/AR viewer publisher for SolidCraft.
//!
//! The plugin has no network access (SolidCraft gives plugins none). It exports the open design
//! as GLB + USDZ + STEP into the granted Google Drive folder (`DAILY 3D DESIGN`) and drops a small
//! request file in `_3d_viewer/requests/`. The PC helper (`daily-3d-helper`) picks the request up,
//! encrypts the model and publishes it to the viewer, then writes `_3d_viewer/info.json`, which this
//! plugin reads to show the project's link and password.

wit_bindgen::generate!({ path: "wit", world: "panel-plugin" });

use craft::plugin::types::{FieldFailure, PluginError};
use craft::plugin::types::{Datum, Value as UiValue};
use craft::plugin::ui::{
    ButtonSpec, Column, Declarations, DockZone, Field, FieldKind, FormSpec, Layout, Node, PanelSpec, SelectionMode, TableSpec,
    UiEvent, Widget,
};
use craft::plugin::{clock, commands, files, forms, log, ui};
use exports::craft::plugin::entry::Guest;
use serde_json::{Value, json};

const GRANT: &str = "drive";
const REQ_DIR: &str = "_3d_viewer/requests";
const INFO: &str = "_3d_viewer/info.json";

struct Plugin;

impl Guest for Plugin {
    fn execute(entry: String, params: String) -> Result<String, PluginError> {
        let p: Value = serde_json::from_str(&params).map_err(|e| invalid("params", e))?;
        match entry.as_str() {
            "publish" => publish(&p),
            "status" => status(&p),
            "password" => password(&p),
            "panel" => {
                let _ = ui::show_panel(PANEL, true);
                refresh_panel(None, None)
            }
            "rename" => rename(&p),
            "panel-refresh" => refresh_panel(event_row(&p).as_deref(), None),
            "panel-select" | "panel-edit" => refresh_panel(event_row(&p).as_deref(), None),
            // copy-only fields: typing there changes nothing; [새로고침] restores them
            "panel-keep" => Ok(json!({}).to_string()),
            "panel-password" => panel_password(&p),
            "panel-rename" => panel_rename(&p),
            _ => Err(invalid("entry", format!("no entry `{entry}`"))),
        }
    }
}

fn invalid(field: &str, reason: impl ToString) -> PluginError {
    PluginError::InvalidInput(FieldFailure { field: field.into(), reason: reason.to_string() })
}

/// A file or folder name that is safe on Windows and in Google Drive.
fn clean(field: &str, s: &str) -> Result<String, PluginError> {
    let t: String = s
        .trim()
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() { '_' } else { c })
        .collect();
    let t = t.trim_matches(|c: char| c == '.' || c.is_whitespace()).to_string();
    if t.is_empty() {
        return Err(invalid(field, "비어 있습니다. 이름을 입력해 주세요."));
    }
    if t.starts_with('_') {
        return Err(invalid(field, "'_'로 시작하는 이름은 쓸 수 없습니다."));
    }
    if t.chars().count() > 80 {
        return Err(invalid(field, "80자 이하로 입력해 주세요."));
    }
    Ok(t)
}

fn str_param<'a>(p: &'a Value, key: &str) -> &'a str {
    p.get(key).and_then(Value::as_str).unwrap_or("")
}

fn run(cmd: &str, args: Value) -> Result<Value, PluginError> {
    let reply = commands::run(cmd, &args.to_string())?;
    Ok(serde_json::from_str(&reply).unwrap_or(Value::Null))
}

/// The design's file name without folders or extension, when it has been saved.
fn design_stem() -> Option<String> {
    let info = run("doc.info", json!({})).ok()?;
    let path = info.get("path")?.as_str()?;
    let file = path.rsplit(['/', '\\']).next()?;
    let stem = file.rsplit_once('.').map(|(a, _)| a).unwrap_or(file);
    if stem.is_empty() { None } else { Some(stem.to_string()) }
}

/// Overall size in mm as [width X, height Z, depth Y] (the viewer stands the model Z-up).
fn overall_size() -> Option<[f64; 3]> {
    let m = run("inspect.measure", json!({})).ok()?;
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for b in m.get("bodies")?.as_array()? {
        let bb = match b.get("bbox") {
            Some(v) => v,
            None => continue,
        };
        let (Some(mn), Some(mx)) = (bb.get("min").and_then(Value::as_array), bb.get("max").and_then(Value::as_array)) else { continue };
        for i in 0..3 {
            if let (Some(a), Some(z)) = (mn.get(i).and_then(Value::as_f64), mx.get(i).and_then(Value::as_f64)) {
                lo[i] = lo[i].min(a);
                hi[i] = hi[i].max(z);
            }
        }
    }
    if !lo.iter().chain(hi.iter()).all(|v| v.is_finite()) {
        return None;
    }
    let r = |v: f64| (v * 10.0).round() / 10.0;
    Some([r(hi[0] - lo[0]), r(hi[2] - lo[2]), r(hi[1] - lo[1])])
}

fn read_info() -> Value {
    match files::read_file(GRANT, INFO) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    }
}

fn project_line(info: &Value, project: &str) -> Option<String> {
    let pr = info.get("projects")?.get(project)?;
    Some(format!(
        "링크 {} · 비밀번호 {}",
        pr.get("url").and_then(Value::as_str).unwrap_or("?"),
        pr.get("password").and_then(Value::as_str).unwrap_or("?")
    ))
}

fn request_id() -> String {
    format!("{:020}", clock::now())
}

fn is_preview() -> bool {
    run("plugin.preview", json!({}))
        .ok()
        .and_then(|v| v.get("preview").and_then(Value::as_bool))
        .unwrap_or(false)
}

fn write_request(kind: &str, body: Value) -> Result<String, PluginError> {
    write_request_with_id(&request_id(), kind, body)
}

fn write_request_with_id(id: &str, kind: &str, body: Value) -> Result<String, PluginError> {
    let id = id.to_string();
    let mut body = body;
    body["type"] = json!(kind);
    body["id"] = json!(id);
    body["clock"] = json!(clock::now());
    let path = format!("{REQ_DIR}/{id}-{kind}.json");
    files::write_file(GRANT, &path, serde_json::to_string_pretty(&body).unwrap_or_default().as_bytes())?;
    Ok(id)
}

fn publish(p: &Value) -> Result<String, PluginError> {
    let project = clean("project", str_param(p, "project"))?;
    let sub = str_param(p, "folder").trim().to_string();
    let sub = if sub.is_empty() { String::new() } else { clean("folder", &sub)? };
    let name = match str_param(p, "name").trim() {
        "" => design_stem().ok_or_else(|| invalid("name", "저장하지 않은 설계입니다. 모델 이름을 입력해 주세요."))?,
        n => n.to_string(),
    };
    let name = clean("name", &name)?;
    // Chord tolerance in mm (how far a facet may stand off a curved face). SolidCraft's own
    // "standard" quality is relative to each body's size and can give 100 MB+ files for an
    // assembly, which phones and GitHub Pages cannot take; a fixed chord keeps them small.
    let chord = match str_param(p, "quality") {
        "light" => 0.2,
        "fine" => 0.05,
        _ => 0.1,
    };

    // The dialog's live preview runs this entry on a scratch design: export nothing there.
    if is_preview() {
        return Ok(json!({"message": "실행을 누르면 내보내고 게시를 요청합니다"}).to_string());
    }
    let dir = if sub.is_empty() { project.clone() } else { format!("{project}/{sub}") };
    // SolidCraft cannot create folders, so export into `_3d_viewer` (made by the PC helper);
    // the helper moves the files into DAILY 3D DESIGN/<project>/<folder>/ after publishing.
    let id = request_id();
    let stage = format!("_3d_viewer/{id}");
    let base = format!("grant:{GRANT}/{stage}");
    log::log(log::Level::Info, &format!("{dir}/{name} 내보내는 중"));

    run("file.export", json!({"path": format!("{base}.glb"), "format": "glb", "chord": chord}))?;
    run("file.export", json!({"path": format!("{base}.usdz"), "format": "usd", "purpose": "distribution", "chord": chord}))?;
    let with_step = p.get("step").and_then(Value::as_bool).unwrap_or(true);
    if with_step {
        run("file.export_step", json!({"path": format!("{base}.step")}))?;
    }

    let size = overall_size();
    let id = write_request_with_id(
        &id,
        "publish",
        json!({
            "project": project, "folder": sub, "name": name, "target_dir": dir,
            "staged": {
                "glb": format!("{stage}.glb"), "usdz": format!("{stage}.usdz"),
                "step": if with_step { json!(format!("{stage}.step")) } else { Value::Null },
            },
            "size_mm": size,
        }),
    )?;

    let info = read_info();
    let msg = match project_line(&info, &project) {
        Some(line) => format!("게시 요청을 보냈습니다. 1~2분 뒤 반영됩니다 · {line}"),
        None => "게시 요청을 보냈습니다. 새 프로젝트는 1~2분 뒤 '링크·비밀번호 보기'에서 링크와 비밀번호를 확인할 수 있습니다".to_string(),
    };
    // The status bar shows the last warning of an edit entry: use it to show the link.
    log::log(log::Level::Warn, &msg);
    let _ = ui::show_panel(PANEL, true);
    let _ = refresh_panel(Some(&project), Some(format!("⏳ 게시 요청을 보냈습니다: {project} / {name} · 1~2분 뒤 [새로고침]")));
    Ok(json!({"request": id, "project": project, "model": name, "message": msg}).to_string())
}

fn status(p: &Value) -> Result<String, PluginError> {
    let info = read_info();
    if info.is_null() {
        return Ok(json!({
            "상태": "아직 도우미 프로그램이 정보를 만들지 않았습니다. PC 도우미가 실행 중인지 확인해 주세요."
        })
        .to_string());
    }
    let want = str_param(p, "project").trim();
    let mut out = serde_json::Map::new();
    if let Some(projects) = info.get("projects").and_then(Value::as_object) {
        for (name, pr) in projects {
            if !want.is_empty() && name != want {
                continue;
            }
            out.insert(
                name.clone(),
                json!({
                    "링크": pr.get("url"),
                    "비밀번호": pr.get("password"),
                    "모델 수": pr.get("models"),
                    "마지막 갱신": pr.get("updated"),
                }),
            );
        }
    }
    let mut res = json!({"프로젝트": out});
    if let Some(last) = info.get("last") {
        res["최근 처리"] = last.clone();
    }
    if let Some(t) = info.get("helper_seen") {
        res["도우미 확인 시각"] = t.clone();
    }
    Ok(res.to_string())
}

fn password(p: &Value) -> Result<String, PluginError> {
    if is_preview() {
        return Ok(json!({"message": "실행을 누르면 비밀번호 변경을 요청합니다"}).to_string());
    }
    let project = clean("project", str_param(p, "project"))?;
    let new_pw = str_param(p, "new_password").trim().to_string();
    let norm: String = new_pw.to_uppercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    if !new_pw.is_empty() && norm.len() < 8 {
        return Err(invalid("new_password", "영문·숫자 8자 이상으로 입력하거나, 비워 두면 자동으로 만듭니다."));
    }
    if !new_pw.is_empty() && norm.len() != new_pw.chars().filter(|c| !matches!(c, '-' | ' ')).count() {
        return Err(invalid("new_password", "영문과 숫자만 쓸 수 있습니다(하이픈은 무시됩니다)."));
    }
    let id = write_request("password", json!({"project": project, "password": new_pw}))?;
    let msg = format!("⏳ {project} 비밀번호 변경 요청을 보냈습니다 · 1~2분 뒤 패널의 [새로고침]으로 확인해 주세요");
    let _ = refresh_panel(Some(&project), Some(msg.clone()));
    Ok(json!({"request": id, "message": msg}).to_string())
}

fn rename(p: &Value) -> Result<String, PluginError> {
    if is_preview() {
        return Ok(json!({"message": "실행을 누르면 이름 변경을 요청합니다"}).to_string());
    }
    let from = clean("project", str_param(p, "project"))?;
    let to = clean("new_name", str_param(p, "new_name"))?;
    if from == to {
        return Err(invalid("new_name", "지금 이름과 같습니다. 새 이름을 입력해 주세요."));
    }
    let id = write_request("rename", json!({"from": from, "to": to}))?;
    let msg = format!("⏳ 프로젝트 이름 변경 요청: {from} → {to} · 1~2분 뒤 [새로고침]");
    let _ = refresh_panel(Some(&to), Some(msg.clone()));
    Ok(json!({"request": id, "message": msg}).to_string())
}

// ---------------------------------------------------------------- docked panel

const PANEL: &str = "viewer";
const DASHBOARD: &str = "http://127.0.0.1:47391/";

impl exports::craft::plugin::ui_provider::Guest for Plugin {
    fn describe() -> Declarations {
        declarations()
    }
    fn on_event(_event: UiEvent) -> Result<(), PluginError> {
        Ok(())
    }
    fn on_enter(_workspace: String) -> Result<(), PluginError> {
        Ok(())
    }
    fn on_exit(_workspace: String) -> Result<(), PluginError> {
        Ok(())
    }
}

/// Must match `runtime.ui` in plugin.json exactly.
fn declarations() -> Declarations {
    let col = |key: &str, label: &str| Column { key: key.into(), label: label.into(), unit: None };
    let btn = |label: &str, entry: &str| ButtonSpec { label: label.into(), icon: None, entry: entry.into() };
    let field = |key: &str, label: &str, on_change: Option<&str>| Field {
        key: key.into(),
        label: label.into(),
        kind: FieldKind::Text,
        choices: vec![],
        on_change: on_change.map(str::to_string),
    };
    Declarations {
        ui_version: 1,
        panels: vec![PanelSpec {
            id: PANEL.into(),
            title: "3D 뷰어".into(),
            zones: vec![DockZone::Right, DockZone::Bottom],
            layout: Layout {
                root: 0,
                nodes: vec![
                    Node { widget: Widget::Group(vec![1, 2, 3, 4, 5]) },
                    Node {
                        widget: Widget::Toolbar(vec![
                            btn("새로고침", "panel-refresh"),
                            btn("비밀번호 변경…", "panel-password"),
                            btn("이름 변경…", "panel-rename"),
                        ]),
                    },
                    Node {
                        widget: Widget::Table(TableSpec {
                            bind: "/projects".into(),
                            row_id: "id".into(),
                            columns: vec![
                                col("name", "프로젝트"),
                                col("state", "상태"),
                                col("password", "비밀번호"),
                                col("url", "링크"),
                                col("models", "모델 수"),
                            ],
                            select: SelectionMode::Single,
                            on_select: Some("panel-select".into()),
                            on_edit: Some("panel-edit".into()),
                        }),
                    },
                    Node { widget: Widget::Text("▼ 선택한 프로젝트 — 칸을 클릭하고 Ctrl+A, Ctrl+C로 복사하세요".into()) },
                    Node {
                        widget: Widget::Form(FormSpec {
                            bind: "/sel".into(),
                            fields: vec![
                                field("name", "프로젝트", None),
                                field("url", "링크", Some("panel-keep")),
                                field("password", "비밀번호", Some("panel-keep")),
                                field("state", "상태", None),
                            ],
                        }),
                    },
                    Node { widget: Widget::Text(format!("썸네일·상세 보기: 크롬에서 {DASHBOARD}")) },
                ],
            },
        }],
        workspaces: vec![],
    }
}

fn text(path: String, v: impl Into<String>) -> Datum {
    Datum { path, value: UiValue::Text(v.into()) }
}

/// Fill the panel's table from `_3d_viewer/info.json` (written by the PC helper).
fn refresh_panel(selected: Option<&str>, note: Option<String>) -> Result<String, PluginError> {
    let info = read_info();
    let mut data = Vec::new();
    let jobs: Vec<Value> = info.get("jobs").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut names: Vec<String> = info
        .get("projects")
        .and_then(Value::as_object)
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default();
    names.sort();
    let state_of = |name: &str| -> String {
        for j in &jobs {
            if j.get("project").and_then(Value::as_str) != Some(name) {
                continue;
            }
            let st = j.get("status").and_then(Value::as_str).unwrap_or("");
            let step = j.get("step").and_then(Value::as_str).unwrap_or("");
            return match st {
                "queued" => "⏳ 대기 중".into(),
                "processing" => format!("⏳ {step}"),
                "done" => format!("✓ 완료 {}", j.get("finished").and_then(Value::as_str).map(short_time).unwrap_or_default()),
                "failed" => format!("✕ 실패: {}", j.get("error").and_then(Value::as_str).unwrap_or("")),
                _ => String::new(),
            };
        }
        String::new()
    };
    for (i, name) in names.iter().enumerate() {
        let pr = &info["projects"][name];
        let base = format!("/projects/{i}");
        data.push(text(format!("{base}/id"), name.clone()));
        data.push(text(format!("{base}/name"), name.clone()));
        data.push(text(format!("{base}/state"), state_of(name)));
        data.push(text(format!("{base}/password"), pr.get("password").and_then(Value::as_str).unwrap_or("")));
        data.push(text(format!("{base}/url"), pr.get("url").and_then(Value::as_str).unwrap_or("")));
        data.push(Datum { path: format!("{base}/models"), value: UiValue::Integer(pr.get("models").and_then(Value::as_i64).unwrap_or(0)) });
    }
    // jobs for projects not created yet (first publish of a new project)
    let mut i = names.len();
    for j in &jobs {
        let pj = j.get("project").and_then(Value::as_str).unwrap_or("");
        let st = j.get("status").and_then(Value::as_str).unwrap_or("");
        if pj.is_empty() || names.iter().any(|n| n == pj) || !(st == "queued" || st == "processing") {
            continue;
        }
        let base = format!("/projects/{i}");
        data.push(text(format!("{base}/id"), format!("~{pj}")));
        data.push(text(format!("{base}/name"), pj.to_string()));
        data.push(text(format!("{base}/state"), format!("⏳ {} (새 프로젝트)", j.get("step").and_then(Value::as_str).unwrap_or(""))));
        data.push(text(format!("{base}/password"), "만드는 중…"));
        data.push(text(format!("{base}/url"), "만드는 중…"));
        data.push(Datum { path: format!("{base}/models"), value: UiValue::Integer(0) });
        names.push(pj.to_string());
        i += 1;
    }
    // the "selected project" form: full link and password, easy to copy
    let sel = selected.map(|r| r.trim_start_matches('~').to_string()).filter(|r| !r.is_empty());
    let (sn, su, sp, ss) = match sel.as_deref() {
        Some(name) => match info.get("projects").and_then(|o| o.get(name)) {
            Some(pr) => (
                name.to_string(),
                pr.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
                pr.get("password").and_then(Value::as_str).unwrap_or("").to_string(),
                state_of(name),
            ),
            None => (name.to_string(), "만드는 중…".into(), "만드는 중…".into(), state_of(name)),
        },
        None => ("(표에서 프로젝트를 클릭하세요)".into(), String::new(), String::new(), String::new()),
    };
    data.push(text("/sel/name".into(), sn));
    data.push(text("/sel/url".into(), su));
    data.push(text("/sel/password".into(), sp));
    data.push(text("/sel/state".into(), ss));
    let _ = ui::clear_data(PANEL);
    ui::set_data(PANEL, &data)?;
    if info.is_null() {
        log::log(log::Level::Warn, "PC 도우미 정보가 없습니다. 도우미가 실행 중인지 확인해 주세요");
    } else if let Some(n) = note {
        log::log(log::Level::Warn, &n);
    }
    Ok(json!({"projects": names.len()}).to_string())
}

fn short_time(iso: &str) -> String {
    // "2026-12-03T04:40:53.460Z" -> "12-03 04:40" (UTC; the dashboard shows local time)
    iso.get(5..16).map(|s| s.replace('T', " ")).unwrap_or_default()
}

fn event_row(p: &Value) -> Option<String> {
    p.get("row").and_then(Value::as_str).map(str::to_string)
}


fn selected_project(p: &Value) -> Option<String> {
    event_row(p).filter(|r| !r.is_empty() && !r.starts_with('~'))
}

/// Toolbar "비밀번호 변경…": open the password dialog for the selected project.
fn panel_password(p: &Value) -> Result<String, PluginError> {
    let Some(project) = selected_project(p) else {
        return refresh_panel(None, Some("표에서 프로젝트를 먼저 클릭한 뒤 [비밀번호 변경…]을 눌러 주세요".into()));
    };
    forms::open("password", &json!({"project": project, "new_password": ""}).to_string())?;
    refresh_panel(Some(&project), None)
}

/// Toolbar "이름 변경…": open the rename dialog for the selected project.
fn panel_rename(p: &Value) -> Result<String, PluginError> {
    let Some(project) = selected_project(p) else {
        return refresh_panel(None, Some("표에서 프로젝트를 먼저 클릭한 뒤 [이름 변경…]을 눌러 주세요".into()));
    };
    forms::open("rename", &json!({"project": project, "new_name": project}).to_string())?;
    refresh_panel(Some(&project), None)
}

export!(Plugin);
