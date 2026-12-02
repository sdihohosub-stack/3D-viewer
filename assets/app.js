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

  if (!window.crypto || !crypto.subtle) {
    $('err').textContent = '이 브라우저에서는 열 수 없습니다. 최신 크롬·엣지·사파리로 열어 주세요.';
    $('lock').style.visibility = 'visible';
  } else {
    tryStored().then((ok) => { if (ok) start(); else $('lock').style.visibility = 'visible'; });
  }
}
