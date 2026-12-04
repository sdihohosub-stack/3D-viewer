"""CAD/mesh file -> real-scale GLB + USDZ (+ meta.json).

usage: python3 convert.py <input> <outdir>
Supports .step/.stp/.iges/.igs (OpenCascade, keeps colors) and
.stl/.3mf/.obj/.glb (trimesh, assumed millimetres).
Output: model is in metres, centred on X/Z, resting on Y=0 (floor), Y up.
"""
import sys, os, json, tempfile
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


def collect(scene_or_mesh, assume_mm):
    """-> list of (key(rgba,met,rou), V, N, F) merged by material, in metres, Y up."""
    sc = scene_or_mesh
    if isinstance(sc, trimesh.Trimesh):
        sc = trimesh.Scene(sc)
    groups = {}
    for node in sc.graph.nodes_geometry:
        T, gname = sc.graph[node]
        g = sc.geometry[gname]
        if not isinstance(g, trimesh.Trimesh) or len(g.faces) == 0:
            continue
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
        key = (rgba, round(met, 3), round(rou, 3))
        v = trimesh.transformations.transform_points(g.vertices, T)
        n = g.vertex_normals @ T[:3, :3].T
        grp = groups.setdefault(key, [[], [], [], 0, []])
        grp[0].append(v); grp[1].append(n); grp[2].append(g.faces + grp[3])
        if has_open_edges(g.vertices, g.faces):  # a surface: mirrored in the USDZ (iPhone AR shows one side only)
            grp[4].append(np.arange(len(g.faces)) + sum(len(f) for f in grp[2][:-1]))
        grp[3] += len(v)
    meshes = []
    for key, (vs, ns, fs, _, opn) in sorted(groups.items(), key=lambda kv: -kv[1][3]):
        V = np.vstack(vs).astype(np.float64)
        N = np.vstack(ns).astype(np.float32)
        F = np.vstack(fs).astype(np.uint32)
        if assume_mm:
            V = V * 0.001
        N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-9)
        meshes.append([key, V, N, F, np.concatenate(opn) if opn else np.zeros(0, int)])
    return meshes


def has_open_edges(V, F):
    """True when the triangles (points welded at 0.01 mm) leave an edge with only one face."""
    _, inv = np.unique(np.round(np.asarray(V, float) * (1e2 if np.abs(V).max() > 10 else 1e5)), axis=0, return_inverse=True)
    W = inv.ravel()[np.asarray(F)]
    e = np.sort(np.concatenate([W[:, [0, 1]], W[:, [1, 2]], W[:, [2, 0]]]), axis=1)
    e = e[e[:, 0] != e[:, 1]]
    _, cnt = np.unique(e, axis=0, return_counts=True)
    return bool((cnt == 1).any())


def write_outputs(meshes, outdir, zup_source=False):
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

    out = trimesh.Scene()
    for i, (key, V, N, F, _) in enumerate(meshes):
        col, met, rou = key
        mat = trimesh.visual.material.PBRMaterial(name=f"mat_{i}", baseColorFactor=list(col),
                                                  metallicFactor=met, roughnessFactor=rou, doubleSided=True)
        tm = trimesh.Trimesh(vertices=V, faces=F, vertex_normals=N, process=False,
                             visual=trimesh.visual.TextureVisuals(material=mat))
        out.add_geometry(tm, node_name=f"part_{i}", geom_name=f"part_{i}")
    out.export(os.path.join(outdir, 'model.glb'))

    usdc = os.path.join(outdir, 'model.usdc')
    stage = Usd.Stage.CreateNew(usdc)
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.y)
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)
    root = UsdGeom.Xform.Define(stage, '/model')
    stage.SetDefaultPrim(root.GetPrim())
    UsdGeom.Xform.Define(stage, '/model/Geom')
    UsdGeom.Scope.Define(stage, '/model/Materials')
    for i, (key, V, N, F, opn) in enumerate(meshes):
        col, met, rou = key
        if len(opn):  # surfaces: add a mirrored copy with its own points and flipped normals
            used, back = np.unique(F[opn][:, ::-1], return_inverse=True)
            back = back.reshape(-1, 3) + len(V)
            V, N, F = np.vstack([V, V[used]]), np.vstack([N, -N[used]]), np.vstack([F, back])
        mp = f'/model/Materials/mat_{i}'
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
    if zup_source:
        pass
    return dict(size_mm=size_mm, triangles=int(sum(len(m[3]) for m in meshes)))


def convert(src, outdir):
    os.makedirs(outdir, exist_ok=True)
    ext = src.lower().rsplit('.', 1)[-1]
    if ext in ('step', 'stp', 'iges', 'igs'):
        with tempfile.TemporaryDirectory() as td:
            tmp = os.path.join(td, 'occ.glb')
            occ_to_glb(src, tmp)
            meshes = collect(trimesh.load(tmp, process=False), assume_mm=False)
        info = write_outputs(meshes, outdir)
    else:
        loaded = trimesh.load(src, file_type=ext, process=False)
        meshes = collect(loaded, assume_mm=True)
        info = write_outputs(meshes, outdir, zup_source=True)
    # size in X(width) x Y(height) x Z(depth)
    json.dump(info, open(os.path.join(outdir, 'meta.json'), 'w'))
    return info


if __name__ == '__main__':
    print(json.dumps(convert(sys.argv[1], sys.argv[2])))
