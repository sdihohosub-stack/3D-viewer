"""CAD/mesh file -> real-scale GLB + USDZ (+ meta.json).

usage: python3 convert.py <input> <outdir>
Supports .step/.stp/.iges/.igs (OpenCascade, keeps colors) and
.stl/.3mf/.obj/.glb (trimesh, assumed millimetres).
Output: model is in metres, centred on X/Z, resting on Y=0 (floor), Y up.
"""
import sys, os, json, tempfile, re, struct
import numpy as np
import trimesh

DEFAULT_RGBA = (200, 200, 204, 255)


def occ_to_glb(src, out_glb):
    from OCP.TDocStd import TDocStd_Document
    from OCP.TCollection import TCollection_ExtendedString, TCollection_AsciiString
    from OCP.XCAFDoc import XCAFDoc_DocumentTool
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.RWGltf import RWGltf_CafWriter
    from OCP.RWMesh import RWMesh_CoordinateSystem
    from OCP.Message import Message_ProgressRange
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.TDF import TDF_ChildIterator
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from OCP.OCP.collections import IndexedDataMap_TCollection_AsciiString_TCollection_AsciiString as M

    ext = src.lower().rsplit('.', 1)[-1]
    doc = TDocStd_Document(TCollection_ExtendedString("XmlOcaf"))
    if ext in ('step', 'stp'):
        from OCP.STEPCAFControl import STEPCAFControl_Reader as R
    else:
        from OCP.IGESCAFControl import IGESCAFControl_Reader as R
    r = R()
    r.SetColorMode(True); r.SetNameMode(True)
    if r.ReadFile(src) != IFSelect_RetDone:
        raise RuntimeError('read failed')
    if not r.Transfer(doc):
        raise RuntimeError('transfer failed')
    st = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())

    shapes = []
    it = TDF_ChildIterator(st.Label(), False)
    while it.More():
        lab = it.Value()
        if st.IsShape_s(lab) and not st.IsAssembly_s(lab):
            shapes.append(st.GetShape_s(lab))
        it.Next()
    if not shapes:
        raise RuntimeError('no shapes')
    # adaptive deflection from overall size (mm)
    box = Bnd_Box()
    for s in shapes:
        BRepBndLib.Add_s(s, box)
    pmin, pmax = box.CornerMin(), box.CornerMax()
    diag = float(pmin.Distance(pmax))
    defl = min(max(diag * 0.0004, 0.01), 1.0)
    for s in shapes:
        BRepMesh_IncrementalMesh(s, defl, False, 0.35, True)

    w = RWGltf_CafWriter(TCollection_AsciiString(out_glb), True)
    cs = w.ChangeCoordinateSystemConverter()
    cs.SetInputLengthUnit(0.001)
    cs.SetInputCoordinateSystem(RWMesh_CoordinateSystem.RWMesh_CoordinateSystem_Zup)
    cs.SetOutputCoordinateSystem(RWMesh_CoordinateSystem.RWMesh_CoordinateSystem_glTF)
    if not w.Perform(doc, M(), Message_ProgressRange()):
        raise RuntimeError('gltf write failed')


MAX_PARTS = 200
REST = '\0rest'
GENERIC = re.compile(r'^(SOLID|COMPOUND|SHELL|FACE|BODY|COMPSOLID|Body|Solid)( ?\(\d+\))?$')


def _material(g):
    rgba, met, rou = DEFAULT_RGBA, 0.0, 0.5
    vis = g.visual
    m = getattr(vis, 'material', None)
    if m is not None and getattr(m, 'baseColorFactor', None) is not None:
        rgba = tuple(int(x) for x in m.baseColorFactor)
        met = float(m.metallicFactor if m.metallicFactor is not None else 0)
        rou = float(m.roughnessFactor if m.roughnessFactor is not None else 0.5)
    elif m is not None and getattr(m, 'diffuse', None) is not None:
        rgba = tuple(int(x) for x in m.diffuse)
    elif getattr(vis, 'kind', None) == 'face' and len(vis.face_colors):
        c = np.round(vis.face_colors.mean(0)).astype(int)
        rgba = tuple(int(x) for x in c)
    return (rgba, round(met, 3), round(rou, 3))


def collect(scene_or_mesh, assume_mm, part_nodes=None):
    """-> (meshes, part_names). One part per CAD body (or per node for mesh formats), split only by material
    inside a part: meshes = [[key(rgba,met,rou), V, N, F, open_faces, part_index], ...] in metres, Y up.
    part_nodes: names of the scene nodes that are parts (OpenCascade's glTF writes one node per body and
    one primitive per face); geometry below such a node belongs to it."""
    sc = scene_or_mesh
    if isinstance(sc, trimesh.Trimesh):
        sc = trimesh.Scene(sc)
    par = sc.graph.transforms.parents
    parts = {}  # part key -> list of (key, v, n, f)
    for node in sc.graph.nodes_geometry:
        T, gname = sc.graph[node]
        g = sc.geometry[gname]
        if not isinstance(g, trimesh.Trimesh) or len(g.faces) == 0:
            continue
        pk = node
        if part_nodes:
            x = node
            while x not in part_nodes and x in par:
                x = par[x]
            if x in part_nodes:
                pk = x
        v = trimesh.transformations.transform_points(g.vertices, T)
        n = g.vertex_normals @ T[:3, :3].T
        parts.setdefault(pk, []).append((_material(g), v, n, np.asarray(g.faces)))
    if len(parts) > MAX_PARTS:
        # thousands of tiny bodies (PCB components) would mean thousands of draw calls on a phone:
        # keep the biggest bodies as parts and merge the rest into one part
        def span(pieces):
            v = np.vstack([p[1] for p in pieces])
            return float(np.linalg.norm(v.max(0) - v.min(0)))
        ranked = sorted(parts, key=lambda k: -span(parts[k]))
        rest = [p for k in ranked[MAX_PARTS - 1:] for p in parts[k]]
        parts = {k: parts[k] for k in ranked[:MAX_PARTS - 1]}
        parts[REST] = rest
    meshes, names = [], []
    for pk, pieces in parts.items():
        pi = len(names)
        nm = pk.rsplit(':', 1)[0] if ':' in pk else pk
        if pk == REST:
            nm = '기타 작은 부품'
        elif GENERIC.match(nm) and par.get(pk) not in (None, sc.graph.base_frame):
            nm = par[pk].rsplit(':', 1)[0]
        names.append(nm)
        # a surface body (open edges): mirrored in the USDZ, since iPhone AR shows one side only
        off, Fs = 0, []
        for _, v, _, f in pieces:
            Fs.append(f + off); off += len(v)
        is_open = has_open_edges(np.vstack([p[1] for p in pieces]), np.vstack(Fs))
        bykey = {}
        for key, v, nn, f in pieces:
            bykey.setdefault(key, []).append((v, nn, f))
        for key, lst in bykey.items():
            vs, ns, fs, o = [], [], [], 0
            for v, nn, f in lst:
                vs.append(v); ns.append(nn); fs.append(f + o); o += len(v)
            V = np.vstack(vs).astype(np.float64)
            N = np.vstack(ns).astype(np.float32)
            F = np.vstack(fs).astype(np.uint32)
            if assume_mm:
                V = V * 0.001
            N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-9)
            meshes.append([key, V, N, F, np.arange(len(F)) if is_open else np.zeros(0, int), pi])
    return meshes, names


def has_open_edges(V, F):
    """True when the triangles (points welded at 0.01 mm) leave an edge with only one face."""
    _, inv = np.unique(np.round(np.asarray(V, float) * (1e2 if np.abs(V).max() > 10 else 1e5)), axis=0, return_inverse=True)
    W = inv.ravel()[np.asarray(F)]
    e = np.sort(np.concatenate([W[:, [0, 1]], W[:, [1, 2]], W[:, [2, 0]]]), axis=1)
    e = e[e[:, 0] != e[:, 1]]
    _, cnt = np.unique(e, axis=0, return_counts=True)
    return bool((cnt == 1).any())


def write_outputs(meshes, outdir, zup_source=False, names=None):
    from pxr import Usd, UsdGeom, UsdShade, Sdf, Gf, Vt, UsdUtils
    if zup_source:  # mesh formats (STL/3MF) are usually Z-up: rotate to Y-up
        R = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], float)
        for m in meshes:
            m[1] = m[1] @ R.T; m[2] = (m[2] @ R.T).astype(np.float32)
    allv = np.vstack([m[1] for m in meshes])
    lo, hi = allv.min(0), allv.max(0)
    off = np.array([-(lo[0] + hi[0]) / 2, -lo[1], -(lo[2] + hi[2]) / 2])
    for m in meshes:
        m[1] = (m[1] + off).astype(np.float32)

    # node "P0007_1" = part 7, its 2nd material: the web viewer colours section caps (and will move
    # exploded parts) per part; the part's CAD name goes into the node's extras
    out = trimesh.Scene()
    node_part = {}
    for i, (key, V, N, F, _, pi) in enumerate(meshes):
        col, met, rou = key
        mat = trimesh.visual.material.PBRMaterial(name=f"mat_{i}", baseColorFactor=list(col),
                                                  metallicFactor=met, roughnessFactor=rou, doubleSided=True)
        tm = trimesh.Trimesh(vertices=V, faces=F, vertex_normals=N, process=False,
                             visual=trimesh.visual.TextureVisuals(material=mat))
        nn = f"P{pi:04d}_{i}"
        node_part[nn] = pi
        out.add_geometry(tm, node_name=nn, geom_name=nn)
    glb = os.path.join(outdir, 'model.glb')
    out.export(glb)
    if names:
        add_part_names(glb, node_part, names)

    usdc = os.path.join(outdir, 'model.usdc')
    stage = Usd.Stage.CreateNew(usdc)
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y)
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)
    root = UsdGeom.Xform.Define(stage, '/model')
    stage.SetDefaultPrim(root.GetPrim())
    UsdGeom.Xform.Define(stage, '/model/Geom')
    UsdGeom.Scope.Define(stage, '/model/Materials')
    usd_mats = {}
    for i, (key, V, N, F, opn, _) in enumerate(meshes):
        col, met, rou = key
        if len(opn):  # surfaces: add a mirrored copy with its own points and flipped normals
            used, back = np.unique(F[opn][:, ::-1], return_inverse=True)
            back = back.reshape(-1, 3) + len(V)
            V, N, F = np.vstack([V, V[used]]), np.vstack([N, -N[used]]), np.vstack([F, back])
        if key not in usd_mats:  # parts of one colour share a material
            mp = f'/model/Materials/mat_{len(usd_mats)}'
            mat = UsdShade.Material.Define(stage, mp)
            sh = UsdShade.Shader.Define(stage, mp + '/PBR')
            sh.CreateIdAttr('UsdPreviewSurface')
            lin = np.array(col[:3], float) / 255.0  # glTF factors are linear
            sh.CreateInput('diffuseColor', Sdf.ValueTypeNames.Color3f).Set(Gf.Vec3f(*map(float, lin)))
            sh.CreateInput('metallic', Sdf.ValueTypeNames.Float).Set(float(met))
            sh.CreateInput('roughness', Sdf.ValueTypeNames.Float).Set(float(rou))
            if col[3] < 255:
                sh.CreateInput('opacity', Sdf.ValueTypeNames.Float).Set(col[3] / 255.0)
            mat.CreateSurfaceOutput().ConnectToSource(sh.ConnectableAPI(), 'surface')
            usd_mats[key] = mat
        mat = usd_mats[key]
        m = UsdGeom.Mesh.Define(stage, f'/model/Geom/part_{i}')
        m.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(V))
        m.CreateFaceVertexCountsAttr(Vt.IntArray.FromNumpy(np.full(len(F), 3, np.int32)))
        m.CreateFaceVertexIndicesAttr(Vt.IntArray.FromNumpy(F.reshape(-1).astype(np.int32)))
        m.CreateNormalsAttr(Vt.Vec3fArray.FromNumpy(N))
        m.SetNormalsInterpolation(UsdGeom.Tokens.vertex)
        m.CreateSubdivisionSchemeAttr(UsdGeom.Tokens.none)
        m.CreateDoubleSidedAttr(True)
        m.CreateExtentAttr([Gf.Vec3f(*map(float, V.min(0))), Gf.Vec3f(*map(float, V.max(0)))])
        UsdShade.MaterialBindingAPI.Apply(m.GetPrim()).Bind(mat)
    stage.GetRootLayer().Save()
    del stage
    UsdUtils.CreateNewARKitUsdzPackage(usdc, os.path.join(outdir, 'model.usdz'))
    os.remove(usdc)
    size_mm = [round(float(x) * 1000, 1) for x in (hi - lo)]
    return dict(size_mm=size_mm, triangles=int(sum(len(m[3]) for m in meshes)),
                parts=len({m[5] for m in meshes}))


def add_part_names(glb, node_part, names):
    """Write {"part": <CAD name>} into the extras of each node of the GLB (three.js puts it in userData)."""
    b = open(glb, 'rb').read()
    jl = struct.unpack('<I', b[12:16])[0]
    j = json.loads(b[20:20 + jl])
    rest = b[20 + jl:]
    for n in j.get('nodes', []):
        pi = node_part.get(n.get('name'))
        if pi is not None:
            n['extras'] = {'part': names[pi]}
    js = json.dumps(j, ensure_ascii=False, separators=(',', ':')).encode()
    js += b' ' * (-len(js) % 4)
    body = struct.pack('<I', len(js)) + b'JSON' + js + rest
    open(glb, 'wb').write(b[:8] + struct.pack('<I', 12 + len(body)) + body)


def glb_mesh_nodes(glb):
    b = open(glb, 'rb').read()
    j = json.loads(b[20:20 + struct.unpack('<I', b[12:16])[0]])
    return {n['name'] for n in j.get('nodes', []) if 'mesh' in n and n.get('name')}


def convert(src, outdir):
    os.makedirs(outdir, exist_ok=True)
    ext = src.lower().rsplit('.', 1)[-1]
    if ext in ('step', 'stp', 'iges', 'igs'):
        with tempfile.TemporaryDirectory() as td:
            tmp = os.path.join(td, 'occ.glb')
            occ_to_glb(src, tmp)
            meshes, names = collect(trimesh.load(tmp, process=False), assume_mm=False, part_nodes=glb_mesh_nodes(tmp))
        info = write_outputs(meshes, outdir, names=names)
    else:
        loaded = trimesh.load(src, file_type=ext, process=False)
        meshes, names = collect(loaded, assume_mm=True)
        info = write_outputs(meshes, outdir, zup_source=True, names=names)
    # size in X(width) x Y(height) x Z(depth)
    json.dump(info, open(os.path.join(outdir, 'meta.json'), 'w'))
    return info


if __name__ == '__main__':
    print(json.dumps(convert(sys.argv[1], sys.argv[2])))
