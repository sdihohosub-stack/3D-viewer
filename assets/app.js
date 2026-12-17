{
  const $ = (id) => document.getElementById(id);
  const cfg = window.P;
  const storeKey = 'dd3d:' + location.pathname;
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // KakaoTalk in-app browser cannot start AR: hand the page to the default browser
  if (/KAKAOTALK/i.test(navigator.userAgent)) {
    const ext = 'kakaotalk://web/openExternal?url=' + encodeURIComponent(location.href);
    $('kakao').classList.add('on');
    $('kakaoOpen').href = ext;
    location.href = ext;
  }

  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const tob64 = (u8) => btoa(String.fromCharCode(...u8));
  let key = null, catalog = null, current = null, objUrl = null, iosUrl = null;

  async function derive(pw) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw.toUpperCase().replace(/[^A-Z0-9]/g, '')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: b64(cfg.salt), iterations: cfg.iter, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, true, ['decrypt']);
  }
  async function decrypt(buf) {
    const u8 = new Uint8Array(buf);
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: u8.slice(0, 12) }, key, u8.slice(12));
  }
  async function fetchBuf(url, onProgress) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const total = +r.headers.get('Content-Length') || 0;
    if (!r.body || !onProgress) return r.arrayBuffer();
    const reader = r.body.getReader(); const parts = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length; onProgress(got, total);
    }
    const out = new Uint8Array(got); let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out.buffer;
  }
  const mb = (n) => (n / 1048576).toFixed(1) + 'MB';

  async function unlockWith(k) {
    key = k;
    const plain = await decrypt(await fetchBuf('catalog.enc'));
    catalog = JSON.parse(new TextDecoder().decode(plain));
  }

  async function tryStored() {
    let raw = null;
    try { raw = localStorage.getItem(storeKey); } catch (e) {}
    if (!raw) return false;
    try {
      const k = await crypto.subtle.importKey('raw', b64(raw), { name: 'AES-GCM' }, true, ['decrypt']);
      await unlockWith(k); return true;
    } catch (e) {
      try { localStorage.removeItem(storeKey); } catch (_) {}
      return false;
    }
  }

  $('lockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = $('pw').value; if (!pw.trim()) return;
    const btn = $('go'); btn.disabled = true; $('err').textContent = ''; btn.textContent = '확인 중…';
    try {
      await unlockWith(await derive(pw));
      if ($('keep').checked) {
        try { localStorage.setItem(storeKey, tob64(new Uint8Array(await crypto.subtle.exportKey('raw', key)))); } catch (_) {}
      }
      start();
    } catch (err) {
      $('err').textContent = err && err.name === 'OperationError' ? '비밀번호가 맞지 않습니다.' : '열지 못했습니다. 잠시 후 다시 시도해 주세요.';
    } finally { btn.disabled = false; btn.textContent = '열기'; }
  });

  $('lockout').addEventListener('click', () => {
    try { localStorage.removeItem(storeKey); } catch (_) {}
    location.hash = ''; location.reload();
  });

  function start() {
    $('lock').style.display = 'none';
    $('app').classList.add('on');
    $('project').textContent = catalog.project;
    document.title = catalog.project + ' · 3D 뷰어';
    renderList();
    section.init();
    const want = (location.hash || '').replace('#m-', '');
    const first = catalog.models.find((m) => m.slug === want) || catalog.models[0];
    if (first) select(first);
  }

  function renderList() {
    const aside = $('list'); aside.textContent = '';
    const groups = new Map();
    for (const m of catalog.models) {
      const g = m.group || '본체';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(m);
    }
    for (const [g, ms] of groups) {
      const h = document.createElement('h2'); h.textContent = g + ' · ' + ms.length; aside.append(h);
      const grid = document.createElement('div'); grid.className = 'grid';
      for (const m of ms) {
        const b = document.createElement('button'); b.className = 'card'; b.id = 'c-' + m.slug;
        const ph = document.createElement('div'); ph.className = 'ph';
        const t = document.createElement('span'); t.textContent = m.title;
        b.append(ph, t);
        b.addEventListener('click', () => { select(m); if (innerWidth <= 760) scrollTo({ top: 0, behavior: 'smooth' }); });
        grid.append(b);
        m._ph = ph;
      }
      aside.append(grid);
    }
    loadThumbs();
  }

  async function loadThumbs() {
    for (const m of catalog.models) {
      try {
        const png = await decrypt(await fetchBuf('m/' + m.slug + '.png.enc'));
        const img = document.createElement('img'); img.alt = '';
        img.src = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
        m._ph.replaceWith(img);
      } catch (_) {}
    }
  }

  async function select(m) {
    if (current === m) return;
    current = m;
    for (const c of document.querySelectorAll('.card')) c.setAttribute('aria-current', String(c.id === 'c-' + m.slug));
    history.replaceState(null, '', '#m-' + m.slug);
    $('mtitle').textContent = m.title;
    const s = m.size_mm;
    $('msize').textContent = s ? `${s[0]} × ${s[1]} × ${s[2]} mm` : '';
    const st = $('status'); st.style.display = 'grid'; st.textContent = '모델을 불러오는 중…';
    const mv = $('mv');
    try {
      const buf = await fetchBuf('m/' + m.slug + '.glb.enc', (g, t) => {
        if (current === m) st.textContent = `모델을 불러오는 중… ${t ? Math.round(g / t * 100) + '%' : mb(g)}`;
      });
      if (current !== m) return;
      st.textContent = '모델을 여는 중…';
      const glb = await decrypt(buf);
      if (current !== m) return;
      if (objUrl) URL.revokeObjectURL(objUrl);
      objUrl = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
      mv.cameraOrbit = '-35deg 72deg auto'; mv.cameraTarget = 'auto auto auto'; mv.fieldOfView = 'auto';
      mv.src = objUrl;
      if (isIOS) loadUsdz(m);
    } catch (e) {
      if (current === m) st.textContent = '모델을 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요.';
    }
  }

  async function loadUsdz(m) {
    try {
      const u = await decrypt(await fetchBuf('m/' + m.slug + '.usdz.enc'));
      if (current !== m) return;
      if (iosUrl) URL.revokeObjectURL(iosUrl);
      iosUrl = URL.createObjectURL(new Blob([u], { type: 'model/vnd.usdz+zip' }));
      $('mv').iosSrc = iosUrl;
    } catch (_) {}
  }

  const mv = $('mv');
  mv.addEventListener('load', () => { $('status').style.display = 'none'; });
  mv.addEventListener('error', () => { $('status').textContent = '모델을 표시하지 못했습니다. 최신 크롬·엣지·사파리에서 열어 주세요.'; });
  mv.addEventListener('dblclick', (e) => {
    const hit = mv.positionAndNormalFromPoint(e.clientX, e.clientY);
    if (hit) mv.cameraTarget = hit.position.toString();
  });
  for (const b of document.querySelectorAll('nav [data-o]')) {
    b.addEventListener('click', () => { mv.cameraOrbit = b.dataset.o; mv.cameraTarget = 'auto auto auto'; mv.fieldOfView = 'auto'; });
  }
  const rot = $('rot');
  rot.addEventListener('click', () => { const on = !mv.autoRotate; mv.autoRotate = on; rot.setAttribute('aria-pressed', String(on)); });

  // ---------- 단면 보기 ----------
  // model-viewer has no clipping API: reach its three.js scene and renderer through the element's
  // internal symbols (vendored model-viewer.min.js, so the names cannot change under us).
  // The cut face is drawn with the back faces of each solid in a flat colour: through the opening
  // you see the inside of the wall, which reads as a filled section without a stencil buffer.
  const section = (() => {
    const AX = {
      // normal of the kept side when not flipped (the side away from the default camera is kept)
      // the slider is the depth of the cut, measured from the side that is taken away
      z: { label: '앞뒤', from: '앞에서', n: [0, 0, -1], hiSide: true },
      x: { label: '좌우', from: '왼쪽에서', n: [1, 0, 0], hiSide: false },
      y: { label: '위아래', from: '위에서', n: [0, -1, 0], hiSide: true },
    };
    const st = { on: false, axis: 'z', t: 0.5, flip: false };
    let ui = null, rig = null;
    const sym = (o, name) => {
      for (let q = o; q; q = Object.getPrototypeOf(q)) {
        const s = Object.getOwnPropertySymbols(q).find((s) => s.description === name);
        if (s) return s;
      }
      return null;
    };
    // one flat colour per part, so each cut face can be told apart; after the list, spread hues by the golden angle
    const PALETTE = ['#e8590c', '#1971c2', '#2f9e44', '#c92a2a', '#fab005', '#7048e8', '#15aabf', '#e64980',
      '#82c91e', '#8d5524'];
    const capStyle = (i) => i < PALETTE.length ? PALETTE[i]
      : `hsl(${Math.round((i * 137.508) % 360)}, ${i % 2 ? 70 : 60}%, ${i % 3 ? 48 : 40}%)`;
    let shadow = null;  // the baked floor shadow shows the whole model: hide it while cutting

    function build() {  // collect meshes of the loaded model and add one back-face "cap" per mesh
      const sc = mv[sym(mv, 'scene')], r = mv[sym(mv, 'renderer')];
      const roots = (sc && sc._models) || [];
      if (!sc || !r || !r.threeRenderer || !roots.length) return null;
      // the frame of the cut is model-viewer's own (front = the 정면 view), not the file's root node,
      // which can carry a rotation (Z-up exports)
      const root = sc.target || roots[0];
      root.updateMatrixWorld(true);
      const meshes = [];
      for (const m of roots) m.traverse((o) => { if (o.isMesh && !o.userData.ddCap) meshes.push(o); });
      if (!meshes.length) return null;
      const inv = root.matrixWorld.clone().invert();
      const p = root.position.clone(), M = root.matrixWorld.clone();
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const m of meshes) {
        const g = m.geometry; if (!g.boundingBox) g.computeBoundingBox();
        const b = g.boundingBox; M.multiplyMatrices(inv, m.matrixWorld);
        for (let i = 0; i < 8; i++) {
          p.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).applyMatrix4(M);
          lo[0] = Math.min(lo[0], p.x); lo[1] = Math.min(lo[1], p.y); lo[2] = Math.min(lo[2], p.z);
          hi[0] = Math.max(hi[0], p.x); hi[1] = Math.max(hi[1], p.y); hi[2] = Math.max(hi[2], p.z);
        }
      }
      const plane = { normal: root.position.clone(), constant: 0 };
      const local = { n: root.position.clone(), p: root.position.clone() };
      const toWorld = () => {  // the model root can move (camera target), so follow it every frame
        plane.normal.copy(local.n).transformDirection(root.matrixWorld);
        plane.constant = -plane.normal.dot(p.copy(local.p).applyMatrix4(root.matrixWorld));
      };
      const mats = new Map(), caps = [], capMatsAll = [];
      // convert.py names nodes "P0007_1" (part 7, 2nd material): pieces of one part share a colour.
      // Other files (PC helper, SolidCraft) have one mesh per body, so each mesh is its own part.
      const partOf = new Map();
      const partIndex = (m) => {
        const k = (/^P(\d+)_\d+$/.exec(m.name) || [])[1] || m.uuid;
        if (!partOf.has(k)) partOf.set(k, partOf.size);
        return partOf.get(k);
      };
      meshes.forEach((m) => {
        const idx = partIndex(m);
        const list = Array.isArray(m.material) ? m.material : [m.material];
        const capMats = list.map((mat) => {
          if (!mats.has(mat)) mats.set(mat, { side: mat.side });
          const cap = mat.clone();  // one per part: parts that share a material still get their own colour
          cap.map = cap.normalMap = cap.roughnessMap = cap.metalnessMap = cap.aoMap = cap.emissiveMap = null;
          cap.color && cap.color.setRGB(0, 0, 0);
          if (cap.emissive) cap.emissive.setStyle(capStyle(idx));
          cap.metalness = 0; cap.roughness = 1; cap.envMapIntensity = 0;
          cap.transparent = false; cap.opacity = 1; cap.side = 1;  // BackSide
          cap.clippingPlanes = [plane];
          capMatsAll.push(cap);
          return cap;
        });
        const c = m.clone(false);
        c.material = Array.isArray(m.material) ? capMats : capMats[0];
        c.userData.ddCap = true; c.castShadow = c.receiveShadow = false;
        c.position.set(0, 0, 0); c.quaternion.set(0, 0, 0, 1); c.scale.set(1, 1, 1);
        c.onBeforeRender = toWorld;
        m.add(c); caps.push(c);
        const prev = m.onBeforeRender;
        m.userData.ddPrev = prev;
        m.onBeforeRender = function (...args) { toWorld(); return prev.apply(this, args); };
      });
      return { sc, three: r.threeRenderer, root, meshes, caps, mats, capMatsAll, plane, local, lo, hi, toWorld };
    }

    function teardown() {
      if (!rig) return;
      for (const c of rig.caps) c.removeFromParent();
      for (const m of rig.meshes) if (m.userData.ddPrev) { m.onBeforeRender = m.userData.ddPrev; delete m.userData.ddPrev; }
      for (const [mat, v] of rig.mats) { mat.clippingPlanes = null; mat.side = v.side; mat.needsUpdate = true; }
      for (const cap of rig.capMatsAll) cap.dispose();
      rig.sc.queueRender();
      rig = null;
      if (shadow !== null) { mv.shadowIntensity = shadow; shadow = null; }
    }

    function apply() {
      if (!st.on) { teardown(); return; }
      if (!rig) rig = build();
      if (!rig) return;
      rig.three.localClippingEnabled = true;
      if (shadow === null) { shadow = mv.shadowIntensity; mv.shadowIntensity = 0; }
      const i = { x: 0, y: 1, z: 2 }[st.axis], a = AX[st.axis].n, s = st.flip ? -1 : 1;
      const size = rig.hi[i] - rig.lo[i];
      const pos = AX[st.axis].hiSide ? rig.hi[i] - size * st.t : rig.lo[i] + size * st.t;
      rig.local.n.set(a[0] * s, a[1] * s, a[2] * s);
      rig.local.p.set(0, 0, 0).setComponent(i, pos);
      rig.toWorld();
      for (const [mat] of rig.mats) {
        if (!mat.clippingPlanes) { mat.clippingPlanes = [rig.plane]; mat.side = 0; mat.needsUpdate = true; }  // FrontSide
      }
      const mm = (size * st.t * 1000).toFixed(1);
      ui.val.textContent = `${AX[st.axis].from} ${mm} mm`;
      rig.sc.queueRender();
    }

    function makeUi() {
      const nav = document.querySelector('nav');
      const btn = document.createElement('button');
      btn.type = 'button'; btn.id = 'secbtn'; btn.textContent = '단면'; btn.setAttribute('aria-pressed', 'false');
      nav.insertBefore(btn, nav.querySelector('.sp'));
      const bar = document.createElement('div'); bar.id = 'secbar'; bar.hidden = true;
      bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', '단면 보기');
      const axes = document.createElement('div'); axes.className = 'seg';
      const axBtns = {};
      for (const k of ['z', 'x', 'y']) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = AX[k].label;
        b.setAttribute('aria-pressed', String(k === st.axis));
        b.addEventListener('click', () => {
          st.axis = k; st.t = 0.5; range.value = 500;
          for (const [kk, bb] of Object.entries(axBtns)) bb.setAttribute('aria-pressed', String(kk === k));
          apply();
        });
        axBtns[k] = b; axes.append(b);
      }
      const range = document.createElement('input');
      range.type = 'range'; range.min = 0; range.max = 1000; range.value = 500; range.setAttribute('aria-label', '자르는 위치');
      range.addEventListener('input', () => { st.t = range.value / 1000; try { apply(); } catch (e) { console.warn('section', e); } });
      const val = document.createElement('output'); val.className = 'val';
      const flip = document.createElement('button'); flip.type = 'button'; flip.className = 'flip'; flip.textContent = '반대쪽 보기';
      flip.addEventListener('click', () => { st.flip = !st.flip; flip.setAttribute('aria-pressed', String(st.flip)); apply(); });
      flip.setAttribute('aria-pressed', 'false');
      bar.append(axes, range, val, flip);
      nav.parentNode.insertBefore(bar, nav);
      btn.addEventListener('click', () => {
        st.on = !st.on;
        btn.setAttribute('aria-pressed', String(st.on)); bar.hidden = !st.on;
        if (st.on && mv.autoRotate) {  // stop turning and face the side that gets cut away
          mv.autoRotate = false; $('rot').setAttribute('aria-pressed', 'false');
          mv.cameraOrbit = '-35deg 72deg auto'; mv.cameraTarget = 'auto auto auto';
        }
        try { apply(); } catch (e) { console.warn('section', e); }
      });
      ui = { btn, bar, val };
    }

    return {
      init() { if (!ui) makeUi(); },
      modelChanged() { try { teardown(); } catch (_) {} rig = null; if (st.on) { try { apply(); } catch (e) { console.warn('section', e); } } },
    };
  })();
  mv.addEventListener('load', () => section.modelChanged());

  if (!window.crypto || !crypto.subtle) {
    $('err').textContent = '이 브라우저에서는 열 수 없습니다. 최신 크롬·엣지·사파리로 열어 주세요.';
    $('lock').style.visibility = 'visible';
  } else {
    tryStored().then((ok) => { if (ok) start(); else $('lock').style.visibility = 'visible'; });
  }
}
