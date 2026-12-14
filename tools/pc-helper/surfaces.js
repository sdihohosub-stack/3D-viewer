'use strict';
// Make zero-thickness surfaces visible from both sides.
//
// iPhone AR Quick Look draws only the front of every triangle and ignores USD's doubleSided flag,
// so an open surface (a surface body, a decal quad) disappears when seen from behind.
// - USDZ: every mesh that has open edges gets a mirrored copy of its triangles (own points,
//   reversed winding, negated normals).
// - GLB: every material is marked doubleSided, which model-viewer and Android Scene Viewer honour.
//
// SolidCraft writes its USDZ as one text layer (root.usda). A binary (usdc) layer is left as it is.

const zlib = require('zlib');

// ---------- zip (USDZ = stored zip, each file's data aligned to 64 bytes) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readZip(buf) {
  // central directory gives sizes even when the local headers use data descriptors
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: no end of central directory');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central header');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(local + 26), lxlen = buf.readUInt16LE(local + 28);
    const raw = buf.slice(local + 30 + lnlen + lxlen, local + 30 + lnlen + lxlen + csize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data) throw new Error(`zip: unsupported method ${method}`);
    files.push({ name, data });
    p += 46 + nlen + xlen + clen;
  }
  return files;
}

function writeUsdz(files) {
  const parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    let pad = (64 - ((off + 30 + name.length + 4) % 64)) % 64;  // extra field: 4-byte header + pad
    const extra = Buffer.alloc(4 + pad);
    extra.writeUInt16LE(0x1986, 0); extra.writeUInt16LE(pad, 2);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(0, 10); h.writeUInt16LE(0x21, 12);  // 1980-01-01
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(f.data.length, 18); h.writeUInt32LE(f.data.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(extra.length, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0, 8);
    c.writeUInt16LE(0, 10); c.writeUInt16LE(0, 12); c.writeUInt16LE(0x21, 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(f.data.length, 20); c.writeUInt32LE(f.data.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, name);
    parts.push(h, name, extra, f.data);
    off += 30 + name.length + extra.length + f.data.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}

// ---------- usda text ----------
// one array attribute: `<type>[] <name> = [ ... ]` with an optional `( interpolation = "x" )`
const ARRAY_RE = /^([ \t]*)((?:uniform )?[A-Za-z0-9_]+)\[\] ([A-Za-z0-9_:]+) = \[([^\]]*)\]((?:\s*\(\s*(?:interpolation|elementSize) = [^)]*\))?)/gm;
const TUPLE_RE = /\([^()]*\)/g;

function splitItems(body, type) {
  if (body.includes('(')) return body.match(TUPLE_RE) || [];
  return body.split(',').map((s) => s.trim()).filter(Boolean);
}
const negTuple = (s) => '(' + s.slice(1, -1).split(',').map((v) => {
  const x = v.trim();
  return x.startsWith('-') ? x.slice(1) : x === '0' ? '0' : '-' + x;
}).join(', ') + ')';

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

// mesh body text (between its braces) → new body text, or null when the mesh is closed
function mirrorMesh(body) {
  const attrs = [];
  ARRAY_RE.lastIndex = 0;
  let m;
  while ((m = ARRAY_RE.exec(body))) {
    const interp = (/interpolation = "(\w+)"/.exec(m[5] || '') || [])[1] || null;
    attrs.push({ start: m.index, end: m.index + m[0].length, indent: m[1], type: m[2], name: m[3], body: m[4], tail: m[5] || '', interp });
  }
  const get = (n) => attrs.find((a) => a.name === n);
  const counts = get('faceVertexCounts'), idxA = get('faceVertexIndices'), ptsA = get('points');
  if (!counts || !idxA || !ptsA) return null;
  const C = splitItems(counts.body, 'int').map(Number);
  const I = splitItems(idxA.body, 'int').map(Number);
  const P = splitItems(ptsA.body, ptsA.type);
  if (!C.length || !P.length) return null;

  // open edges, with points welded by position (0.01 mm)
  const keyOf = P.map((t) => t.slice(1, -1).split(',').map((v) => Math.round(parseFloat(v) * 1e5)).join(','));
  const ids = new Map(); const W = keyOf.map((k) => { if (!ids.has(k)) ids.set(k, ids.size); return ids.get(k); });
  const edges = new Map();
  let o = 0;
  for (const c of C) {
    for (let k = 0; k < c; k++) {
      const a = W[I[o + k]], b = W[I[o + ((k + 1) % c)]];
      if (a === b) continue;
      const e = a < b ? a * 4294967296 + b : b * 4294967296 + a;
      edges.set(e, (edges.get(e) || 0) + 1);
    }
    o += c;
  }
  let open = 0;
  for (const v of edges.values()) if (v === 1) open++;
  if (!open) return null;

  const n = P.length, F = C.length;
  const starts = []; o = 0;
  for (const c of C) { starts.push(o); o += c; }
  const perFaceReversed = (items, map = (x) => x) => {
    const out = [];
    for (let f = 0; f < F; f++) for (let k = C[f] - 1; k >= 0; k--) out.push(map(items[starts[f] + k]));
    return out;
  };
  const isNormal = (a) => a.name === 'normals' || a.name === 'primvars:normals';
  const indexed = new Set(attrs.filter((a) => a.name.endsWith(':indices') && a.name.startsWith('primvars:')).map((a) => a.name.slice(0, -':indices'.length)));
  const interpOf = (name) => (get(name) || {}).interp;

  const replace = new Map();
  replace.set(counts, C.concat(C).join(', '));
  replace.set(idxA, I.concat(perFaceReversed(I, (x) => x + n)).join(', '));
  replace.set(ptsA, P.concat(P).join(', '));
  for (const a of attrs) {
    if (a === counts || a === idxA || a === ptsA) continue;
    if (a.name === 'indices') {  // GeomSubset face list
      const s = splitItems(a.body, 'int').map(Number);
      replace.set(a, s.concat(s.map((x) => x + F)).join(', '));
      continue;
    }
    // values of an indexed primvar follow its :indices array, not the faces
    const owner = a.name.endsWith(':indices') ? a.name.slice(0, -':indices'.length) : a.name;
    if (a.name !== owner && !indexed.has(owner)) continue;
    if (a.name === owner && indexed.has(owner)) continue;
    const interp = a.name === owner ? a.interp : interpOf(owner);
    if (!interp || interp === 'constant') continue;
    const items = splitItems(a.body, a.type);
    const flip = isNormal(a) ? negTuple : (x) => x;
    if (interp === 'faceVarying') replace.set(a, items.concat(perFaceReversed(items, flip)).join(', '));
    else if (interp === 'vertex' || interp === 'varying' || interp === 'uniform') replace.set(a, items.concat(items.map(flip)).join(', '));
  }

  let outText = '', last = 0;
  for (const a of attrs) {
    if (!replace.has(a)) continue;
    outText += body.slice(last, a.start) + `${a.indent}${a.type}[] ${a.name} = [${replace.get(a)}]${a.tail}`;
    last = a.end;
  }
  outText += body.slice(last);
  if (!/doubleSided\s*=/.test(outText)) outText = outText.replace(/\{/, '{\n            uniform bool doubleSided = 1');
  return outText;
}

function mirrorUsda(text) {
  const fixed = [];
  let out = '', last = 0;
  const re = /def Mesh "([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    const open = text.indexOf('{', m.index);
    const end = open < 0 ? -1 : findBlockEnd(text, open);
    if (end < 0) break;
    const nb = mirrorMesh(text.slice(open, end));
    if (nb !== null) {
      out += text.slice(last, open) + nb;
      last = end;
      fixed.push(m[1]);
    }
    re.lastIndex = end;
  }
  out += text.slice(last);
  return { text: out, fixed };
}


// ---------- meshes without any look ----------
// SolidCraft writes no material and no display colour for a body that keeps the default look.
// AR Quick Look draws such a mesh in flat magenta ("missing material"), so it gets a
// UsdPreviewSurface in SolidCraft's default body grey. A mesh that has a material or a display
// colour of its own or from a parent prim is left as it is.
const DEFAULT_RGB = [0.43415364, 0.49102085, 0.5647115];
const LOOK_RE = /rel material:binding\s*=|primvars:displayColor\s*=/;
function bindDefaultMaterials(text) {
  const root = (/defaultPrim\s*=\s*"([^"]+)"/.exec(text) || [])[1];
  if (!root) return { text, bound: [] };
  // every prim: its block and whether it carries a look in its own part (before its first child)
  const prims = [];
  const re = /def ([A-Za-z]+) "([^"]*)"/g;
  let m;
  while ((m = re.exec(text))) {
    const open = text.indexOf('{', m.index);
    const end = open < 0 ? -1 : findBlockEnd(text, open);
    if (end < 0) break;
    const body = text.slice(open, end);
    const child = body.search(/\n\s*def /);
    prims.push({ type: m[1], name: m[2], start: m.index, open, end, look: LOOK_RE.test(child < 0 ? body : body.slice(0, child)) });
  }
  const rootPrim = prims.find((p) => p.name === root && p.end > 0);
  if (!rootPrim) return { text, bound: [] };
  const targets = prims.filter((p) => p.type === 'Mesh' && !p.look &&
    !prims.some((a) => a.look && a.open < p.open && a.end > p.end));
  if (!targets.length) return { text, bound: [] };
  const mat = `/${root}/_DefaultLooks/Default`;
  let out = '', last = 0;
  for (const p of targets) {
    let header = text.slice(p.start, p.open);
    if (/apiSchemas\s*=\s*\[/.test(header)) {
      if (!header.includes('"MaterialBindingAPI"')) header = header.replace(/(apiSchemas\s*=\s*\[)/, '$1"MaterialBindingAPI", ');
    } else if (header.includes('(')) {
      header = header.replace(/\)\s*$/, '    prepend apiSchemas = ["MaterialBindingAPI"]\n)\n');
    } else {
      header = header.replace(/\s*$/, ' (\n    prepend apiSchemas = ["MaterialBindingAPI"]\n)\n');
    }
    out += text.slice(last, p.start) + header + `{\n            rel material:binding = <${mat}>`;
    last = p.open + 1;
  }
  out += text.slice(last);
  const scope = `\n    def Scope "_DefaultLooks"\n    {\n        def Material "Default"\n        {\n` +
    `            token outputs:surface.connect = <${mat}/PreviewSurface.outputs:surface>\n` +
    `            def Shader "PreviewSurface"\n            {\n                uniform token info:id = "UsdPreviewSurface"\n` +
    `                color3f inputs:diffuseColor = (${DEFAULT_RGB.join(', ')})\n` +
    `                float inputs:metallic = 0\n                float inputs:roughness = 0.5\n                token outputs:surface\n            }\n        }\n    }\n`;
  // the root block starts before every target, so its brace is still at the same place in `out`
  const ro = rootPrim.open;
  out = out.slice(0, ro + 1) + scope + out.slice(ro + 1);
  return { text: out, bound: targets.map((p) => p.name) };
}

// → { buf, fixed: [mesh names], bound: [mesh names given a default material], skipped?: reason }
function usdzBothSides(buf) {
  let files;
  try { files = readZip(buf); } catch (e) { return { buf, fixed: [], bound: [], skipped: e.message }; }
  if (!files.length || !/\.usda$/i.test(files[0].name)) return { buf, fixed: [], bound: [], skipped: '텍스트(usda) 형식이 아님' };
  const r = mirrorUsda(files[0].data.toString('utf8'));
  const b = bindDefaultMaterials(r.text);
  if (!r.fixed.length && !b.bound.length) return { buf, fixed: [], bound: [] };
  files[0] = { name: files[0].name, data: Buffer.from(b.text, 'utf8') };
  return { buf: writeUsdz(files), fixed: r.fixed, bound: b.bound };
}

// → { buf, changed: number of materials marked }
function glbDoubleSided(buf) {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) return { buf, changed: 0 };
  const jlen = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== 0x4e4f534a) return { buf, changed: 0 };
  const json = JSON.parse(buf.slice(20, 20 + jlen).toString('utf8').replace(/[\u0000 ]+$/, ''));
  let changed = 0;
  for (const m of json.materials || []) if (!m.doubleSided) { m.doubleSided = true; changed++; }
  // primitives without a material use glTF's single-sided default: give them a double-sided one
  let plain = -1;
  for (const mesh of json.meshes || []) for (const pr of mesh.primitives || []) {
    if (pr.material === undefined) {
      if (plain < 0) {
        json.materials = json.materials || [];
        plain = json.materials.push({ name: 'default (double sided)', doubleSided: true, pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.5 } }) - 1;
      }
      pr.material = plain; changed++;
    }
  }
  if (!changed) return { buf, changed: 0 };
  let j = Buffer.from(JSON.stringify(json), 'utf8');
  if (j.length % 4) j = Buffer.concat([j, Buffer.alloc(4 - (j.length % 4), 0x20)]);
  const rest = buf.slice(20 + jlen);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + j.length + rest.length, 8);
  head.writeUInt32LE(j.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
  return { buf: Buffer.concat([head, j, rest]), changed };
}

module.exports = { usdzBothSides, bindDefaultMaterials, glbDoubleSided, readZip, writeUsdz, crc32 };
