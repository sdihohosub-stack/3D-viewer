#!/usr/bin/env node
// Daily Design 3D/AR viewer helper (Windows PC).
// Watches `DAILY 3D DESIGN/_3d_viewer/requests` in the Google Drive folder for requests written by
// the SolidCraft plugin "3D/AR 뷰어 게시", then encrypts and publishes to GitHub Pages at once.
// No npm packages: Node 18+ only.  Usage:  node helper.js          (watch, normal use)
//                                          node helper.js --setup  (first-time setup)
//                                          node helper.js --once   (process pending requests and exit)
'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');
const readline = require('readline');
const { usdzBothSides, glbDoubleSided } = require('./surfaces');

const HERE = __dirname;
const CONFIG = path.join(HERE, 'config.json');
const LOG = path.join(HERE, 'helper.log');
const ITER = 300000;
const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const STATE_NAME = '3D뷰어_설정_비공개.json';
const ROOT_NAME = 'DAILY 3D DESIGN';

function log(...a) {
  const line = `[${new Date().toLocaleString('ko-KR')}] ${a.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG, line + os.EOL); } catch (_) {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();

// ---------- paths ----------
function findDriveRoot() {
  const names = ['내 드라이브', 'My Drive'];
  for (let c = 67; c <= 90; c++) {
    const L = String.fromCharCode(c) + ':\\';
    for (const n of names) {
      const p = path.join(L, n, ROOT_NAME);
      try { if (fs.statSync(p).isDirectory()) return p; } catch (_) {}
    }
  }
  return null;
}
function findChrome() {
  const c = [
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
  ];
  return c.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || null;
}
function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  cfg.repo = cfg.repo || 'sdihohosub-stack/3D-viewer';
  cfg.branch = cfg.branch || 'main';
  cfg.siteBase = cfg.siteBase || 'https://sdihohosub-stack.github.io/3D-viewer/';
  if (!cfg.driveRoot || cfg.driveRoot === 'auto') cfg.driveRoot = findDriveRoot();
  if (!cfg.driveRoot) throw new Error(`구글 드라이브의 '${ROOT_NAME}' 폴더를 찾지 못했습니다. config.json의 driveRoot에 경로를 적어 주세요.`);
  if (!cfg.stateFile || cfg.stateFile === 'auto') cfg.stateFile = path.join(path.dirname(cfg.driveRoot), STATE_NAME);
  if (!cfg.chrome || cfg.chrome === 'auto') cfg.chrome = findChrome();
  cfg.work = path.join(cfg.driveRoot, '_3d_viewer');
  cfg.reqDir = path.join(cfg.work, 'requests');
  cfg.doneDir = path.join(cfg.work, 'done');
  return cfg;
}

// ---------- crypto (same as tools/build_site.py and assets/app.js) ----------
const norm = (pw) => String(pw).toUpperCase().replace(/[^A-Z0-9]/g, '');
function newPassword() {
  let s = '';
  for (let i = 0; i < 12; i++) s += ALPH[crypto.randomInt(ALPH.length)];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
const keyFor = (p) => crypto.pbkdf2Sync(norm(p.password), Buffer.from(p.salt, 'base64'), ITER, 32, 'sha256');
function enc(key, data) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const out = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, out, c.getAuthTag()]);
}
function dec(key, buf) {
  const iv = buf.subarray(0, 12), tag = buf.subarray(buf.length - 16), body = buf.subarray(12, buf.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]);
}

// ---------- state (shared with the cloud daily job through Google Drive) ----------
async function readState(cfg) {
  try { return JSON.parse(await fsp.readFile(cfg.stateFile, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return { projects: {}, models: {}, local: {} };
    throw new Error('상태 파일을 읽지 못했습니다: ' + e.message);
  }
}
async function writeState(cfg, st) {
  const tmp = cfg.stateFile + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(st, null, 1), 'utf8');
  await fsp.rename(tmp, cfg.stateFile);
}

// ---------- GitHub (Git Data API, no git needed) ----------
async function gh(cfg, method, url, body) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch((cfg.api || 'https://api.github.com') + url, {
      method,
      headers: {
        Authorization: 'Bearer ' + cfg.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'daily-3d-helper',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status >= 500 && attempt < 3) { await sleep(2000 * (attempt + 1)); continue; }
    const text = await r.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!r.ok) { const e = new Error(`GitHub ${method} ${url} → ${r.status} ${data && data.message ? data.message : ''}`); e.status = r.status; throw e; }
    return data;
  }
}
async function head(cfg) {
  const ref = await gh(cfg, 'GET', `/repos/${cfg.repo}/git/ref/heads/${cfg.branch}`);
  const commit = await gh(cfg, 'GET', `/repos/${cfg.repo}/git/commits/${ref.object.sha}`);
  return { sha: ref.object.sha, tree: commit.tree.sha };
}
async function treeList(cfg, treeSha) {
  const t = await gh(cfg, 'GET', `/repos/${cfg.repo}/git/trees/${treeSha}?recursive=1`);
  const m = new Map();
  for (const e of t.tree) if (e.type === 'blob') m.set(e.path, e.sha);
  return m;
}
async function blob(cfg, sha) {
  const b = await gh(cfg, 'GET', `/repos/${cfg.repo}/git/blobs/${sha}`);
  return Buffer.from(b.content, 'base64');
}
// files: [{path, data: Buffer} | {path, delete: true}] → one commit
async function commit(cfg, base, files, message) {
  const tree = [];
  for (const f of files) {
    if (f.delete) { tree.push({ path: f.path, mode: '100644', type: 'blob', sha: null }); continue; }
    const b = await gh(cfg, 'POST', `/repos/${cfg.repo}/git/blobs`, { content: f.data.toString('base64'), encoding: 'base64' });
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: b.sha });
  }
  const t = await gh(cfg, 'POST', `/repos/${cfg.repo}/git/trees`, { base_tree: base.tree, tree });
  const c = await gh(cfg, 'POST', `/repos/${cfg.repo}/git/commits`, {
    message: message + '\n\n(daily-3d-helper)', tree: t.sha, parents: [base.sha],
  });
  try {
    await gh(cfg, 'PATCH', `/repos/${cfg.repo}/git/refs/heads/${cfg.branch}`, { sha: c.sha, force: false });
  } catch (e) { if (e.status === 422) e.conflict = true; throw e; }
  return c.sha;
}
// Retry a whole publish step when someone else (the cloud job) pushed meanwhile.
async function withFreshHead(cfg, fn) {
  for (let i = 0; ; i++) {
    const base = await head(cfg);
    try { return await fn(base); }
    catch (e) { if (e.conflict && i < 3) { log('저장소가 바뀌어 다시 시도합니다'); await sleep(1500); continue; } throw e; }
  }
}

// ---------- thumbnails (headless Chrome/Edge with model-viewer, optional) ----------
let mvCache = null;
async function thumbnail(cfg, base, files, glb) {
  if (!cfg.chrome) return null;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'd3dthumb-'));
  try {
    if (!mvCache) mvCache = await blob(cfg, files.get('assets/model-viewer.min.js'));
    const page = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#efeeeb}model-viewer{width:480px;height:480px;background:#efeeeb}</style></head><body>
<model-viewer src="model.glb" camera-orbit="-35deg 70deg auto" shadow-intensity="0.8" exposure="0.85" tone-mapping="aces" environment-image="legacy" interaction-prompt="none"></model-viewer>
<script src="mv.js"></script></body></html>`;
    const served = { '/thumb.html': [page, 'text/html'], '/mv.js': [mvCache, 'text/javascript'], '/model.glb': [glb, 'model/gltf-binary'] };
    const srv = http.createServer((q, s) => {
      const f = served[q.url.split('?')[0]];
      if (!f) { s.writeHead(404); return s.end(); }
      s.writeHead(200, { 'Content-Type': f[1] }); s.end(f[0]);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const out = path.join(tmp, 'thumb.png');
    await new Promise((resolve) => {
      const p = spawn(cfg.chrome, [...(cfg.chromeArgs || []), '--headless=new', '--hide-scrollbars', '--enable-unsafe-swiftshader', `--user-data-dir=${path.join(tmp, 'profile')}`,
        '--window-size=480,480', '--virtual-time-budget=15000', `--screenshot=${out}`, `http://127.0.0.1:${port}/thumb.html`],
        { stdio: 'ignore', windowsHide: true });
      const t = setTimeout(() => { try { p.kill(); } catch (_) {} resolve(); }, 90000);
      p.on('exit', () => { clearTimeout(t); resolve(); });
      p.on('error', () => { clearTimeout(t); resolve(); });
    });
    srv.close();
    try { return await fsp.readFile(out); } catch (_) { return null; }
  } catch (e) { log('썸네일 생략:', e.message); return null; }
  finally { fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
}

// ---------- catalog ----------
function sortModels(models) {
  return models.sort((a, b) => ((a.group || '') !== '') - ((b.group || '') !== '') ||
    (a.group || '').localeCompare(b.group || '') || a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
}
async function readCatalog(cfg, files, p, key, name) {
  const sha = files.get(`p/${p.slug}/catalog.enc`);
  if (!sha) return { project: name, models: [] };
  return JSON.parse(dec(key, await blob(cfg, sha)).toString('utf8'));
}
async function projectPage(cfg, files, p) {
  const tpl = (await blob(cfg, files.get('tools/site_tpl/project.html'))).toString('utf8');
  return Buffer.from(tpl.replace('__CFG__', JSON.stringify({ salt: p.salt, iter: ITER })), 'utf8');
}

// ---------- requests ----------
async function waitStable(file, maxMs = 10 * 60 * 1000) {
  const t0 = Date.now(); let last = -1;
  while (Date.now() - t0 < maxMs) {
    try { const s = (await fsp.stat(file)).size; if (s > 0 && s === last) return true; last = s; } catch (_) {}
    await sleep(2000);
  }
  return false;
}

// ---------- shrinking big models (simplify.js, in its own process with enough memory) ----------
const SHRINK = { glb: 40e6, usdz: 70e6 };  // bytes: GLB as published, USDZ after the double-sided copy
function shrinkFiles(glbPath, usdzPath) {
  return new Promise((resolve, reject) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd3dshrink-'));
    const og = path.join(tmp, 'out.glb'), ou = path.join(tmp, 'out.usdz');
    const p = spawn(process.execPath, ['--max-old-space-size=8192', path.join(HERE, 'simplify.js'),
      glbPath, usdzPath, og, ou, String(SHRINK.glb), String(SHRINK.usdz)], { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill(), 30 * 60 * 1000);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', async (code) => {
      clearTimeout(timer);
      try {
        if (code !== 0) {
          const lines = err.trim().split('\n');
          const msg = lines.find((l) => /Error|heap/i.test(l)) || lines[0] || `종료 코드 ${code}`;
          throw new Error(/heap out of memory/i.test(err) ? '메모리가 부족합니다' : msg.trim().slice(0, 300));
        }
        const { report } = JSON.parse(out.trim().split('\n').pop());
        if (report.glb && !report.glb.skipped) await fsp.copyFile(og, glbPath);
        if (report.usdz && !report.usdz.skipped) await fsp.copyFile(ou, usdzPath);
        resolve(report);
      } catch (e) { reject(e); }
      finally { fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
    });
  });
}

async function doPublish(cfg, req, job) {
  setStep(job, '내보낸 파일 확인 중');
  const staged = req.staged || { glb: req.glb, usdz: req.usdz };
  const glbPath = path.join(cfg.driveRoot, staged.glb), usdzPath = path.join(cfg.driveRoot, staged.usdz);
  if (!(await waitStable(glbPath)) || !(await waitStable(usdzPath))) throw new Error('내보낸 GLB/USDZ 파일을 찾지 못했습니다');
  // big assemblies: reduce triangles so the files fit GitHub and open on phones (USDZ budget counts
  // the mirrored copy of open surfaces added below)
  if ((await fsp.stat(glbPath)).size > SHRINK.glb || (await fsp.stat(usdzPath)).size > SHRINK.usdz / 2) {
    setStep(job, '형상 줄이는 중 (큰 모델은 몇 분 걸립니다)');
    try {
      const r = await shrinkFiles(glbPath, usdzPath);
      if (r.glb || r.usdz) {
        job.shrunk = r;
        const mb = (n) => (n / 1048576).toFixed(0) + 'MB';
        log('형상 줄임:', r.glb ? `GLB ${mb(r.glb.from)}→${mb(r.glb.to)} (오차 ${r.glb.errMm}mm)` : '', r.usdz ? `USDZ ${mb(r.usdz.from)}→${mb(r.usdz.to)} (오차 ${r.usdz.errMm}mm)` : '');
      }
    } catch (e) { log('형상 줄이기 실패:', e.message); }
  }
  const MAX = 90 * 1024 * 1024;  // GitHub refuses larger files; phones struggle long before this
  for (const [n, f] of [['GLB', glbPath], ['USDZ', usdzPath]]) {
    const size = (await fsp.stat(f)).size;
    if (size > MAX) throw new Error(`${n} 파일이 ${(size / 1048576).toFixed(0)}MB로 너무 큽니다. 자동으로 줄이지 못했습니다. 보여 줄 부품만 남기고 다시 게시해 주세요`);
  }
  let glb = await fsp.readFile(glbPath), usdz = await fsp.readFile(usdzPath);
  // zero-thickness surfaces: visible from both sides (iPhone AR draws only the front of each triangle)
  try {
    const g = glbDoubleSided(glb);
    if (g.changed) { glb = g.buf; await fsp.writeFile(glbPath, glb); }
    const u = usdzBothSides(usdz);
    if (u.fixed.length || (u.bound && u.bound.length)) {
      usdz = u.buf; await fsp.writeFile(usdzPath, usdz);
      job.surfaces = u.fixed;
      if (u.fixed.length) log(`양면 처리한 서페이스 ${u.fixed.length}개: ${u.fixed.slice(0, 8).join(', ')}${u.fixed.length > 8 ? ' …' : ''}`);
      if (u.bound.length) log(`재질 없는 바디에 기본 재질 ${u.bound.length}개: ${u.bound.slice(0, 8).join(', ')}${u.bound.length > 8 ? ' …' : ''}`);
    } else if (u.skipped) log('USDZ 양면 처리 건너뜀:', u.skipped);
  } catch (e) { log('양면 처리 실패(원본으로 게시):', e.message); }
  // the cloud job may already have created this project: take its link/password instead of a new one
  await mergeRemoteProjects(cfg, await head(cfg)).catch((e) => log('프로젝트 목록 병합 실패:', e.message));
  const st = await readState(cfg);
  st.projects = st.projects || {}; st.local = st.local || {};
  let created = false;
  let p = st.projects[req.project];
  if (!p) {
    p = st.projects[req.project] = { slug: crypto.randomBytes(6).toString('hex'), password: newPassword(), salt: crypto.randomBytes(16).toString('base64') };
    created = true;
  }
  const key = keyFor(p);
  const lkey = `${req.project}/${req.folder || ''}/${req.name}`;
  const ls = st.local[lkey] || (st.local[lkey] = { slug: crypto.randomBytes(8).toString('hex') });
  let png;  // rendered once, reused if the commit has to be retried
  await withFreshHead(cfg, async (base) => {
    const files = await treeList(cfg, base.tree);
    const out = [];
    if (created || !files.has(`p/${p.slug}/index.html`)) out.push({ path: `p/${p.slug}/index.html`, data: await projectPage(cfg, files, p) });
    out.push({ path: `p/${p.slug}/m/${ls.slug}.glb.enc`, data: enc(key, glb) });
    out.push({ path: `p/${p.slug}/m/${ls.slug}.usdz.enc`, data: enc(key, usdz) });
    if (png === undefined) { setStep(job, '썸네일 만드는 중'); png = await thumbnail(cfg, base, files, glb); }
    setStep(job, '암호화·업로드 중');
    if (png) out.push({ path: `p/${p.slug}/m/${ls.slug}.png.enc`, data: enc(key, png) });
    const cat = await readCatalog(cfg, files, p, key, req.project);
    const entry = { slug: ls.slug, title: req.name, group: req.folder || '', size_mm: req.size_mm || null, updated: now().slice(0, 10) };
    cat.project = req.project;
    cat.models = sortModels(cat.models.filter((m) => m.slug !== ls.slug).concat([entry]));
    out.push({ path: `p/${p.slug}/catalog.enc`, data: enc(key, Buffer.from(JSON.stringify(cat), 'utf8')) });
    await commit(cfg, base, out, `3D 뷰어: ${req.project} / ${req.name} 게시`);
    catalogs.set(p.slug, { project: req.project, models: cat.models, at: Date.now() });
  });
  if (png) await saveThumb(ls.slug, png);
  setStep(job, '드라이브 폴더 정리 중');
  // move the exported files from _3d_viewer/ into DAILY 3D DESIGN/<project>/<folder>/
  const placed = [];
  if (req.staged) {
    const dir = path.join(cfg.driveRoot, ...(req.target_dir || req.project).split('/'));
    await fsp.mkdir(dir, { recursive: true });
    const ours = new Set(ls.files || []);
    for (const ext of ['glb', 'usdz', 'step']) {
      if (!req.staged[ext]) continue;
      const src = path.join(cfg.driveRoot, req.staged[ext]);
      if (ext === 'step' && !(await waitStable(src, 5 * 60 * 1000))) continue;
      let dst = path.join(dir, `${req.name}.${ext}`);
      // never overwrite a file the helper did not put there (e.g. the designer's own STEP)
      if (fs.existsSync(dst) && !ours.has(dst)) dst = path.join(dir, `${req.name}_3D뷰어.${ext}`);
      try {
        await fsp.rm(dst, { force: true });
        await fsp.rename(src, dst);
      } catch (_) {
        await fsp.copyFile(src, dst); await fsp.rm(src, { force: true }).catch(() => {});
      }
      placed.push(dst);
    }
  }
  Object.assign(ls, { project: req.project, title: req.name, group: req.folder || '', size_mm: req.size_mm || null,
    updated: now(), thumb: !!png, files: placed.length ? placed : (ls.files || []) });
  await writeState(cfg, st);
  return { project: req.project, model: req.name, new_project: created, url: `${cfg.siteBase}p/${p.slug}/`,
    password: p.password, model_slug: ls.slug, project_slug: p.slug, saved: placed.map((f) => path.relative(cfg.driveRoot, f)),
    ...(job && job.shrunk ? { shrunk: job.shrunk } : {}) };
}

async function doPassword(cfg, req, job) {
  setStep(job, '다시 암호화하는 중');
  const st = await readState(cfg);
  const p = st.projects && st.projects[req.project];
  if (!p) throw new Error(`'${req.project}' 프로젝트가 없습니다`);
  const pw = req.password && norm(req.password).length >= 8 ? req.password.trim().toUpperCase() : newPassword();
  const oldKey = keyFor(p), newKey = keyFor({ ...p, password: pw });
  await withFreshHead(cfg, async (base) => {
    const files = await treeList(cfg, base.tree);
    const prefix = `p/${p.slug}/`;
    const out = [];
    for (const [fp, sha] of files) {
      if (!fp.startsWith(prefix) || !fp.endsWith('.enc')) continue;
      out.push({ path: fp, data: enc(newKey, dec(oldKey, await blob(cfg, sha))) });
    }
    if (!out.length) throw new Error('다시 암호화할 파일이 없습니다');
    await commit(cfg, base, out, `3D 뷰어: ${req.project} 비밀번호 변경`);
  });
  p.password = pw;
  await writeState(cfg, st);
  return { project: req.project, password_changed: true, password: pw, url: `${cfg.siteBase}p/${p.slug}/` };
}

async function writeInfo(cfg, last) {
  const st = await readState(cfg);
  const info = { projects: {}, helper_seen: now() };
  for (const [name, p] of Object.entries(st.projects || {})) {
    const cloud = Object.values(st.models || {}).filter((m) => m.project === name && m.meta).length;
    const local = Object.values(st.local || {}).filter((m) => m.project === name).length;
    const c = catalogs.get(p.slug);  // the published list is the truth; the state file can lag behind
    info.projects[name] = { url: `${cfg.siteBase}p/${p.slug}/`, password: p.password, models: c ? c.models.length : cloud + local };
  }
  let prev = {};
  try { prev = JSON.parse(await fsp.readFile(path.join(cfg.work, 'info.json'), 'utf8')); } catch (_) {}
  const pl = prev.last || null;
  info.last = last && (!pl || String(last.time) >= String(pl.time)) ? last : pl;
  const own = recentJobs(10).map((j) => ({ id: j.id, type: j.type, project: j.project, name: j.name, status: j.status, step: j.step,
    queued: j.queued, finished: j.finished || null, error: j.error || null, host: HOST }));
  const others = (prev.jobs || []).filter((j) => j.host && j.host !== HOST && !own.some((o) => o.id === j.id));
  info.jobs = own.concat(others).sort((a, b) => String(b.queued).localeCompare(String(a.queued))).slice(0, 10);
  info.dashboard = 'http://127.0.0.1:47391/';
  for (const [n, p] of Object.entries(info.projects)) if (prev.projects && prev.projects[n]) p.updated = prev.projects[n].updated;
  if (last && last.project && info.projects[last.project] && last.ok) info.projects[last.project].updated = last.time;
  await fsp.mkdir(cfg.work, { recursive: true });
  await fsp.writeFile(path.join(cfg.work, 'info.json'), JSON.stringify(info, null, 1), 'utf8');
}

// ---------- admin page for phones: <site>/admin/ (one master password) ----------
// admin/admin.enc = salt(16) + iv(12) + AES-GCM(JSON {v, updated, projects:[{name, slug, password, key}]})
function newAdminPassword() {
  let s = '';
  for (let i = 0; i < 16; i++) s += ALPH[crypto.randomInt(ALPH.length)];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12)}`;
}
function adminDigest(st) {
  const lines = Object.keys(st.projects || {}).sort().map((n) => {
    const p = st.projects[n];
    return `${n}\t${p.slug}\t${p.password}\t${p.salt}\n`;
  }).join('');
  return crypto.createHash('sha256').update(lines + st.admin.password + '\t' + st.admin.salt, 'utf8').digest('hex');
}
function adminFile(st) {
  const projects = Object.keys(st.projects || {}).sort().map((name) => {
    const p = st.projects[name];
    return { name, slug: p.slug, password: p.password, key: keyFor(p).toString('base64') };
  });
  const salt = Buffer.from(st.admin.salt, 'base64');
  const key = crypto.pbkdf2Sync(norm(st.admin.password), salt, ITER, 32, 'sha256');
  return Buffer.concat([salt, enc(key, Buffer.from(JSON.stringify({ v: 1, updated: now(), projects }), 'utf8'))]);
}
// Projects the cloud daily job created exist only in the published admin/admin.enc (the cloud job cannot
// write the state file on Google Drive). Copy any project missing here into the state file, so the
// dashboard shows it and the next admin.enc upload does not drop it. Matched by slug (renames keep it).
async function mergeRemoteProjects(cfg, base) {
  let st = await readState(cfg);
  if (!st.admin) return 0;
  const files = await treeList(cfg, base.tree);
  const sha = files.get('admin/admin.enc');
  if (!sha) return 0;
  const raw = await blob(cfg, sha);
  let data;
  try {
    const key = crypto.pbkdf2Sync(norm(st.admin.password), raw.subarray(0, 16), ITER, 32, 'sha256');
    data = JSON.parse(dec(key, raw.subarray(16)).toString('utf8'));
  } catch (_) { log('관리자 목록을 열지 못해 병합을 건너뜁니다(관리자 비밀번호 불일치)'); return 0; }
  const have = new Set(Object.values(st.projects || {}).map((p) => p.slug));
  const add = {};
  for (const r of data.projects || []) {
    if (have.has(r.slug)) continue;
    if (st.projects && st.projects[r.name]) { log('같은 이름의 다른 프로젝트가 있어 병합하지 않음:', r.name); continue; }
    const isha = files.get(`p/${r.slug}/index.html`);
    if (!isha) continue;
    const m = (await blob(cfg, isha)).toString('utf8').match(/"salt"\s*:\s*"([^"]+)"/);
    if (!m) continue;
    const p = { slug: r.slug, password: r.password, salt: m[1] };
    if (keyFor(p).toString('base64') !== r.key) { log('키가 맞지 않아 병합하지 않음:', r.name); continue; }
    add[r.name] = p;
  }
  const names = Object.keys(add);
  if (!names.length) return 0;
  st = await readState(cfg);  // re-read just before writing
  st.projects = st.projects || {};
  for (const n of names) if (!st.projects[n]) st.projects[n] = add[n];
  await writeState(cfg, st);
  log('클라우드에서 만든 프로젝트를 목록에 추가:', names.join(', '));
  // info.json feeds the SolidCraft panel
  writeInfo(cfg).then(() => refreshCatalogs(cfg)).then(() => writeInfo(cfg)).catch(() => {});
  return names.length;
}

// Publish admin/admin.enc when projects, passwords or the master password changed.
async function syncAdmin(cfg, { newPassword: setPw } = {}) {
  let st = await readState(cfg);
  if (st.admin && setPw === undefined && Date.now() - lastMerge > 10 * 60 * 1000) {
    lastMerge = Date.now();
    await mergeRemoteProjects(cfg, await head(cfg));
    st = await readState(cfg);
  }
  st.projects = st.projects || {};
  const fresh = !st.admin || setPw !== undefined;
  const newAdmin = fresh ? { password: setPw || newAdminPassword(), salt: crypto.randomBytes(16).toString('base64') } : null;
  if (!fresh && st.admin.digest === adminDigest(st)) return false;
  let admin, digest, count;
  await withFreshHead(cfg, async (base) => {
    // never drop a project that is in the published list but not (yet) in the state file
    if (st.admin) await mergeRemoteProjects(cfg, base);
    const cur = await readState(cfg);
    cur.projects = cur.projects || {};
    admin = newAdmin || cur.admin;
    const s2 = { ...cur, admin };
    digest = adminDigest(s2);
    count = Object.keys(cur.projects).length;
    await commit(cfg, base, [{ path: 'admin/admin.enc', data: adminFile(s2) }], '3D 뷰어: 관리자 목록 갱신');
  });
  st = await readState(cfg);  // re-read: keep anything written meanwhile
  st.admin = { ...admin, digest };
  await writeState(cfg, st);
  log('관리자 페이지 갱신:', count, '개 프로젝트');
  return true;
}

// ---------- project rename ----------
function cleanName(n) {
  const t = String(n || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!t || t.startsWith('_') || t.length > 80) throw new Error('쓸 수 없는 프로젝트 이름입니다');
  return t;
}
async function doRename(cfg, req, job) {
  const from = req.from, to = cleanName(req.to);
  const st = await readState(cfg);
  const p = st.projects && st.projects[from];
  if (!p) throw new Error(`'${from}' 프로젝트가 없습니다`);
  if (from === to) return { project: to, renamed: false };
  if (st.projects[to]) throw new Error(`'${to}' 프로젝트가 이미 있습니다`);
  const key = keyFor(p);
  setStep(job, '뷰어 이름 바꾸는 중');
  await withFreshHead(cfg, async (base) => {
    const files = await treeList(cfg, base.tree);
    const cat = await readCatalog(cfg, files, p, key, from);
    cat.project = to;
    await commit(cfg, base, [{ path: `p/${p.slug}/catalog.enc`, data: enc(key, Buffer.from(JSON.stringify(cat), 'utf8')) }],
      `3D 뷰어: 프로젝트 이름 ${from} → ${to}`);
    catalogs.set(p.slug, { project: to, models: cat.models, at: Date.now() });
  });
  setStep(job, '드라이브 폴더 이름 바꾸는 중');
  const src = path.join(cfg.driveRoot, from), dst = path.join(cfg.driveRoot, to);
  let folder = 'none';
  if (fs.existsSync(src) && !fs.existsSync(dst)) { await fsp.rename(src, dst); folder = 'renamed'; }
  else if (fs.existsSync(dst)) folder = 'exists';
  st.projects[to] = p; delete st.projects[from];
  for (const m of Object.values(st.models || {})) if (m.project === from) m.project = to;
  const local = {};
  for (const [k, m] of Object.entries(st.local || {})) {
    if (m.project === from) {
      m.project = to;
      if (Array.isArray(m.files)) m.files = m.files.map((f) => f.startsWith(src + path.sep) ? dst + f.slice(src.length) : f);
      local[to + k.slice(from.length)] = m;
    } else local[k] = m;
  }
  st.local = local;
  await writeState(cfg, st);
  return { project: to, from, renamed: true, folder };
}

// ---------- catalogs and thumbnails for the dashboard ----------
const catalogs = new Map();  // project slug -> {project, models, at}
const THUMBS = path.join(HERE, 'cache');
async function saveThumb(mslug, png) {
  await fsp.mkdir(THUMBS, { recursive: true });
  await fsp.writeFile(path.join(THUMBS, mslug + '.png'), png);
}
let treeCache = null;
async function cachedTree(cfg, maxAge = 5 * 60 * 1000) {
  if (!treeCache || Date.now() - treeCache.at > maxAge) {
    const base = await head(cfg);
    treeCache = { files: await treeList(cfg, base.tree), at: Date.now() };
  }
  return treeCache.files;
}
let refreshing = false;
async function refreshCatalogs(cfg, force = false) {
  if (refreshing) return; refreshing = true;
  try {
    const st = await readState(cfg);
    for (const [name, p] of Object.entries(st.projects || {})) {
      const c = catalogs.get(p.slug);
      if (!force && c && Date.now() - c.at < 10 * 60 * 1000) continue;
      try {
        const files = await cachedTree(cfg, force ? 0 : undefined);
        const cat = await readCatalog(cfg, files, p, keyFor(p), name);
        catalogs.set(p.slug, { project: name, models: cat.models, at: Date.now() });
      } catch (e) { log('목록 읽기 실패:', name, e.message); }
    }
  } finally { refreshing = false; }
}
async function thumbFor(cfg, pslug, mslug) {
  if (!/^[0-9a-f]+$/.test(pslug) || !/^[0-9a-f]+$/.test(mslug)) return null;
  const f = path.join(THUMBS, mslug + '.png');
  try { return await fsp.readFile(f); } catch (_) {}
  const st = await readState(cfg);
  const p = Object.values(st.projects || {}).find((x) => x.slug === pslug);
  if (!p) return null;
  const files = await cachedTree(cfg);
  const sha = files.get(`p/${pslug}/m/${mslug}.png.enc`);
  if (!sha) return null;
  const png = dec(keyFor(p), await blob(cfg, sha));
  await saveThumb(mslug, png);
  return png;
}
async function dashboardState(cfg) {
  const st = await readState(cfg);
  if (Object.values(st.projects || {}).some((p) => !catalogs.has(p.slug))) refreshCatalogs(cfg).catch(() => {});
  const projects = [];
  for (const [name, p] of Object.entries(st.projects || {})) {
    const c = catalogs.get(p.slug);
    const models = c ? c.models : [];
    const latest = models.slice().sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')))[0];
    const dir = path.join(cfg.driveRoot, name);
    projects.push({
      name, slug: p.slug, url: `${cfg.siteBase}p/${p.slug}/`, password: p.password,
      models: models.map((m) => ({ slug: m.slug, title: m.title, group: m.group || '', updated: m.updated, size_mm: m.size_mm })),
      modelCount: c ? models.length : null, updated: latest ? latest.updated : null,
      thumb: latest ? `/api/thumb/${p.slug}/${latest.slug}` : null,
      dir, dirExists: fs.existsSync(dir), loaded: !!c,
    });
  }
  projects.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')) || a.name.localeCompare(b.name));
  const admin = st.admin ? { url: `${cfg.siteBase}admin/`, password: st.admin.password, synced: st.admin.digest === adminDigest(st) } : null;
  return { projects, jobs: recentJobs(), site: cfg.siteBase, driveRoot: cfg.driveRoot, now: now(), admin };
}

// ---------- jobs (what the dashboard and the SolidCraft panel show) ----------
const jobs = new Map();  // request id -> job
function jobFor(name, req) {
  const id = String(req.id || name);
  let j = jobs.get(id);
  if (!j) {
    j = { id, type: req.type, project: req.project || req.from, name: req.name || null, folder: req.folder || '',
      from: req.from || null, to: req.to || null, status: 'queued', step: '대기 중', queued: now() };
    jobs.set(id, j);
  }
  return j;
}
const setStep = (job, step) => { if (job) { job.step = step; job.stepAt = now(); } };
function recentJobs(n = 20) {
  return [...jobs.values()].sort((a, b) => String(b.queued).localeCompare(String(a.queued))).slice(0, n);
}

let busy = false;
let lastAdminCheck = 0;
let lastMerge = 0;  // last check of admin.enc for projects the cloud job created

// ---------- several PCs (desktop + laptop) share one Drive folder ----------
// Each helper writes a heartbeat to _3d_viewer/helpers/<pc>.json. A request is handled by the PC
// where it was made: the dashboard tags its requests with the PC name, and a SolidCraft request
// is taken by the helper that saw it within 30 s of its time (the other PC sees it only after
// Drive has synced it). With no other helper alive, or a request left over 10 minutes, any takes it.
const HOST = os.hostname();
const firstSeen = new Map();
let lastBeat = 0;
async function heartbeat(cfg) {
  if (Date.now() - lastBeat < 60 * 1000) return;
  lastBeat = Date.now();
  const dir = path.join(cfg.work, 'helpers');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${HOST.replace(/[^\w.-]/g, '_')}.json`), JSON.stringify({ host: HOST, seen: now() }), 'utf8');
}
async function peerAlive(cfg) {
  try {
    for (const n of await fsp.readdir(path.join(cfg.work, 'helpers'))) {
      if (!n.endsWith('.json')) continue;
      const h = JSON.parse(await fsp.readFile(path.join(cfg.work, 'helpers', n), 'utf8'));
      if (h.host !== HOST && Date.now() - Date.parse(h.seen) < 3 * 60 * 1000) return h.host;
    }
  } catch (_) {}
  return null;
}
function requestTime(req, fileMs) {
  const v = Number(req.clock || (/^\d+$/.test(String(req.id)) ? req.id : NaN));
  if (v > 1e12) return v;
  if (v > 1e9) return v * 1000;
  return fileMs;
}
function noteSeen(names) {
  const t = Date.now();
  for (const n of names) if (!firstSeen.has(n)) firstSeen.set(n, t);
  for (const n of [...firstSeen.keys()]) if (!names.includes(n)) firstSeen.delete(n);
}
// With another helper alive, a request is claimed on GitHub first: creating refs/claims/<id>
// succeeds for exactly one PC. The PC that made the request sees it at once and claims it; the
// other waits 20 s first, so it only takes over when the first PC is busy or its helper is off.
// A claim left behind for 15 minutes (a helper that stopped mid-job) can be taken over.
const claimed = new Set();
const claimChecked = new Map();
async function claim(cfg, id) {
  const ref = `refs/claims/${String(id).replace(/[^\w.-]/g, '_')}`;
  const stamp = await gh(cfg, 'POST', `/repos/${cfg.repo}/git/blobs`, { content: JSON.stringify({ host: HOST, time: now() }), encoding: 'utf-8' });
  let target = stamp.sha;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await gh(cfg, 'POST', `/repos/${cfg.repo}/git/refs`, { ref, sha: target });
      return true;
    } catch (e) {
      if (/already exists/i.test(e.message)) break;
      if (attempt || e.status !== 422) throw e;
      target = (await head(cfg)).sha;  // a ref the server will only point at a commit: no owner note then
    }
  }
  const cur = await gh(cfg, 'GET', `/repos/${cfg.repo}/git/${ref}`);
  let owner = {};
  if (cur.object && cur.object.type === 'blob') {
    try { owner = JSON.parse((await blob(cfg, cur.object.sha)).toString('utf8')); } catch (_) {}
  } else {
    owner = { host: '?', time: new Date(Number(String(id)) > 1e9 && Number(String(id)) < 1e10 ? Number(String(id)) * 1000 : Date.now()).toISOString() };
  }
  if (owner.host === HOST) return true;
  if (owner.time && Date.now() - Date.parse(owner.time) > 15 * 60 * 1000) {
    await gh(cfg, 'PATCH', `/repos/${cfg.repo}/git/${ref}`, { sha: target, force: true });
    log('멈춘 처리를 이어받음:', id, '(이전:', owner.host, ')');
    return true;
  }
  return false;
}
async function releaseClaim(cfg, id) {
  if (!claimed.delete(String(id))) return;
  const ref = `refs/claims/${String(id).replace(/[^\w.-]/g, '_')}`;
  await gh(cfg, 'DELETE', `/repos/${cfg.repo}/git/${ref}`).catch(() => {});
}
// → true (take it now), false (not this PC's, or try again later)
async function isMine(cfg, n, req, peer) {
  if (req.host) return req.host === HOST;
  const id = String(req.id || n);
  if (claimed.has(id)) return true;
  if (!peer) return true;
  let fileMs = Date.now();
  try { fileMs = (await fsp.stat(path.join(cfg.reqDir, n))).mtimeMs; } catch (_) {}
  const t = requestTime(req, fileMs);
  const seen = firstSeen.get(n) || Date.now();
  if (seen - t > 5 * 1000 && Date.now() - seen < 20 * 1000) return false;  // probably made on the other PC
  const lastTry = claimChecked.get(id) || 0;
  if (Date.now() - lastTry < 2 * 60 * 1000 && lastTry) return false;
  claimChecked.set(id, Date.now());
  try {
    if (await claim(cfg, id)) { claimed.add(id); return true; }
  } catch (e) { log('요청 확보 실패(다음에 다시 시도):', e.message); claimChecked.delete(id); }
  return false;
}
async function scan(cfg) {
  try { noteSeen((await fsp.readdir(cfg.reqDir)).filter((n) => n.endsWith('.json'))); } catch (_) {}
}

// ---------- local dashboard: http://127.0.0.1:47391/ (this PC only) ----------
const PORT = 47391;
const PAGE_TOKEN = crypto.randomBytes(16).toString('hex');
function send(r, code, body, type = 'application/json; charset=utf-8') {
  r.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  r.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(q) {
  return new Promise((resolve, reject) => {
    let b = ''; q.on('data', (d) => { b += d; if (b.length > 1e5) q.destroy(); });
    q.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    q.on('error', reject);
  });
}
async function handle(ctx, q, r) {
  const host = String(q.headers.host || '');
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return send(r, 403, { error: 'host' });
  const url = new URL(q.url, `http://${host}`);
  if (url.pathname === '/stop' && q.headers['x-stop'] === '1') { send(r, 200, 'ok', 'text/plain'); log('도우미 종료'); return setTimeout(() => process.exit(0), 100); }
  const cfg = ctx.cfg;
  if (!cfg) return send(r, 503, { error: 'starting' });
  if (q.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    const html = (await fsp.readFile(path.join(HERE, 'dashboard.html'), 'utf8')).replace('__TOKEN__', PAGE_TOKEN);
    return send(r, 200, html, 'text/html; charset=utf-8');
  }
  if (q.method === 'GET' && url.pathname === '/api/state') {
    if (url.searchParams.get('refresh')) {
      lastMerge = 0; lastAdminCheck = 0;
      refreshCatalogs(cfg, true).then(() => writeInfo(cfg)).catch(() => {});
    }
    return send(r, 200, await dashboardState(cfg));
  }
  let m;
  if (q.method === 'GET' && (m = url.pathname.match(/^\/api\/thumb\/([0-9a-f]+)\/([0-9a-f]+)$/))) {
    const png = await thumbFor(cfg, m[1], m[2]).catch(() => null);
    return png ? send(r, 200, png, 'image/png') : send(r, 404, { error: 'no thumbnail' });
  }
  if (q.method !== 'POST') return send(r, 404, { error: 'not found' });
  if (q.headers['x-token'] !== PAGE_TOKEN) return send(r, 403, { error: 'token' });
  const b = await readBody(q);
  const st = await readState(cfg);
  if (url.pathname === '/api/rename' || url.pathname === '/api/password') {
    const project = url.pathname === '/api/rename' ? b.from : b.project;
    if (!st.projects || !st.projects[project]) return send(r, 400, { error: '프로젝트가 없습니다' });
    const id = 'w' + Date.now();
    const req = url.pathname === '/api/rename'
      ? { type: 'rename', id, host: HOST, from: b.from, to: cleanName(b.to) }
      : { type: 'password', id, host: HOST, project, password: b.password || '' };
    if (req.type === 'password' && req.password && norm(req.password).length < 8) return send(r, 400, { error: '영문·숫자 8자 이상' });
    await fsp.writeFile(path.join(cfg.reqDir, `${id}-${req.type}.json`), JSON.stringify(req, null, 1), 'utf8');
    jobFor(`${id}-${req.type}.json`, req);
    setTimeout(() => tick(cfg), 50);
    return send(r, 200, { queued: id });
  }
  if (url.pathname === '/api/admin-password') {
    const pw = String(b.password || '').trim();
    if (pw && norm(pw).length < 10) return send(r, 400, { error: '영문·숫자 10자 이상으로 입력하거나 비워 두면 자동으로 만듭니다' });
    if (busy) return send(r, 409, { error: '다른 작업을 처리 중입니다. 잠시 후 다시 시도해 주세요' });
    busy = true;
    try { await syncAdmin(cfg, { newPassword: pw ? pw.toUpperCase() : '' }); }
    finally { busy = false; }
    return send(r, 200, { ok: true });
  }
  if (url.pathname === '/api/open') {
    if (!st.projects || !st.projects[b.project]) return send(r, 400, { error: '프로젝트가 없습니다' });
    const dir = path.join(cfg.driveRoot, b.project);
    if (!fs.existsSync(dir)) return send(r, 404, { error: '드라이브에 폴더가 없습니다' });
    spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();
    return send(r, 200, { opened: dir });
  }
  return send(r, 404, { error: 'not found' });
}
async function tick(cfg) {
  if (busy) return; busy = true;
  try {
    let names = [];
    await heartbeat(cfg).catch(() => {});
    try { names = (await fsp.readdir(cfg.reqDir)).filter((n) => n.endsWith('.json')).sort(); } catch (_) { return; }
    noteSeen(names);
    const peer = names.length ? await peerAlive(cfg) : null;
    const mine = [];
    for (const n of names) {
      try {
        const req = JSON.parse(await fsp.readFile(path.join(cfg.reqDir, n), 'utf8'));
        if (await isMine(cfg, n, req, peer)) { jobFor(n, req); mine.push(n); }
      } catch (_) {}
    }
    names = mine;
    for (const n of names) {
      const fp = path.join(cfg.reqDir, n);
      let req;
      try { req = JSON.parse(await fsp.readFile(fp, 'utf8')); } catch (_) { continue; }  // taken by the other PC
      log('요청 처리:', n, peer ? `(다른 PC ${peer}도 켜져 있음)` : '');
      const job = jobFor(n, req);
      job.status = 'processing'; job.started = now(); setStep(job, '시작');
      await writeInfo(cfg).catch(() => {});
      let last;
      try {
        const r = req.type === 'publish' ? await doPublish(cfg, req, job)
          : req.type === 'password' ? await doPassword(cfg, req, job)
          : req.type === 'rename' ? await doRename(cfg, req, job)
          : (() => { throw new Error('알 수 없는 요청'); })();
        last = { request: req.id, type: req.type, project: r.project || req.project, ok: true, time: now(), ...r };
        Object.assign(job, { status: 'done', step: '완료', finished: now(), result: r, project: r.project || job.project });
        log('완료:', JSON.stringify(r));
      } catch (e) {
        last = { request: req.id, type: req.type, project: req.project, ok: false, time: now(), error: e.message };
        Object.assign(job, { status: 'failed', step: '실패', finished: now(), error: e.message });
        log('실패:', e.message);
        if (req.staged) for (const f of Object.values(req.staged)) if (f) await fsp.rm(path.join(cfg.driveRoot, f), { force: true }).catch(() => {});
      }
      await fsp.mkdir(cfg.doneDir, { recursive: true });
      await fsp.writeFile(path.join(cfg.doneDir, n), JSON.stringify({ ...req, result: last }, null, 1), 'utf8');
      await fsp.rm(fp, { force: true });
      await releaseClaim(cfg, req.id || n);
      await writeInfo(cfg, last);
    }
    if (Date.now() - lastAdminCheck > 60 * 1000 || names.length) {
      lastAdminCheck = Date.now();
      await syncAdmin(cfg).catch((e) => log('관리자 페이지 갱신 실패:', e.message));
    }
  } catch (e) { log('오류:', e.message); }
  finally { busy = false; }
}

async function setup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((r) => rl.question(q, r));
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (_) {}
  const found = findDriveRoot();
  console.log(`\n구글 드라이브 '${ROOT_NAME}' 폴더: ${found || '(찾지 못함)'}`);
  const looksToken = (s) => /^(github_pat_|ghp_|gho_|ghu_|ghs_)/.test(s);
  let root = (await ask(found ? '맞으면 Enter, 다르면 경로 입력: ' : `'${ROOT_NAME}' 폴더 경로 입력: `)).trim().replace(/^"|"$/g, '');
  let tok = '';
  if (looksToken(root)) { tok = root; root = ''; console.log('(토큰으로 보여서 토큰으로 저장합니다)'); }
  if (root && !fs.existsSync(root)) { console.log('그 경로가 없어서 자동으로 찾은 경로를 씁니다.'); root = ''; }
  cfg.driveRoot = root || found;
  if (!cfg.driveRoot) throw new Error(`'${ROOT_NAME}' 폴더를 찾지 못했습니다`);
  if (!tok) tok = (await ask(`GitHub 토큰 붙여넣기${cfg.token ? '(Enter: 기존 유지)' : ''}: `)).trim();
  if (tok) cfg.token = tok;
  cfg.repo = cfg.repo || 'sdihohosub-stack/3D-viewer';
  rl.close();
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 1), 'utf8');
  const c = loadConfig();
  console.log('상태 파일:', c.stateFile, fs.existsSync(c.stateFile) ? '(있음)' : '(없음 — 드라이브 동기화 확인 필요)');
  console.log('썸네일용 브라우저:', c.chrome || '(없음 — 썸네일 없이 게시)');
  const h = await head(c);
  console.log('GitHub 연결 확인:', h.sha.slice(0, 7));
  await fsp.mkdir(c.reqDir, { recursive: true });
  await writeInfo(c);
  // start at Windows logon: a tiny launcher in the user's Startup folder
  const startup = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  if (process.env.APPDATA && fs.existsSync(startup)) {
    const vbs = path.join(HERE, 'start-helper.vbs');
    const q = '"';
    const launcher = `CreateObject(${q}WScript.Shell${q}).Run ${q}wscript.exe ${q}${q}${vbs}${q}${q}${q}, 0, False\r\n`;
    fs.writeFileSync(path.join(startup, 'Daily 3D Helper.vbs'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(launcher, 'utf16le')]));
    console.log('자동 시작 등록:', path.join(startup, 'Daily 3D Helper.vbs'));
  }
  console.log('\n설정 완료. info.json을 만들었습니다.');
}

(async () => {
  if (Number(process.versions.node.split('.')[0]) < 18) { console.error('Node.js 18 이상이 필요합니다.'); process.exit(1); }
  if (process.argv.includes('--stop')) {
    try { await fetch('http://127.0.0.1:47391/stop', { headers: { 'x-stop': '1' } }); console.log('도우미를 껐습니다.'); } catch (_) { console.log('실행 중인 도우미가 없습니다.'); }
    return;
  }
  if (process.argv.includes('--setup')) { try { await setup(); } catch (e) { console.error('설정 실패:', e.message); process.exit(1); } return; }
  // one helper at a time: the dashboard's port doubles as the lock, a second copy exits quietly
  const ctx = { cfg: null };
  const server = http.createServer((q, r) => handle(ctx, q, r).catch((e) => {
    try { r.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' }); r.end(JSON.stringify({ error: e.message })); } catch (_) {}
  }));
  await new Promise((resolve) => {
    server.on('error', () => { console.log('이미 실행 중입니다.'); process.exit(0); });
    server.listen(PORT, '127.0.0.1', resolve);
  });
  const cfg = loadConfig();
  ctx.cfg = cfg;
  if (!cfg.token) throw new Error('config.json에 GitHub 토큰이 없습니다. setup.bat을 실행해 주세요.');
  await fsp.mkdir(cfg.reqDir, { recursive: true });
  log('도우미 시작:', HOST, cfg.driveRoot, '· 대시보드 http://127.0.0.1:' + PORT + '/');
  await writeInfo(cfg).catch((e) => log('info.json 쓰기 실패:', e.message));
  if (process.argv.includes('--once')) { await tick(cfg); process.exit(0); }
  setInterval(() => tick(cfg), 5000);
  setInterval(() => scan(cfg), 2000);
  setInterval(() => writeInfo(cfg).catch(() => {}), 6 * 60 * 60 * 1000);
  setInterval(() => refreshCatalogs(cfg).catch(() => {}), 10 * 60 * 1000);
  refreshCatalogs(cfg).then(() => writeInfo(cfg)).catch(() => {});
  tick(cfg);
})().catch((e) => { log('시작 실패:', e.message); process.exit(1); });
