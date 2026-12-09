'use strict';
// Shrink a big CAD export (the GLB + USDZ SolidCraft writes) so it fits GitHub (≤ 90 MB a file) and
// still opens on a phone.
//
// Every mesh is welded by position (CAD exports split vertices at each face border), simplified with
// meshoptimizer (quadric edge collapse) under ONE world-space error for the whole model, and given
// fresh normals with a crease angle. The error is searched so each file falls under its byte budget:
// dense details (tyre treads, text, fillets) lose triangles first, big smooth panels keep their shape.
// Meshes this code cannot rebuild safely (textures, vertex colours, face subsets, morph targets) are
// left exactly as they were.

const MeshoptSimplifier = require('./vendor/meshopt_simplifier.js');
const { readZip, writeUsdz, usdzBothSides } = require('./surfaces');

const CREASE = Math.cos((35 * Math.PI) / 180);  // sharper than this between triangles → hard edge
const MIN_ERR = 1e-6;                            // metres

// ---------- geometry ----------
function bboxDiag(pos) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  return pos.length ? Math.hypot(x1 - x0, y1 - y0, z1 - z0) : 0;
}

// merge vertices at the same position (within tol) and drop degenerate triangles
function weld(pos, idx) {
  const diag = bboxDiag(pos);
  const q = 1 / Math.max(diag * 1e-7, 1e-12);
  const n = pos.length / 3;
  const map = new Map();
  const remap = new Uint32Array(n);
  let out = new Float32Array(Math.max(3, pos.length)), m = 0;
  for (let i = 0; i < n; i++) {
    const k = Math.round(pos[3 * i] * q) + ',' + Math.round(pos[3 * i + 1] * q) + ',' + Math.round(pos[3 * i + 2] * q);
    let v = map.get(k);
    if (v === undefined) {
      v = m; map.set(k, v);
      out[3 * m] = pos[3 * i]; out[3 * m + 1] = pos[3 * i + 1]; out[3 * m + 2] = pos[3 * i + 2];
      m++;
    }
    remap[i] = v;
  }
  const tri = new Uint32Array(idx.length);
  let t = 0;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = remap[idx[i]], b = remap[idx[i + 1]], c = remap[idx[i + 2]];
    if (a === b || b === c || a === c) continue;
    tri[t++] = a; tri[t++] = b; tri[t++] = c;
  }
  return { pos: out.slice(0, 3 * m), idx: tri.slice(0, t), diag };
}

// indices of a simplified version within `err` (in the mesh's own units); never empty
function simplifyAt(w, err) {
  if (!w.idx.length) return w.idx;
  let r = MeshoptSimplifier.simplify(w.idx, w.pos, 3, 0, err, ['ErrorAbsolute'])[0];
  if (!r.length) {  // the whole part is smaller than the error: keep a coarse version, not nothing
    const target = Math.min(w.idx.length, 36);
    r = MeshoptSimplifier.simplify(w.idx, w.pos, 3, target - (target % 3), 1, [])[0];
    if (!r.length) r = w.idx.slice(0, 3);
  }
  return r;
}

// positions + indices → split vertices with crease-aware normals
function withNormals(P, I) {
  const T = I.length / 3, nv = P.length / 3;
  const fn = new Float32Array(T * 3), fa = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    const a = 3 * I[3 * t], b = 3 * I[3 * t + 1], c = 3 * I[3 * t + 2];
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    fa[t] = l;
    if (l > 0) { fn[3 * t] = nx / l; fn[3 * t + 1] = ny / l; fn[3 * t + 2] = nz / l; }
  }
  // vertex → triangle corners
  const start = new Uint32Array(nv + 1);
  for (let i = 0; i < I.length; i++) start[I[i] + 1]++;
  for (let v = 0; v < nv; v++) start[v + 1] += start[v];
  const fill = start.slice(0, nv), corner = new Uint32Array(I.length);
  for (let i = 0; i < I.length; i++) corner[fill[I[i]]++] = i;

  const outIdx = new Uint32Array(I.length);
  const op = [], on = [];
  const local = new Map();
  for (let v = 0; v < nv; v++) {
    local.clear();
    for (let s = start[v]; s < start[v + 1]; s++) {
      const ci = corner[s], t = (ci / 3) | 0;
      let nx = 0, ny = 0, nz = 0;
      const tx = fn[3 * t], ty = fn[3 * t + 1], tz = fn[3 * t + 2];
      for (let s2 = start[v]; s2 < start[v + 1]; s2++) {
        const t2 = (corner[s2] / 3) | 0;
        const d = tx * fn[3 * t2] + ty * fn[3 * t2 + 1] + tz * fn[3 * t2 + 2];
        if (t2 === t || d >= CREASE) { nx += fn[3 * t2] * fa[t2]; ny += fn[3 * t2 + 1] * fa[t2]; nz += fn[3 * t2 + 2] * fa[t2]; }
      }
      let l = Math.hypot(nx, ny, nz);
      if (!(l > 0)) { nx = tx; ny = ty; nz = tz; l = Math.hypot(nx, ny, nz) || 1; if (!(Math.hypot(tx, ty, tz) > 0)) { nz = 1; l = 1; } }
      nx /= l; ny /= l; nz /= l;
      const key = Math.round(nx * 1000) + ',' + Math.round(ny * 1000) + ',' + Math.round(nz * 1000);
      let id = local.get(key);
      if (id === undefined) {
        id = op.length / 3; local.set(key, id);
        op.push(P[3 * v], P[3 * v + 1], P[3 * v + 2]); on.push(nx, ny, nz);
      }
      outIdx[ci] = id;
    }
  }
  return { pos: Float32Array.from(op), nrm: Float32Array.from(on), idx: outIdx };
}

// the world-space error (metres) at which all meshes together keep about `target` triangles
function searchError(items, target, diag) {
  const count = (e) => items.reduce((s, it) => s + simplifyAt(it.w, e / it.scale).length / 3, 0);
  let lo = MIN_ERR, hi = Math.max(diag * 0.05, MIN_ERR * 10);
  if (count(lo) <= target) return lo;
  for (let k = 0; k < 14; k++) {
    const mid = Math.sqrt(lo * hi);
    if (count(mid) > target) lo = mid; else hi = mid;
  }
  return hi;
}

// shared driver: build(err) → Buffer; measure(buf) → bytes that count against the budget
function fit(items, origTris, origBytes, max, diag, build, measure) {
  let target = Math.max(1000, Math.floor((origTris * max) / Math.max(origBytes, 1)));
  let best = null;
  for (let round = 0; round < 5; round++) {
    const err = searchError(items, target, diag);
    const buf = build(err);
    const size = measure(buf);
    if (size <= max && (!best || buf.length > best.buf.length)) best = { buf, err, size };
    const ratio = max / size;
    if (size <= max && ratio < 1.6) break;  // close enough to the budget
    target = Math.max(1000, Math.floor(target * ratio * 0.92));
    if (round === 4 && !best) best = { buf, err, size };
  }
  return best;
}

// ---------- GLB ----------
function parseGlb(buf) {
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('GLB 형식이 아님');
  let off = 12, json = null, bin = Buffer.alloc(0);
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4);
    const chunk = buf.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8').replace(/[\u0000 ]+$/, ''));
    else if (type === 0x004e4942) bin = chunk;
    off += 8 + len;
  }
  return { json, bin };
}
const COMP = { 5120: [Int8Array, 1], 5121: [Uint8Array, 1], 5122: [Int16Array, 2], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
function readAccessor(json, bin, ai) {
  const a = json.accessors[ai];
  if (a.bufferView === undefined || a.sparse) return null;
  const bv = json.bufferViews[a.bufferView];
  const [Ctor, size] = COMP[a.componentType];
  const nc = NCOMP[a.type];
  const stride = bv.byteStride || nc * size;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = new Ctor(a.count * nc);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const get = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[a.componentType];
  for (let i = 0; i < a.count; i++) for (let c = 0; c < nc; c++) out[i * nc + c] = dv[get](base + i * stride + c * size, true);
  return out;
}
function mat4(n) {
  if (n.matrix) return n.matrix.slice();
  const [x, y, z, w] = n.rotation || [0, 0, 0, 1], [sx, sy, sz] = n.scale || [1, 1, 1], [tx, ty, tz] = n.translation || [0, 0, 0];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}
function mul(a, b) {  // column-major a*b
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
function meshScales(json) {
  const scale = new Map();
  const visit = (ni, parent, depth) => {
    if (depth > 64) return;
    const n = json.nodes[ni];
    const m = mul(parent, mat4(n));
    if (n.mesh !== undefined) {
      const s = Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10]));
      scale.set(n.mesh, Math.max(scale.get(n.mesh) || 0, s));
    }
    for (const c of n.children || []) visit(c, m, depth + 1);
  };
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const sc of json.scenes || []) for (const r of sc.nodes || []) visit(r, I, 0);
  return scale;
}

function shrinkGlb(buf, max) {
  const { json, bin } = parseGlb(buf);
  const used = json.extensionsUsed || [];
  if (used.some((e) => /draco|meshopt|quantization/i.test(e))) return { buf, skipped: '압축된 GLB' };
  const scales = meshScales(json);
  const items = [];
  let origTris = 0;
  (json.meshes || []).forEach((mesh, mi) => mesh.primitives.forEach((pr, pi) => {
    const attrs = Object.keys(pr.attributes || {});
    const tris = pr.indices !== undefined ? json.accessors[pr.indices].count / 3 : (json.accessors[pr.attributes.POSITION] || { count: 0 }).count / 3;
    origTris += tris;
    if ((pr.mode !== undefined && pr.mode !== 4) || pr.targets || attrs.some((a) => a !== 'POSITION' && a !== 'NORMAL')) return;
    const pa = json.accessors[pr.attributes.POSITION];
    if (!pa || pa.componentType !== 5126 || pa.type !== 'VEC3') return;
    const pos = readAccessor(json, bin, pr.attributes.POSITION);
    if (!pos) return;
    let idx = pr.indices !== undefined ? readAccessor(json, bin, pr.indices) : null;
    if (pr.indices !== undefined && !idx) return;
    if (!idx) { idx = new Uint32Array(pos.length / 3); for (let i = 0; i < idx.length; i++) idx[i] = i; }
    items.push({ mi, pi, w: weld(pos, Uint32Array.from(idx)), scale: scales.get(mi) || 1 });
  }));
  if (!items.length) return { buf, skipped: '줄일 수 있는 메시가 없음' };
  const diag = Math.max(...items.map((it) => it.w.diag * it.scale));
  const build = (err) => buildGlb(json, bin, items, err);
  const best = fit(items, origTris, buf.length, max, diag, build, (b) => b.length);
  return { buf: best.buf, err: best.err, tris: countTris(best.buf) };
}
function countTris(glb) {
  const { json } = parseGlb(glb);
  let t = 0;
  for (const m of json.meshes || []) for (const pr of m.primitives) t += pr.indices !== undefined ? json.accessors[pr.indices].count / 3 : 0;
  return Math.round(t);
}

function buildGlb(json0, bin, items, err) {
  const json = JSON.parse(JSON.stringify(json0));
  const chunks = [];
  let off = 0;
  const views = [];  // new bufferViews
  const push = (data, target, stride) => {
    const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const pad = (4 - (off % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); off += pad; }
    chunks.push(b);
    const v = { buffer: 0, byteOffset: off, byteLength: b.length };
    if (target) v.target = target;
    if (stride) v.byteStride = stride;
    off += b.length;
    return views.push(v) - 1;
  };
  const accessors = [];
  // keep every accessor that is still referenced, copying its bufferView once
  const viewMap = new Map();
  const keepView = (vi) => {
    if (viewMap.has(vi)) return viewMap.get(vi);
    const v = json0.bufferViews[vi];
    const data = bin.subarray(v.byteOffset || 0, (v.byteOffset || 0) + v.byteLength);
    const ni = push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), v.target, v.byteStride);
    if (v.name) views[ni].name = v.name;
    viewMap.set(vi, ni);
    return ni;
  };
  const accMap = new Map();
  const keepAcc = (ai) => {
    if (accMap.has(ai)) return accMap.get(ai);
    const a = JSON.parse(JSON.stringify(json0.accessors[ai]));
    if (a.bufferView !== undefined) a.bufferView = keepView(a.bufferView);
    if (a.sparse) { a.sparse.indices.bufferView = keepView(a.sparse.indices.bufferView); a.sparse.values.bufferView = keepView(a.sparse.values.bufferView); }
    const ni = accessors.push(a) - 1;
    accMap.set(ai, ni);
    return ni;
  };
  const done = new Map(items.map((it) => [it.mi + ':' + it.pi, it]));
  json.meshes.forEach((mesh, mi) => mesh.primitives.forEach((pr, pi) => {
    const it = done.get(mi + ':' + pi);
    if (!it) {
      for (const k of Object.keys(pr.attributes)) pr.attributes[k] = keepAcc(pr.attributes[k]);
      if (pr.indices !== undefined) pr.indices = keepAcc(pr.indices);
      if (pr.targets) pr.targets = pr.targets.map((t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, keepAcc(v)])));
      return;
    }
    const s = withNormals(it.w.pos, simplifyAt(it.w, err / it.scale));
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < s.pos.length; i += 3) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c], s.pos[i + c]); max[c] = Math.max(max[c], s.pos[i + c]); }
    const nv = s.pos.length / 3;
    const idx = nv < 65536 ? Uint16Array.from(s.idx) : s.idx;
    pr.attributes = {
      POSITION: accessors.push({ bufferView: push(s.pos, 34962), componentType: 5126, count: nv, type: 'VEC3', min, max }) - 1,
      NORMAL: accessors.push({ bufferView: push(s.nrm, 34962), componentType: 5126, count: nv, type: 'VEC3' }) - 1,
    };
    pr.indices = accessors.push({ bufferView: push(idx, 34963), componentType: nv < 65536 ? 5123 : 5125, count: idx.length, type: 'SCALAR' }) - 1;
  }));
  for (const sk of json.skins || []) if (sk.inverseBindMatrices !== undefined) sk.inverseBindMatrices = keepAcc(sk.inverseBindMatrices);
  for (const an of json.animations || []) for (const sm of an.samplers || []) { sm.input = keepAcc(sm.input); sm.output = keepAcc(sm.output); }
  for (const im of json.images || []) if (im.bufferView !== undefined) im.bufferView = keepView(im.bufferView);
  json.accessors = accessors;
  json.bufferViews = views;
  const pad = (4 - (off % 4)) % 4;
  if (pad) { chunks.push(Buffer.alloc(pad)); off += pad; }
  json.buffers = [{ byteLength: off }];
  json.asset = Object.assign({}, json.asset, { extras: Object.assign({}, (json.asset || {}).extras, { simplified: `daily-3d-helper, ${(err * 1000).toFixed(2)} mm` }) });
  let j = Buffer.from(JSON.stringify(json), 'utf8');
  if (j.length % 4) j = Buffer.concat([j, Buffer.alloc(4 - (j.length % 4), 0x20)]);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + off, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(j.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(off, 0); bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, jh, j, bh, ...chunks]);
}

// ---------- USDZ (SolidCraft writes one text layer, root.usda) ----------
const ARRAY_RE = /^([ \t]*)((?:uniform )?[A-Za-z0-9_]+)\[\] ([A-Za-z0-9_:]+) = \[([^\]]*)\]((?:\s*\(\s*(?:interpolation|elementSize) = [^)]*\))?)/gm;
const NUM_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
function nums(s) {
  let a = new Float64Array(1024), n = 0, m;
  NUM_RE.lastIndex = 0;
  while ((m = NUM_RE.exec(s))) {
    if (n === a.length) { const b = new Float64Array(n * 2); b.set(a); a = b; }
    a[n++] = +m[0];
  }
  return a.subarray(0, n);
}
function findBlockEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') { i = text.indexOf('"', i + 1); if (i < 0) return -1; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}
const fp = (x) => { const v = Math.round(x * 1e6) / 1e6; return v === 0 ? '0' : String(v); };
const fn4 = (x) => { const v = Math.round(x * 1e4) / 1e4; return v === 0 ? '0' : String(v); };
function tuples(a, f) {
  const out = new Array(a.length / 3);
  for (let i = 0; i < out.length; i++) out[i] = `(${f(a[3 * i])}, ${f(a[3 * i + 1])}, ${f(a[3 * i + 2])})`;
  return out.join(', ');
}

// mesh block body → parsed geometry, or null when it carries data this code would lose
function parseUsdMesh(body) {
  if (/\bdef\s+GeomSubset\b/.test(body)) return null;
  const attrs = [];
  ARRAY_RE.lastIndex = 0;
  let m;
  while ((m = ARRAY_RE.exec(body))) {
    const interp = (/interpolation = "(\w+)"/.exec(m[5] || '') || [])[1] || null;
    attrs.push({ start: m.index, end: m.index + m[0].length, indent: m[1], type: m[2], name: m[3], body: m[4], interp });
  }
  const get = (n) => attrs.find((a) => a.name === n);
  const C = get('faceVertexCounts'), I = get('faceVertexIndices'), P = get('points');
  if (!C || !I || !P) return null;
  for (const a of attrs) {
    if ([C, I, P].includes(a) || a.name === 'normals' || a.name === 'extent') continue;
    if (a.interp && a.interp !== 'constant') return null;  // per-vertex/face data we would have to carry
    if (a.name.endsWith(':indices') || a.name === 'indices') return null;
  }
  const counts = nums(C.body), ind = nums(I.body), pts = nums(P.body);
  const tri = [];
  let o = 0;
  for (const c of counts) {  // fan-triangulate polygons
    for (let k = 1; k + 1 < c; k++) tri.push(ind[o], ind[o + k], ind[o + k + 1]);
    o += c;
  }
  return { attrs, C, I, P, N: get('normals'), w: weld(Float32Array.from(pts), Uint32Array.from(tri)), tris: tri.length / 3 };
}

function writeUsdMesh(body, mm, s) {
  const reps = [
    [mm.C, `${mm.C.indent}int[] faceVertexCounts = [${'3, '.repeat(s.idx.length / 3).slice(0, -2)}]`],
    [mm.I, `${mm.I.indent}int[] faceVertexIndices = [${Array.prototype.join.call(s.idx, ', ')}]`],
    [mm.P, `${mm.P.indent}point3f[] points = [${tuples(s.pos, fp)}]`],
  ];
  const nrm = `normal3f[] normals = [${tuples(s.nrm, fn4)}] (\n${mm.P.indent}    interpolation = "vertex"\n${mm.P.indent})`;
  if (mm.N) {
    // replace the whole attribute including its ( interpolation = ... ) metadata
    const tail = /^\s*\(\s*interpolation = "\w+"\s*\)/.exec(body.slice(mm.N.end));
    reps.push([{ start: mm.N.start, end: mm.N.end + (tail ? tail[0].length : 0) }, `${mm.N.indent}${nrm}`]);
  } else reps.push([{ start: mm.P.end, end: mm.P.end }, `\n${mm.P.indent}${nrm}`]);
  reps.sort((a, b) => a[0].start - b[0].start);
  let out = '', last = 0;
  for (const [a, text] of reps) { out += body.slice(last, a.start) + text; last = a.end; }
  return out + body.slice(last);
}

function shrinkUsdz(buf, max) {
  const files = readZip(buf);
  if (!files.length || !/\.usda$/i.test(files[0].name)) return { buf, skipped: '텍스트(usda) 형식이 아님' };
  const text = files[0].data.toString('utf8');
  const mpu = +((/metersPerUnit = ([\d.eE+-]+)/.exec(text.slice(0, 2000)) || [])[1] || 1);
  const meshes = [];
  const re = /def Mesh "[^"]*"/g;
  let m, origTris = 0;
  while ((m = re.exec(text))) {
    const open = text.indexOf('{', m.index);
    const end = open < 0 ? -1 : findBlockEnd(text, open);
    if (end < 0) break;
    const mm = parseUsdMesh(text.slice(open, end));
    if (mm) { meshes.push({ open, end, mm, w: mm.w, scale: mpu }); origTris += mm.tris; }
    re.lastIndex = end;
  }
  if (!meshes.length) return { buf, skipped: '줄일 수 있는 메시가 없음' };
  const diag = Math.max(...meshes.map((it) => it.w.diag * it.scale));
  const build = (err) => {
    let out = '', last = 0;
    for (const it of meshes) {
      const s = withNormals(it.w.pos, simplifyAt(it.w, err / it.scale));
      out += text.slice(last, it.open) + writeUsdMesh(text.slice(it.open, it.end), it.mm, s);
      last = it.end;
    }
    out += text.slice(last);
    return writeUsdz([{ name: files[0].name, data: Buffer.from(out, 'utf8') }, ...files.slice(1)]);
  };
  // what is published is the double-sided version (open surfaces get a mirrored copy)
  const best = fit(meshes, origTris, buf.length * 2, max, diag, build, (b) => usdzBothSides(b).buf.length);
  return { buf: best.buf, err: best.err };
}

// → { glb, usdz, report } ; files under their budget are returned as they are
async function shrinkModel(glb, usdz, { glbMax = 40e6, usdzMax = 70e6 } = {}) {
  await MeshoptSimplifier.ready;
  const report = {};
  if (glb.length > glbMax) {
    const r = shrinkGlb(glb, glbMax);
    report.glb = r.skipped ? { skipped: r.skipped } : { from: glb.length, to: r.buf.length, errMm: +(r.err * 1000).toFixed(2), tris: r.tris };
    glb = r.buf;
  }
  // the budget is checked after mirroring, so even a moderately sized USDZ may need shrinking
  if (usdz.length > usdzMax / 2 && usdzBothSides(usdz).buf.length > usdzMax) {
    const r = shrinkUsdz(usdz, usdzMax);
    report.usdz = r.skipped ? { skipped: r.skipped } : { from: usdz.length, to: r.buf.length, errMm: +(r.err * 1000).toFixed(2) };
    usdz = r.buf;
  }
  return { glb, usdz, report };
}

module.exports = { shrinkModel, shrinkGlb, shrinkUsdz };

// The helper runs this file as its own process (big models need a few GB of memory, and the
// helper's dashboard must stay responsive meanwhile):
//   node --max-old-space-size=8192 simplify.js <in.glb> <in.usdz> <out.glb> <out.usdz> <glbMax> <usdzMax>
// Prints one JSON line {report} on success.
if (require.main === module) {
  const fs = require('fs');
  const [ig, iu, og, ou, gm, um] = process.argv.slice(2);
  shrinkModel(fs.readFileSync(ig), fs.readFileSync(iu), { glbMax: +gm, usdzMax: +um })
    .then((r) => {
      fs.writeFileSync(og, r.glb);
      fs.writeFileSync(ou, r.usdz);
      process.stdout.write(JSON.stringify({ report: r.report }) + '\n');
    })
    .catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
}
