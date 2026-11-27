#!/usr/bin/env python3
"""
DeskewStudio local web server.

Serves the WebGL viewer in web/ and exposes the point-cloud operations it needs:
loading files, the interactive bag probe (single-frame deskew preview), and the
full half-merge pipeline as a cancellable background job.

Bind is 127.0.0.1 only — this is a local tool, and several endpoints read
arbitrary server-side paths by design.
"""

import io
import json as _json
import os
import sys
import tempfile
import threading
import traceback as _tb
import webbrowser
from pathlib import Path

import numpy as np
from flask import Flask, send_from_directory, request, jsonify, Response

from . import enable_utf8_console, pcd_output_path
from .deskew import (
    read_bag, parse_pointcloud2,
    ROTATION_AXIS, ANGLE_OFFSET_DEG, ROTATION_CENTER,
    INVERT_ROTATION, ENCODER_TIME_OFFSET_MS,
    MOUNT_RPY_DEG, MOUNT_AXES,
    MIN_RANGE_M, MAX_RANGE_M,
    parse_axis_mapping, apply_fwd_map, build_mount_rotation, apply_inv_map,
)
from .pipeline import half_merge, default_output_for
from .tools import align_clouds, solve_mount_offset, inspect_bag, icp_slice_merge
from .jobs import runner

try:
    import open3d as o3d
    HAS_O3D = True
except ImportError:
    HAS_O3D = False

try:
    import laspy
    HAS_LASPY = True
except ImportError:
    HAS_LASPY = False

WEB_DIR = str(Path(__file__).resolve().parent.parent / 'web')

app = Flask(__name__, static_folder=None)

_store: dict        = {}   # id -> {name, pts:np.ndarray, path}
_nextid             = [0]
_startup_args: list = []
_mesh_store: dict   = {}   # mid -> {mesh: o3d.TriangleMesh, cloud_id: int}
_mesh_counter       = [0]
_store_lock         = threading.Lock()

# ── Bag probe state ────────────────────────────────────────────────
_bag = {
    'frames':           None,
    'angle_times':      None,
    'angles_unwrapped': None,
    'path':             '',
}
BAG_DURATION_S = 60.0   # default seconds of bag to load; None = all


# ── File loading ───────────────────────────────────────────────────

# Server-side ceiling. Past this a cloud is thinned evenly on load so RAM stays
# bounded (60 M float32 xyz ~ 720 MB). The viewer pulls far fewer than this —
# see DISPLAY_MAX_PTS in app.js — but Save / Merge work on what is kept here.
SERVER_MAX_PTS = 60_000_000

_PLY_TYPES = {
    'char': 'i1', 'int8': 'i1', 'uchar': 'u1', 'uint8': 'u1',
    'short': 'i2', 'int16': 'i2', 'ushort': 'u2', 'uint16': 'u2',
    'int': 'i4', 'int32': 'i4', 'uint': 'u4', 'uint32': 'u4',
    'float': 'f4', 'float32': 'f4', 'double': 'f8', 'float64': 'f8',
}

def _ply_xyz_fast(path=None, data=None):
    """xyz of a binary PLY straight into float32, without open3d.

    open3d widens to float64 and then we copy back down, which for a 40 M point
    file is ~1.5 GB of transient memory and most of the load time. Here the
    vertex block is read once (memory-mapped from disk, or viewed in the upload
    buffer). Returns None for anything outside the simple case — ascii, list
    properties, vertex not the first element — and the caller uses open3d.
    """
    try:
        if path is not None:
            with open(path, 'rb') as f:
                head = f.read(65536)
        else:
            head = bytes(data[:65536])
        end = head.find(b'end_header')
        nl  = head.find(b'\n', end) if end >= 0 else -1
        if nl < 0:
            return None
        fmt, elems = None, []
        for ln in head[:end].decode('ascii', 'replace').splitlines():
            t = ln.split()
            if not t:
                continue
            if t[0] == 'format':
                fmt = t[1]
            elif t[0] == 'element':
                elems.append((t[1], int(t[2]), []))
            elif t[0] == 'property':
                if not elems or t[1] == 'list' or t[1] not in _PLY_TYPES:
                    return None
                elems[-1][2].append((t[2], _PLY_TYPES[t[1]]))
        if fmt not in ('binary_little_endian', 'binary_big_endian'):
            return None
        if not elems or elems[0][0] != 'vertex':
            return None
        _, n, props = elems[0]
        if not {'x', 'y', 'z'} <= {p for p, _ in props}:
            return None
        bo    = '<' if fmt == 'binary_little_endian' else '>'
        dtype = np.dtype([(p, bo + d) for p, d in props])
        if path is not None:
            rec = np.memmap(path, dtype=dtype, mode='r', offset=nl + 1, shape=(n,))
        else:
            rec = np.frombuffer(data, dtype=dtype, count=n, offset=nl + 1)
        pts = np.empty((n, 3), dtype=np.float32)
        pts[:, 0] = rec['x']; pts[:, 1] = rec['y']; pts[:, 2] = rec['z']
        del rec    # release the file mapping (Windows keeps the file locked otherwise)
        return pts
    except Exception as e:
        print(f"  fast PLY read failed ({e}); falling back to open3d")
        return None

def _finish_points(pts: np.ndarray, label: str) -> np.ndarray:
    """Drop non-finite rows, then thin evenly if past SERVER_MAX_PTS."""
    ok = np.isfinite(pts).all(axis=1)
    if not ok.all():
        pts = pts[ok]
    if len(pts) > SERVER_MAX_PTS:
        n0  = len(pts)
        idx = (np.arange(SERVER_MAX_PTS, dtype=np.float64) * (n0 / SERVER_MAX_PTS)).astype(np.int64)
        pts = pts[idx]
        print(f"  {label}: {n0:,} pts -> thinned to {len(pts):,} (SERVER_MAX_PTS)")
    return pts

def _read_pcd_ply(path: Path) -> np.ndarray:
    if path.suffix.lower() == '.ply':
        pts = _ply_xyz_fast(path=str(path))
        if pts is not None:
            return pts
    if not HAS_O3D:
        raise RuntimeError("open3d not installed — required for .pcd / .ply")
    pcd = o3d.io.read_point_cloud(str(path))
    return np.asarray(pcd.points, dtype=np.float32)

def _read_npz(data: bytes) -> np.ndarray:
    d = np.load(io.BytesIO(data), allow_pickle=True)
    parts = []
    for c in list(d["points"]):
        ok = np.isfinite(c).all(axis=1)
        c  = c[ok].astype(np.float32)
        dist = np.linalg.norm(c, axis=1)
        parts.append(c[(dist > 0.3) & (dist < 100.0)])
    return np.vstack(parts)

def _read_las(source) -> np.ndarray:
    """Read LAS/LAZ from a file path or BytesIO. Requires laspy + lazrs-python."""
    if not HAS_LASPY:
        raise RuntimeError(
            "laspy not installed — run: pip install laspy lazrs")
    las = laspy.read(source)
    pts = np.column_stack([
        np.asarray(las.x, dtype=np.float32),
        np.asarray(las.y, dtype=np.float32),
        np.asarray(las.z, dtype=np.float32),
    ])
    return pts


def _read_from_path(path: Path) -> np.ndarray:
    suffix = path.suffix.lower()
    if suffix in (".pcd", ".ply"):
        pts = _read_pcd_ply(path)
    elif suffix == ".npz":
        pts = _read_npz(path.read_bytes())
    elif suffix in (".las", ".laz"):
        pts = _read_las(str(path))
    else:
        raise ValueError(f"Unsupported format: {suffix}")
    return _finish_points(pts, path.name)

def _read_from_bytes(name: str, data: bytes) -> np.ndarray:
    suffix = Path(name).suffix.lower()
    fast   = _ply_xyz_fast(data=data) if suffix == ".ply" else None
    if fast is not None:
        pts = fast
    elif suffix == ".npz":
        pts = _read_npz(data)
    elif suffix in (".las", ".laz"):
        pts = _read_las(io.BytesIO(data))
    elif suffix in (".pcd", ".ply"):
        if not HAS_O3D:
            raise RuntimeError("open3d not installed")
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as f:
            f.write(data)
            tmp = f.name
        try:
            pts = _read_pcd_ply(Path(tmp))
        finally:
            try: os.unlink(tmp)
            except OSError: pass
    else:
        raise ValueError(f"Unsupported format: {suffix}")
    return _finish_points(pts, name)

def _register(name: str, pts: np.ndarray, path: str = "") -> dict:
    """Put a cloud in the store and return the metadata the front-end needs.

    Also called from the pipeline worker thread, hence the lock on the id counter.
    """
    with _store_lock:
        cid = _nextid[0]; _nextid[0] += 1
        _store[cid] = {"name": name, "pts": pts, "path": path}
    return {"id": cid, "name": name, "count": int(len(pts))}


# ── Static files ───────────────────────────────────────────────────

@app.route("/")
def root():
    return send_from_directory(WEB_DIR, "index.html")

@app.route("/<path:fname>")
def static_files(fname):
    return send_from_directory(WEB_DIR, fname)


# ── API ────────────────────────────────────────────────────────────

@app.route("/api/startup")
def startup():
    return jsonify({"paths": _startup_args})

@app.route("/api/load", methods=["POST"])
def load_paths():
    """Load files by server-side path (startup args)."""
    paths = request.json.get("paths", [])
    results = []
    for p in paths:
        path = Path(p)
        if not path.exists():
            return jsonify({"error": f"Not found: {p}"}), 404
        try:
            pts = _read_from_path(path)
        except Exception as e:
            return jsonify({"error": str(e)}), 500
        results.append(_register(path.stem, pts, str(path)))
    return jsonify({"clouds": results})

@app.route("/api/upload", methods=["POST"])
def upload():
    """Upload raw file bytes from browser drag-and-drop."""
    name = request.args.get("name", "cloud")
    data = request.get_data()
    try:
        pts = _read_from_bytes(name, data)
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    return jsonify(_register(Path(name).stem, pts))

@app.route("/api/data/<int:cid>")
def get_data(cid):
    if cid not in _store:
        return "Not found", 404
    pts = _store[cid]["pts"]
    vox = request.args.get("vox", type=float)
    if vox and vox > 0 and HAS_O3D:
        pcd = o3d.geometry.PointCloud()
        pcd.points = o3d.utility.Vector3dVector(pts.astype(np.float64))
        pcd = pcd.voxel_down_sample(vox)
        pts = np.asarray(pcd.points, dtype=np.float32)
    max_pts = request.args.get("max_pts", type=int)
    if max_pts and 0 < max_pts < len(pts):
        # Pick exactly max_pts, spread evenly — not pts[::stride]. An integer
        # stride overshoots hard near the budget: 17.5 M points against a 5 M
        # budget steps to stride 4 and returns 4.4 M, and 5.1 M against 5 M
        # steps to 2 and throws away half the cloud to save 2%.
        idx = (np.arange(max_pts, dtype=np.float64)
               * (len(pts) / max_pts)).astype(np.int64)
        pts = pts[idx]
    raw = pts.astype(np.float32).tobytes()
    return Response(raw, mimetype="application/octet-stream",
                    headers={"X-Point-Count": str(len(pts)),
                             "X-Full-Count":  str(len(_store[cid]["pts"]))})

@app.route("/api/remove", methods=["POST"])
def remove():
    cid = request.json.get("cloud_id")
    _store.pop(cid, None)
    return jsonify({"ok": True})

@app.route("/api/filter", methods=["POST"])
def do_filter():
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500
    cid = request.json["cloud_id"]
    if cid not in _store:
        return jsonify({"error": "not found"}), 404
    pts = _store[cid]["pts"].astype(np.float64)
    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(pts)
    clean, _ = pcd.remove_statistical_outlier(nb_neighbors=20, std_ratio=2.0)
    _store[cid]["pts"] = np.asarray(clean.points, dtype=np.float32)
    return jsonify({"count": int(len(_store[cid]["pts"]))})

@app.route("/api/icp", methods=["POST"])
def do_icp():
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500
    src_id = request.json["src_id"]
    tgt_id = request.json["tgt_id"]
    init_T = np.array(request.json.get("init_transform", np.eye(4).tolist()))
    if src_id not in _store or tgt_id not in _store:
        return jsonify({"error": "not found"}), 404

    def mkpcd(a):
        p = o3d.geometry.PointCloud()
        p.points = o3d.utility.Vector3dVector(a)
        return p

    vox = 0.10
    src = mkpcd(_store[src_id]["pts"].astype(np.float64))
    tgt = mkpcd(_store[tgt_id]["pts"].astype(np.float64))
    ds = src.voxel_down_sample(vox);  dt = tgt.voxel_down_sample(vox)
    hp = o3d.geometry.KDTreeSearchParamHybrid(radius=vox*4, max_nn=30)
    ds.estimate_normals(hp);  dt.estimate_normals(hp)

    rc = o3d.pipelines.registration.registration_icp(
        ds, dt, vox*5, init_T,
        o3d.pipelines.registration.TransformationEstimationPointToPoint(),
        o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=100))
    rf = o3d.pipelines.registration.registration_icp(
        ds, dt, vox*2, rc.transformation,
        o3d.pipelines.registration.TransformationEstimationPointToPlane(),
        o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=200))

    T   = rf.transformation
    pts = _store[src_id]["pts"].astype(np.float64)
    _store[src_id]["pts"] = ((T[:3,:3] @ pts.T).T + T[:3,3]).astype(np.float32)
    return jsonify({"transform": T.tolist(), "fitness": rf.fitness, "rmse": rf.inlier_rmse})

@app.route("/api/save", methods=["POST"])
def save():
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500
    cid  = request.json["cloud_id"]
    name = request.json.get("filename", _store.get(cid, {}).get("name", "output"))
    if not name.lower().endswith(".pcd"):
        name += ".pcd"
    out = str(pcd_output_path(name))
    pts = _store[cid]["pts"].astype(np.float64)
    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(pts)
    o3d.io.write_point_cloud(out, pcd)
    return jsonify({"ok": True, "path": out})

@app.route("/api/transform", methods=["POST"])
def transform():
    """Bake rigid transforms into stored clouds.

    Body: {"transforms": [{"cloud_id": int, "matrix": 4x4 row-major}, ...]}

    Used by the origin-plane tool, which sends one matrix per cloud so every
    cloud lands in the same new frame. Applied to the stored points, so the
    change survives Save / Merge / Mesh rather than being a view-only rotation.
    """
    items   = (request.json or {}).get("transforms", [])
    updated = []
    for it in items:
        cid = it.get("cloud_id")
        if cid not in _store:
            continue
        M = np.asarray(it.get("matrix"), dtype=np.float64)
        if M.shape != (4, 4) or not np.isfinite(M).all():
            return jsonify({"error": f"bad matrix for cloud {cid}"}), 400
        pts = _store[cid]["pts"].astype(np.float64)
        pts = (M[:3, :3] @ pts.T).T + M[:3, 3]
        _store[cid]["pts"] = pts.astype(np.float32)
        updated.append({"cloud_id": cid, "count": int(len(pts))})
    return jsonify({"ok": True, "clouds": updated})


@app.route("/api/mesh", methods=["POST"])
def build_mesh():
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500
    data  = request.json
    cid   = data["cloud_id"]
    depth = int(data.get("depth", 9))
    vox   = float(data.get("vox", 0.04))
    if cid not in _store:
        return jsonify({"error": "cloud not found"}), 404

    pts = _store[cid]["pts"].astype(np.float64)
    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(pts)

    # 1. Uniform density + denoise
    if vox > 0:
        pcd = pcd.voxel_down_sample(vox)
    pcd, _ = pcd.remove_statistical_outlier(nb_neighbors=20, std_ratio=2.0)
    if len(pcd.points) < 100:
        return jsonify({"error": "too few points after preprocessing"}), 400

    # 2. Normal estimation, orient consistently
    radius = vox * 8
    pcd.estimate_normals(o3d.geometry.KDTreeSearchParamHybrid(radius=radius, max_nn=30))
    pcd.orient_normals_consistent_tangent_plane(k=15)

    # 3. Poisson surface reconstruction
    mesh, densities = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(
        pcd, depth=depth, linear_fit=False)

    # 4. Crop balloon fill: remove bottom-5% density vertices
    densities = np.asarray(densities)
    thresh = float(np.quantile(densities, 0.05))
    mesh.remove_vertices_by_mask(densities < thresh)

    # 5. Remove small disconnected fragments (keep ≥1% of largest component)
    mesh.remove_degenerate_triangles()
    mesh.remove_duplicated_triangles()
    mesh.remove_duplicated_vertices()
    tri_cl, cl_n, _ = mesh.cluster_connected_triangles()
    tri_cl = np.asarray(tri_cl); cl_n = np.asarray(cl_n)
    if len(cl_n):
        keep = cl_n[tri_cl] >= max(int(cl_n.max() * 0.01), 50)
        mesh.remove_triangles_by_mask(~keep)
        mesh.remove_unreferenced_vertices()

    # 6. Taubin smoothing (non-shrinking) to clean staircase artifacts
    mesh = mesh.filter_smooth_taubin(number_of_iterations=10)
    mesh.compute_vertex_normals()

    _mesh_counter[0] += 1
    mid = _mesh_counter[0]
    _mesh_store[mid] = {"mesh": mesh, "cloud_id": cid}

    verts = np.asarray(mesh.vertices,  dtype=np.float32)
    tris  = np.asarray(mesh.triangles, dtype=np.uint32)
    # Binary payload: [n_v u32][n_t u32][verts f32 × n_v×3][tris u32 × n_t×3]
    buf = (np.array([len(verts)], np.uint32).tobytes() +
           np.array([len(tris)],  np.uint32).tobytes() +
           verts.tobytes() + tris.tobytes())
    return Response(buf, mimetype="application/octet-stream",
                    headers={"X-Mesh-Id":    str(mid),
                             "X-Vert-Count": str(len(verts)),
                             "X-Tri-Count":  str(len(tris))})

@app.route("/api/mesh/<int:mid>/export")
def export_mesh(mid):
    if mid not in _mesh_store:
        return "Not found", 404
    mesh  = _mesh_store[mid]["mesh"]
    verts = np.asarray(mesh.vertices)
    tris  = np.asarray(mesh.triangles)
    norms = np.asarray(mesh.vertex_normals) if mesh.has_vertex_normals() else None
    fmt   = request.args.get("fmt", "obj")
    if fmt == "ply":
        tmp = tempfile.NamedTemporaryFile(suffix=".ply", delete=False)
        tmp.close()
        o3d.io.write_triangle_mesh(tmp.name, mesh)
        with open(tmp.name, "rb") as f: data = f.read()
        os.unlink(tmp.name)
        return Response(data, mimetype="application/octet-stream",
                        headers={"Content-Disposition": 'attachment; filename="mesh.ply"'})
    # OBJ export (no tempfile needed)
    lines = ["# DeskewStudio mesh export\n"]
    for v in verts:
        lines.append(f"v {v[0]:.6f} {v[1]:.6f} {v[2]:.6f}\n")
    if norms is not None:
        for n in norms:
            lines.append(f"vn {n[0]:.6f} {n[1]:.6f} {n[2]:.6f}\n")
    for t in tris:
        i, j, k = int(t[0])+1, int(t[1])+1, int(t[2])+1
        if norms is not None:
            lines.append(f"f {i}//{i} {j}//{j} {k}//{k}\n")
        else:
            lines.append(f"f {i} {j} {k}\n")
    return Response("".join(lines), mimetype="text/plain",
                    headers={"Content-Disposition": 'attachment; filename="mesh.obj"'})

@app.route("/api/mesh/<int:mid>/remove", methods=["POST"])
def remove_mesh_entry(mid):
    _mesh_store.pop(mid, None)
    return jsonify({"ok": True})

@app.route("/api/merge", methods=["POST"])
def merge():
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500
    d    = request.json or {}
    ids  = d["cloud_ids"]
    name = d.get("filename", "merged")
    if not name.lower().endswith(".pcd"):
        name += ".pcd"

    # voxel 0 keeps every point — merging two halves to judge a calibration is
    # exactly when you do not want the ghost quietly averaged away.
    voxel = float(d.get("voxel", 0.02))
    save  = bool(d.get("save", True))

    parts = [_store[i]["pts"].astype(np.float64) for i in ids if i in _store]
    if not parts:
        return jsonify({"error": "no clouds"}), 400
    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(np.vstack(parts))
    if voxel > 0:
        pcd = pcd.voxel_down_sample(voxel)

    out = ""
    if save:
        out = str(pcd_output_path(name))
        o3d.io.write_point_cloud(out, pcd)
    merged = np.asarray(pcd.points, dtype=np.float32)
    meta = _register(Path(name).stem, merged, out)
    return jsonify({"cloud": meta, "path": out})


# ── Bag probe helpers ──────────────────────────────────────────────

def _load_bag_frames(bag_path, duration_s=BAG_DURATION_S):
    """Load bag frames with the mount transform pre-applied.

    The probe rotates the same points repeatedly as you drag the calibration
    sliders, so the mount transform and range gate are done once up front and
    only the encoder rotation is redone per redraw.
    """
    angle_times, angle_values, raw_clouds = read_bag(bag_path)

    if duration_s is not None:
        cutoff       = angle_times[0] + duration_s * 1e9
        mask         = angle_times <= cutoff
        angle_times  = angle_times[mask]
        angle_values = angle_values[mask]
        raw_clouds   = [(t, m) for t, m in raw_clouds if t <= cutoff]

    angles_unwrapped = np.unwrap(angle_values)
    src, signs       = parse_axis_mapping(MOUNT_AXES)
    R                = build_mount_rotation(MOUNT_RPY_DEG)
    R_inv            = R.T

    frames = []
    for cloud_time_ns, cloud_msg in raw_clouds:
        pts = parse_pointcloud2(cloud_msg)
        if len(pts) == 0:
            continue

        x = pts['x'].astype(np.float64)
        y = pts['y'].astype(np.float64)
        z = pts['z'].astype(np.float64)

        if 'timestamp' in pts.dtype.names:
            pt_ns_base  = pts['timestamp'].astype(np.float64) * 1e9
            timing_mode = 'timestamp (abs seconds)'
        elif 'time' in pts.dtype.names:
            pt_ns_base  = cloud_time_ns + pts['time'].astype(np.float64) * 1e9
            timing_mode = 'time (rel seconds)'
        else:
            pt_ns_base  = np.full(len(pts), float(cloud_time_ns))
            timing_mode = 'FALLBACK (no per-point field)'

        mx, my, mz = apply_fwd_map(np.column_stack([x, y, z]), src, signs)
        px = R[0,0]*mx + R[0,1]*my + R[0,2]*mz - ROTATION_CENTER[0]
        py = R[1,0]*mx + R[1,1]*my + R[1,2]*mz - ROTATION_CENTER[1]
        pz = R[2,0]*mx + R[2,1]*my + R[2,2]*mz - ROTATION_CENTER[2]

        valid  = np.isfinite(px) & np.isfinite(py) & np.isfinite(pz)
        dist   = np.sqrt(px**2 + py**2 + pz**2)
        valid &= (dist > MIN_RANGE_M) & (dist < MAX_RANGE_M)

        frames.append({
            'cloud_time_ns': cloud_time_ns,
            'px': px[valid].astype(np.float32),
            'py': py[valid].astype(np.float32),
            'pz': pz[valid].astype(np.float32),
            'pt_ns_base':  pt_ns_base[valid].astype(np.float64),
            'timing_mode': timing_mode,
            'n_raw':  int(valid.sum()),
            'src': src, 'signs': signs, 'R_inv': R_inv,
        })

    print(f"  {len(frames)} frames loaded from {len(raw_clouds)} clouds")
    return frames, angle_times, angles_unwrapped


def _deskew_frame(f, pa, axis, invert, offset_deg):
    """Rotate pre-transformed points back to the platform frame."""
    offset_rad = np.deg2rad(offset_deg)
    rot = (pa - offset_rad) if invert else (-pa - offset_rad)
    ca, sa = np.cos(rot), np.sin(rot)

    px, py, pz = f['px'], f['py'], f['pz']
    if axis == 'x':
        rx = px;             ry = py*ca - pz*sa; rz = py*sa + pz*ca
    elif axis == 'y':
        rx = px*ca + pz*sa;  ry = py;            rz = -px*sa + pz*ca
    else:
        rx = px*ca - py*sa;  ry = px*sa + py*ca; rz = pz

    rx += ROTATION_CENTER[0]; ry += ROTATION_CENTER[1]; rz += ROTATION_CENTER[2]

    Ri = f['R_inv']
    mx = Ri[0,0]*rx + Ri[0,1]*ry + Ri[0,2]*rz
    my = Ri[1,0]*rx + Ri[1,1]*ry + Ri[1,2]*rz
    mz = Ri[2,0]*rx + Ri[2,1]*ry + Ri[2,2]*rz

    out  = apply_inv_map(mx, my, mz, f['src'], f['signs'])
    dist = np.linalg.norm(out, axis=1)
    mask = (dist > MIN_RANGE_M) & (dist < MAX_RANGE_M) & np.isfinite(out).all(axis=1)
    return out[mask].astype(np.float32)


# ── Bag probe API ──────────────────────────────────────────────────

@app.route("/api/browse/bag")
def browse_bag():
    """Spawn a tiny Python process to show a native file/folder dialog."""
    import subprocess
    # Run tkinter in a child process so it gets its own GUI thread.
    # Supports selecting either a .mcap file directly or a bag directory.
    script = (
        "import tkinter as tk\n"
        "from tkinter import filedialog\n"
        "root = tk.Tk()\n"
        "root.withdraw()\n"
        "root.attributes('-topmost', True)\n"
        "path = filedialog.askopenfilename(\n"
        "    title='Select .mcap file',\n"
        "    filetypes=[('MCAP files', '*.mcap'), ('All files', '*.*')]\n"
        ")\n"
        "if not path:\n"
        "    path = filedialog.askdirectory(title='Or select bag directory')\n"
        "print(path, end='')\n"
    )
    try:
        result = subprocess.run(
            [sys.executable, '-c', script],
            capture_output=True, text=True, timeout=120
        )
        path = result.stdout.strip()
        return jsonify({'path': path if path else None})
    except Exception as e:
        return jsonify({'path': None, 'error': str(e)})


@app.route("/api/browse/cloud")
def browse_cloud():
    """Native multi-file dialog for point clouds. Returns server-side paths, so
    the viewer loads them through /api/load instead of uploading the bytes —
    a 1 GB file never has to pass through the page."""
    import subprocess
    script = (
        "import tkinter as tk\n"
        "from tkinter import filedialog\n"
        "root = tk.Tk()\n"
        "root.withdraw()\n"
        "root.attributes('-topmost', True)\n"
        "paths = filedialog.askopenfilenames(\n"
        "    title='Open point clouds',\n"
        "    filetypes=[('Point clouds', '*.pcd *.ply *.npz *.las *.laz'), ('All files', '*.*')]\n"
        ")\n"
        "print('\\n'.join(paths), end='')\n"
    )
    try:
        result = subprocess.run(
            [sys.executable, '-c', script],
            capture_output=True, text=True, timeout=600
        )
        if result.returncode != 0:
            return jsonify({'paths': [], 'error': result.stderr.strip()[-300:] or 'dialog failed'})
        paths = [p for p in result.stdout.split('\n') if p.strip()]
        return jsonify({'paths': paths})
    except Exception as e:
        return jsonify({'paths': [], 'error': str(e)})


@app.route("/api/bag/open", methods=["POST"])
def bag_open():
    data     = request.json
    path     = data.get("path", "").strip()
    duration = data.get("duration_s", BAG_DURATION_S)
    if not path:
        return jsonify({"error": "No path provided"}), 400
    try:
        print(f"[bag] Loading {path}  (first {duration}s)")
        frames, atimes, auw = _load_bag_frames(path, duration)
        _bag["frames"]           = frames
        _bag["angle_times"]      = atimes
        _bag["angles_unwrapped"] = auw
        _bag["path"]             = path
        return jsonify({"n_frames": len(frames), "path": str(path)})
    except Exception as e:
        _tb.print_exc()
        return jsonify({"error": str(e)}), 500


@app.route("/api/bag/params")
def bag_params():
    return jsonify({
        "axis":            ROTATION_AXIS,
        "invert":          INVERT_ROTATION,
        "offset_deg":      ANGLE_OFFSET_DEG,
        "toff_ms":         ENCODER_TIME_OFFSET_MS,
        "rotation_center": ROTATION_CENTER.tolist(),
    })


@app.route("/api/bag/frame")
def bag_frame():
    if _bag["frames"] is None:
        return jsonify({"error": "No bag loaded"}), 404

    frames = _bag["frames"]
    atimes = _bag["angle_times"]
    auw    = _bag["angles_unwrapped"]

    n          = max(0, min(request.args.get("n", 0, type=int), len(frames)-1))
    axis       = request.args.get("axis",       ROTATION_AXIS)
    invert     = request.args.get("invert",     "true").lower() in ("true","1","yes")
    offset_deg = request.args.get("offset_deg", 0.0, type=float)
    toff_ms    = request.args.get("toff_ms",    0.0, type=float)
    raw_mode   = request.args.get("raw",        "false").lower() in ("true","1","yes")

    f         = frames[n]
    offset_ns = toff_ms * 1e6
    pt_ns     = np.clip(f["pt_ns_base"] + offset_ns, atimes[0], atimes[-1])
    pa        = np.interp(pt_ns, atimes, auw).astype(np.float32)

    if raw_mode:
        pts = np.column_stack([f["px"], f["py"], f["pz"]]).astype(np.float32)
    else:
        pts = _deskew_frame(f, pa, axis, invert, offset_deg)

    span_deg    = float(np.degrees(pa.max() - pa.min())) if len(pa) > 0 else 0.0
    cloud_angle = float(np.degrees(np.interp(
        np.clip(float(f["cloud_time_ns"]), atimes[0], atimes[-1]), atimes, auw)))
    in_range    = (pt_ns >= atimes[0]) & (pt_ns <= atimes[-1])

    stats = {
        "n":            n,
        "n_frames":     len(frames),
        "enc_deg":      round(cloud_angle, 2),
        "span_deg":     round(span_deg, 3),
        "timing_mode":  f["timing_mode"],
        "n_pts":        len(pts),
        "n_raw":        f["n_raw"],
        "in_range_pct": round(float(in_range.mean()) * 100, 1),
    }

    return Response(
        pts.astype(np.float32).tobytes(),
        mimetype="application/octet-stream",
        headers={
            "X-Point-Count": str(len(pts)),
            "X-Stats":       _json.dumps(stats),
        }
    )


# ── Pipeline API ───────────────────────────────────────────────────

def _run_halfmerge(job, bag_path, kwargs):
    """Worker body: run the merge, then register the result as a viewable cloud."""
    result = half_merge(bag_path,
                        progress=job.progress,
                        cancel=job.cancelled,
                        **kwargs)
    pts = result.pop('points')          # ndarray — not JSON-serialisable
    result['cloud'] = _register(Path(result['path']).stem, pts, result['path'])
    return result


@app.route("/api/pipeline/halfmerge", methods=["POST"])
def pipeline_halfmerge():
    """Kick off a half-merge in the background. Returns a job id to poll."""
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500

    d    = request.json or {}
    path = (d.get("path") or "").strip()
    if not path:
        return jsonify({"error": "No bag path provided"}), 400
    if not Path(path).exists():
        return jsonify({"error": f"Not found: {path}"}), 404

    kwargs = dict(
        axis                   = d.get("axis", ROTATION_AXIS),
        invert                 = bool(d.get("invert", INVERT_ROTATION)),
        angle_offset_deg       = float(d.get("offset_deg", ANGLE_OFFSET_DEG)),
        encoder_time_offset_ms = float(d.get("toff_ms", ENCODER_TIME_OFFSET_MS)),
        map_voxel              = float(d.get("map_voxel", 0.01)),
        trim_end               = float(d.get("trim_end", 0.0)),
        skip_clouds            = int(d.get("skip_clouds", 2)),
        save_halves            = bool(d.get("save_halves", False)),
        output                 = (d.get("output") or None),
    )

    try:
        job = runner.start('half-merge', lambda j: _run_halfmerge(j, path, kwargs))
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 409

    return jsonify({"job_id": job.id, "output": kwargs["output"]
                    or default_output_for(path)})


def _run_halfsplit(job, bag_path, kwargs):
    """Worker body: deskew and split, then register each half as its own cloud.

    No merge and no output file — the point is to look at the two halves against
    each other first. Merging is a separate button once they look right.
    """
    result = half_merge(bag_path,
                        progress=job.progress,
                        cancel=job.cancelled,
                        keep_halves=True,
                        write_merged=False,
                        **kwargs)
    stem = Path(bag_path).resolve().stem
    result.pop('points', None)
    result['cloud_a'] = _register(f'{stem}_halfA', result.pop('points_a'))
    result['cloud_b'] = _register(f'{stem}_halfB', result.pop('points_b'))
    return result


@app.route("/api/pipeline/halfsplit", methods=["POST"])
def pipeline_halfsplit():
    """Deskew a bag and load the two encoder halves as separate clouds."""
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500

    d    = request.json or {}
    path = (d.get("path") or "").strip()
    if not path:
        return jsonify({"error": "No bag path provided"}), 400
    if not Path(path).exists():
        return jsonify({"error": f"Not found: {path}"}), 404

    kwargs = dict(
        axis                   = d.get("axis", ROTATION_AXIS),
        invert                 = bool(d.get("invert", INVERT_ROTATION)),
        angle_offset_deg       = float(d.get("offset_deg", ANGLE_OFFSET_DEG)),
        encoder_time_offset_ms = float(d.get("toff_ms", ENCODER_TIME_OFFSET_MS)),
        trim_end               = float(d.get("trim_end", 0.0)),
        skip_clouds            = int(d.get("skip_clouds", 2)),
        save_halves            = bool(d.get("save_halves", False)),
        output                 = (d.get("output") or None),
    )

    try:
        job = runner.start('half-split', lambda j: _run_halfsplit(j, path, kwargs))
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 409
    return jsonify({"job_id": job.id})


def _run_icpmerge(job, bag_path, kwargs):
    result = icp_slice_merge(bag_path,
                             progress=job.progress,
                             cancel=job.cancelled,
                             **kwargs)
    pts = result.pop('points')
    result['cloud'] = _register(Path(result['path']).stem, pts, result['path'])
    return result


@app.route("/api/pipeline/icpmerge", methods=["POST"])
def pipeline_icpmerge():
    """Slice-based ICP reconstruction — the no-calibration path to a merge."""
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500

    d    = request.json or {}
    path = (d.get("path") or "").strip()
    if not path:
        return jsonify({"error": "No bag path provided"}), 400
    if not Path(path).exists():
        return jsonify({"error": f"Not found: {path}"}), 404

    kwargs = dict(
        axis                   = d.get("axis", ROTATION_AXIS),
        invert                 = bool(d.get("invert", INVERT_ROTATION)),
        angle_offset_deg       = float(d.get("offset_deg", ANGLE_OFFSET_DEG)),
        encoder_time_offset_ms = float(d.get("toff_ms", ENCODER_TIME_OFFSET_MS)),
        slices                 = int(d.get("slices", 12)),
        overlap                = float(d.get("overlap", 2.0)),
        voxel_size             = float(d.get("voxel", 0.05)),
        min_fitness            = float(d.get("min_fitness", 0.3)),
        independent_halves     = bool(d.get("independent_halves", True)),
        map_voxel              = float(d.get("map_voxel", 0.0)),
        trim_end               = float(d.get("trim_end", 0.0)),
        skip_clouds            = int(d.get("skip_clouds", 2)),
        output                 = (d.get("output") or None),
    )

    try:
        job = runner.start('icp-slice-merge',
                           lambda j: _run_icpmerge(j, path, kwargs))
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 409
    return jsonify({"job_id": job.id})


# ── Half-calibration tools ─────────────────────────────────────────

@app.route("/api/tools/align", methods=["POST"])
def tools_align():
    """Measure the ghost offset between two clouds with ICP.

    Reports only — nothing is moved. The viewer applies the returned matrix to
    the source cloud's group so the alignment can be eyeballed and undone,
    rather than being baked into the stored points like /api/icp does.
    """
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500
    d = request.json or {}
    src, tgt = d.get("src_id"), d.get("tgt_id")
    if src not in _store or tgt not in _store:
        return jsonify({"error": "cloud not found"}), 404
    try:
        res = align_clouds(_store[src]["pts"], _store[tgt]["pts"],
                           icp_voxel=float(d.get("icp_voxel", 0.15)))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify(res)


@app.route("/api/tools/solve-offset", methods=["POST"])
def tools_solve_offset():
    """Solve ROTATION_CENTER from the two halves (port of solve_mount_offset)."""
    if not HAS_O3D:
        return jsonify({"error": "open3d not available"}), 500
    d = request.json or {}
    a_id, b_id = d.get("a_id"), d.get("b_id")
    if a_id not in _store or b_id not in _store:
        return jsonify({"error": "cloud not found"}), 404
    try:
        res = solve_mount_offset(
            _store[a_id]["pts"], _store[b_id]["pts"],
            icp_voxel=float(d.get("icp_voxel", 0.15)),
            rotation_axis=d.get("axis", ROTATION_AXIS),
            current_center=d.get("center", ROTATION_CENTER))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify(res)


@app.route("/api/bag/inspect", methods=["POST"])
def bag_inspect():
    """Encoder coverage and per-point timestamp health (port of inspect_bag)."""
    d    = request.json or {}
    path = (d.get("path") or "").strip()
    if not path:
        return jsonify({"error": "No bag path provided"}), 400
    if not Path(path).exists():
        return jsonify({"error": f"Not found: {path}"}), 404
    try:
        return jsonify(inspect_bag(path,
                                  n_clouds=int(d.get("n_clouds", 3)),
                                  skip=int(d.get("skip", 2))))
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/pipeline/status/<job_id>")
def pipeline_status(job_id):
    job = runner.get(job_id)
    if job is None:
        return jsonify({"error": "Unknown job"}), 404
    return jsonify(job.snapshot())


@app.route("/api/pipeline/cancel/<job_id>", methods=["POST"])
def pipeline_cancel(job_id):
    return jsonify({"ok": runner.cancel(job_id)})


# ── Entry point ────────────────────────────────────────────────────

def serve(port=5173):
    """Run the Flask app on loopback. Blocks.

    Bind is 127.0.0.1 only in every mode — see the module docstring.
    """
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)


def _take_flag(argv, *names):
    """Remove the first of `names` present in argv. True if one was there."""
    for name in names:
        if name in argv:
            argv.remove(name)
            return True
    return False


def main(argv=None, port=5173, open_browser=True):
    """CLI entry point.

    Opens a native window by default; --web keeps the old browser behaviour.
    Whatever survives flag parsing is a cloud to pre-load, handed to the
    frontend through /api/startup.
    """
    global _startup_args
    enable_utf8_console()
    argv = list(argv if argv is not None else sys.argv[1:])

    web_mode = _take_flag(argv, '--web', '--browser')
    debug    = _take_flag(argv, '--debug')
    if '--port' in argv:
        i = argv.index('--port')
        try:
            port = int(argv[i + 1])
        except (IndexError, ValueError):
            print('  --port needs a number')
            return 2
        del argv[i:i + 2]

    _startup_args = argv

    if not web_mode:
        from .desktop import launch
        if launch(port=port, debug=debug):
            return 0
        # No webview backend — a browser tab beats no viewer at all.
        print('  Falling back to browser mode.')

    if open_browser:
        def _open():
            import time; time.sleep(1.0)
            webbrowser.open(f"http://localhost:{port}")
        threading.Thread(target=_open, daemon=True).start()

    print(f"\n  DeskewStudio  ->  http://localhost:{port}")
    print("  Ctrl+C to quit\n")
    serve(port)
    return 0


if __name__ == "__main__":
    main()
