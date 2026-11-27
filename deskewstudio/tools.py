#!/usr/bin/env python3
"""
Calibration and reconstruction tools that operate on a scan's two halves.

A rotating-platform scan sees the world twice: once over encoder 0–180° and
once over 180–360°. If the lidar's optical centre sits exactly on the rotation
axis the two halves land on top of each other. If it does not, every point
picks up a (R(theta) - I)*c error and the halves separate into a visible ghost.
That ghost is the calibration signal, which is why the halves are worth keeping
apart rather than merging blind:

    align_clouds()       measure the ghost — ICP one half onto the other
    solve_mount_offset() turn that measurement into a ROTATION_CENTER correction
    icp_slice_merge()    when no single rigid offset fixes it, cut the scan into
                         N overlapping angular slices and chain-align them
    inspect_bag()        check the timestamps feeding all of the above

Ported from the standalone Hesai_Deskew scripts (half_merge, solve_mount_offset,
icp_merge, inspect_bag) so they run inside the viewer against loaded clouds
instead of only against files on disk.
"""

import time

import numpy as np

from .deskew import (
    read_bag, parse_pointcloud2,
    ROTATION_AXIS, ROTATION_CENTER,
    ANGLE_OFFSET_DEG, INVERT_ROTATION, ENCODER_TIME_OFFSET_MS,
)
from .jobs import JobCancelled
from .pipeline import deskew_scan


# ── ICP ────────────────────────────────────────────────────────────

def _mkpcd(arr):
    import open3d as o3d
    p = o3d.geometry.PointCloud()
    p.points = o3d.utility.Vector3dVector(np.asarray(arr, dtype=np.float64))
    return p


def run_icp(src, tgt, voxel_size, init=None):
    """Align src onto tgt, coarse point-to-point then fine point-to-plane.

    The two-stage schedule matters on scan halves: a single fine pass starts
    inside the ghost offset and happily converges onto the wrong surface, while
    the coarse pass at 5x voxel pulls the halves together first.
    """
    import open3d as o3d

    kd = o3d.geometry.KDTreeSearchParamHybrid(radius=voxel_size * 4, max_nn=30)
    ds = src.voxel_down_sample(voxel_size)
    dt = tgt.voxel_down_sample(voxel_size)
    ds.estimate_normals(kd)
    dt.estimate_normals(kd)

    coarse = o3d.pipelines.registration.registration_icp(
        ds, dt, voxel_size * 5,
        np.eye(4) if init is None else np.asarray(init, dtype=np.float64),
        o3d.pipelines.registration.TransformationEstimationPointToPoint(),
        o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=100),
    )
    fine = o3d.pipelines.registration.registration_icp(
        ds, dt, voxel_size * 2, coarse.transformation,
        o3d.pipelines.registration.TransformationEstimationPointToPlane(),
        o3d.pipelines.registration.ICPConvergenceCriteria(max_iteration=200),
    )
    return fine


def rotation_summary(R3):
    """Axis-angle description of a 3x3 rotation, in degrees."""
    angle = float(np.degrees(np.arccos(np.clip((np.trace(R3) - 1) / 2, -1, 1))))
    if angle < 0.05:
        return f'~identity ({angle:.3f} deg)', angle, [0.0, 0.0, 0.0]
    axis = np.array([R3[2, 1] - R3[1, 2],
                     R3[0, 2] - R3[2, 0],
                     R3[1, 0] - R3[0, 1]], dtype=np.float64)
    n = np.linalg.norm(axis)
    if n > 1e-9:
        axis = axis / n
    return (f'{angle:.3f} deg around '
            f'[{axis[0]:+.3f}, {axis[1]:+.3f}, {axis[2]:+.3f}]',
            angle, [float(v) for v in axis])


def align_clouds(pts_src, pts_tgt, icp_voxel=0.15):
    """ICP one half onto the other and describe the offset between them.

    Returns the transform plus the human-readable ghost measurement: how far
    apart the halves are, and whether ICP had enough shared geometry to trust.
    """
    if len(pts_src) < 1000 or len(pts_tgt) < 1000:
        raise ValueError('Both clouds need at least 1000 points to align')

    res = run_icp(_mkpcd(pts_src), _mkpcd(pts_tgt), icp_voxel)
    T = np.asarray(res.transformation, dtype=np.float64)
    tx, ty, tz = T[0, 3], T[1, 3], T[2, 3]
    t_mag = float(np.sqrt(tx * tx + ty * ty + tz * tz))
    summary, angle, axis = rotation_summary(T[:3, :3])

    return {
        'transform':    T.tolist(),
        'fitness':      float(res.fitness),
        'rmse':         float(res.inlier_rmse),
        'translation':  [float(tx), float(ty), float(tz)],
        't_mag':        t_mag,
        'rot_summary':  summary,
        'rot_angle':    angle,
        'rot_axis':     axis,
        'low_fitness':  bool(res.fitness < 0.3),
        'icp_voxel':    float(icp_voxel),
    }


# ── Mount offset solver ────────────────────────────────────────────

def solve_offset_from_transform(T, rotation_axis=ROTATION_AXIS,
                                current_center=None):
    """Closed-form ROTATION_CENTER correction from the half-to-half transform.

    A lidar centre offset c produces a deskew error of (R(theta) - I)*c. Averaged
    over a uniform 180 degree sweep that integrates to a pure translation, so the
    ICP translation between the halves inverts straight back to c. The pi/4 factor
    is that integral; it assumes constant platform speed, which is what the rig
    does. Only the two axes perpendicular to the rotation axis are observable —
    sliding the lidar along the axis itself changes nothing.
    """
    if current_center is None:
        current_center = ROTATION_CENTER
    current = np.asarray(current_center, dtype=np.float64).reshape(3)

    T = np.asarray(T, dtype=np.float64)
    tx, ty, tz = T[0, 3], T[1, 3], T[2, 3]
    k = np.pi / 4

    delta = np.zeros(3)
    if rotation_axis == 'y':
        delta[0] = -tz * k
        delta[2] = tx * k
    elif rotation_axis == 'z':
        delta[0] = ty * k
        delta[1] = -tx * k
    elif rotation_axis == 'x':
        delta[1] = -tz * k
        delta[2] = ty * k
    else:
        raise ValueError(f'Unknown rotation axis: {rotation_axis!r}')

    return current + delta, delta


def solve_mount_offset(pts_a, pts_b, icp_voxel=0.15,
                       rotation_axis=ROTATION_AXIS, current_center=None):
    """Full solve: ICP half-B onto half-A, then invert for ROTATION_CENTER.

    pts_a is the 0-180 half, pts_b the 180-360 half — B is the one that moves,
    matching the standalone solver so the sign of the correction agrees.
    """
    if current_center is None:
        current_center = ROTATION_CENTER

    align = align_clouds(pts_b, pts_a, icp_voxel=icp_voxel)
    new_center, delta = solve_offset_from_transform(
        align['transform'], rotation_axis, current_center)

    out = dict(align)
    out.update({
        'rotation_axis':  rotation_axis,
        'current_center': [float(v) for v in np.asarray(current_center).reshape(3)],
        'new_center':     [float(v) for v in new_center],
        'delta':          [float(v) for v in delta],
        # Half the ghost separation is how far the optical centre sits off-axis
        'offaxis_mm':     float(align['t_mag'] / 2 * 1000.0),
    })
    return out


# ── Bag inspection ─────────────────────────────────────────────────

def inspect_bag(bag_path, n_clouds=3, skip=2):
    """Report encoder coverage and per-point timestamp health for a bag.

    Deskew quality is decided before any geometry maths: if the per-point time
    field is missing, in the wrong units, or on a different clock than the
    encoder, every downstream tool produces confident nonsense. This is the
    check to run first when a scan looks smeared.

    `skip` drops the pre-encoder edge clouds before sampling, matching what the
    pipeline does. The first cloud of a bag routinely straddles the moment the
    encoder started publishing, so judging clock alignment by it reports a clock
    mismatch on a perfectly good scan.
    """
    angle_times, angle_values, raw_clouds = read_bag(bag_path)

    if len(angle_times) == 0:
        raise ValueError('No encoder samples found in bag')

    span_deg = float(np.degrees(angle_values.max() - angle_values.min()))
    info = {
        'encoder_samples':  int(len(angle_times)),
        'angle_min_deg':    float(np.degrees(angle_values.min())),
        'angle_max_deg':    float(np.degrees(angle_values.max())),
        'angle_span_deg':   span_deg,
        'duration_s':       float((angle_times[-1] - angle_times[0]) / 1e9),
        'n_clouds':         int(len(raw_clouds)),
        'full_rotation':    bool(span_deg >= 355.0),
        'clouds':           [],
        'warnings':         [],
    }

    if not info['full_rotation']:
        info['warnings'].append(
            f'Encoder only covers {span_deg:.0f} deg - a half-split needs a '
            'full 360 deg rotation, so one half will be short or empty.')

    sampled = raw_clouds[skip:skip + n_clouds]
    if not sampled:
        sampled = raw_clouds[:n_clouds]
        skip = 0
    info['skipped'] = int(skip)

    spans, ranges = [], []
    for offset, (cloud_time_ns, cloud_msg) in enumerate(sampled):
        i = skip + offset
        pts = parse_pointcloud2(cloud_msg)
        names = list(pts.dtype.names or ())
        entry = {
            'index':     i,
            'timestamp': int(cloud_time_ns),
            'fields':    names,
            'n_points':  int(len(pts)),
            'stats':     {},
        }

        for field in names:
            vals = pts[field].astype(np.float64)
            finite = vals[np.isfinite(vals)]
            entry['stats'][field] = (
                None if len(finite) == 0 else
                {'min': float(finite.min()),
                 'max': float(finite.max()),
                 'mean': float(finite.mean())}
            )

        # Per-point timing: which convention, and is it on the encoder's clock?
        if 'timestamp' in names:
            pt_ns = pts['timestamp'].astype(np.float64) * 1e9
            entry['time_field'] = "'timestamp' (absolute seconds) [HESAI/Pandar style]"
        elif 'time' in names:
            pt_ns = cloud_time_ns + pts['time'].astype(np.float64) * 1e9
            entry['time_field'] = "'time' (relative seconds + header) [Velodyne style]"
        else:
            pt_ns = None
            entry['time_field'] = 'NONE — whole-cloud fallback, deskew will be coarse'

        if pt_ns is not None and len(pt_ns):
            span_ms = float((pt_ns.max() - pt_ns.min()) / 1e6)
            in_range = float(((pt_ns >= angle_times[0]) &
                              (pt_ns <= angle_times[-1])).mean())
            entry['span_ms']      = span_ms
            entry['span_ok']      = bool(80 < span_ms < 120)
            entry['in_range_pct'] = in_range * 100.0
            entry['in_range_ok']  = bool(in_range > 0.95)
            spans.append(span_ms)
            ranges.append(in_range)
        elif offset == 0:
            info['warnings'].append(
                'No per-point time field - every point in a cloud gets the same '
                'platform angle, which limits how well deskew can work.')

        info['clouds'].append(entry)

    # Judge on the median of the sampled clouds, not on any single one — a lone
    # ragged cloud at a bag boundary is normal and is not a calibration fault.
    if spans:
        med_span = float(np.median(spans))
        if not 80 < med_span < 120:
            info['warnings'].append(
                f'Per-point time span is {med_span:.1f} ms, expected ~100 ms '
                'for a 10 Hz lidar - check the units on the time field.')
    if ranges:
        med_range = float(np.median(ranges))
        if med_range <= 0.95:
            info['warnings'].append(
                f'Only {med_range*100:.1f}% of point timestamps fall inside the '
                'encoder window - the lidar and encoder are probably on '
                'different clocks.')

    return info


# ── Slice-based ICP reconstruction ─────────────────────────────────

def _angle_in_window(phase, center, half_width):
    """True when phase is within half_width of center, wrapping at 2pi."""
    diff = (phase - center + np.pi) % (2 * np.pi) - np.pi
    return abs(diff) < half_width


def icp_slice_merge(bag_path,
                    axis=ROTATION_AXIS,
                    invert=INVERT_ROTATION,
                    angle_offset_deg=ANGLE_OFFSET_DEG,
                    encoder_time_offset_ms=ENCODER_TIME_OFFSET_MS,
                    slices=12,
                    overlap=2.0,
                    voxel_size=0.05,
                    min_fitness=0.3,
                    independent_halves=True,
                    map_voxel=0.0,
                    trim_end=0.0,
                    skip_clouds=2,
                    output=None,
                    progress=None,
                    cancel=None):
    """Reconstruct a scan by ICP-chaining N overlapping angular slices.

    The alternative to calibrating the mount: instead of solving for one rigid
    offset, cut the sweep into slices and let ICP place each one. Each slice is
    aligned using a window `overlap` times wider than the core it contributes,
    because ICP needs shared geometry and adjacent 30 deg wedges of a scan barely
    touch.

    independent_halves chains each 180 deg half separately and then aligns the
    two halves as wholes. On a two-half rig that beats one long chain around the
    circle, which accumulates drift all the way round and closes badly at the
    seam.
    """
    import open3d as o3d
    from pathlib import Path
    from . import pcd_output_path

    def report(**kw):
        if progress is not None:
            progress(**kw)
        if 'message' in kw and kw['message']:
            print(kw['message'])

    def check_cancel():
        if cancel is not None and cancel():
            raise JobCancelled('Cancelled by user')

    if slices < 2:
        raise ValueError('Need at least 2 slices')

    if output is None:
        output = str(Path(bag_path).resolve().stem + '_icpmerge.pcd')
    if not str(output).lower().endswith('.pcd'):
        output = str(output) + '.pcd'
    output = str(pcd_output_path(output))

    report(stage='read', message='=' * 60)
    report(message='  ICP Slice Merge')
    report(message=f'  slices={slices}  overlap={overlap}x  voxel={voxel_size}m  '
                   f'independent_halves={independent_halves}')
    report(message='=' * 60)

    frames, _, _ = deskew_scan(
        bag_path, axis=axis, invert=invert,
        angle_offset_deg=angle_offset_deg,
        encoder_time_offset_ms=encoder_time_offset_ms,
        trim_end=trim_end, skip_clouds=skip_clouds,
        report=report, check_cancel=check_cancel, progress=progress,
        step_label='[2/4]')

    # ── Build overlapping slices ──────────────────────────────────
    step_rad   = 2 * np.pi / slices
    window_rad = step_rad * overlap
    half_window = window_rad / 2
    half_step   = step_rad / 2
    centers = [s * step_rad for s in range(slices)]

    report(stage='slice', current=0, total=slices,
           message=f'\n[3/4] Building {slices} overlapping slices...')

    wide_pcds, core_pcds = [], []
    for s in range(slices):
        check_cancel()
        wide = [p for ph, p in frames if _angle_in_window(ph, centers[s], half_window)]
        core = [p for ph, p in frames if _angle_in_window(ph, centers[s], half_step)]
        wide_pcds.append(_mkpcd(np.vstack(wide)) if wide else None)
        core_pcds.append(_mkpcd(np.vstack(core)) if core else None)
        report(stage='slice', current=s + 1, total=slices,
               message=f'  Slice {s:2d} (core '
                       f'{np.degrees(centers[s]-half_step):5.1f}-'
                       f'{np.degrees(centers[s]+half_step):5.1f} deg): '
                       f'{sum(len(c) for c in core):,} core, '
                       f'{sum(len(w) for w in wide):,} wide')

    valid = [s for s in range(slices) if wide_pcds[s] is not None]
    if len(valid) < 2:
        raise ValueError('Need at least 2 non-empty slices — the bag may not '
                         'cover a full rotation')

    # ── Chain-align ───────────────────────────────────────────────
    report(stage='align', current=0, total=len(valid),
           message='\n[4/4] Aligning slices...')
    t0 = time.time()
    done = [0]
    rejected = []

    def chain(group, label):
        """ICP each slice onto its neighbour, walking out from the biggest one."""
        ref = max(group, key=lambda s: len(wide_pcds[s].points))
        pos = group.index(ref)
        transforms = {ref: np.eye(4)}
        report(message=f'\n  {label}: reference slice={ref}')

        for direction, seq in (('fwd', group[pos + 1:]),
                               ('bwd', list(reversed(group[:pos])))):
            prev = ref
            for s in seq:
                check_cancel()
                r = run_icp(wide_pcds[s], wide_pcds[prev], voxel_size)
                if r.fitness < min_fitness:
                    # A bad link would drag every slice behind it out of place,
                    # so drop this slice and keep chaining from the last good one.
                    rejected.append({'slice': s, 'onto': prev,
                                     'fitness': float(r.fitness)})
                    report(message=f'    Slice {s:2d} -> {prev:2d}: '
                                   f'fitness={r.fitness:.3f}  REJECTED (<{min_fitness})')
                    continue
                transforms[s] = transforms[prev] @ np.asarray(r.transformation)
                report(message=f'    Slice {s:2d} -> {prev:2d}: '
                               f'fitness={r.fitness:.3f}  '
                               f'RMSE={r.inlier_rmse:.4f}m  [{direction}]')
                prev = s
                done[0] += 1
                report(stage='align', current=done[0], total=len(valid))
        return transforms

    if independent_halves:
        group_a = [s for s in valid if np.degrees(centers[s]) % 360 < 180]
        group_b = [s for s in valid if np.degrees(centers[s]) % 360 >= 180]
        if not group_a or not group_b:
            raise ValueError('Slices did not split into two halves — the bag '
                             'may not cover a full rotation')

        t_a = chain(group_a, 'Half A (0-180 deg)')
        t_b = chain(group_b, 'Half B (180-360 deg)')

        # Close the two halves against each other using all their shared geometry
        def stack(group, tf):
            acc = []
            for s in group:
                if s in tf and core_pcds[s] is not None:
                    q = _mkpcd(np.asarray(core_pcds[s].points))
                    q.transform(tf[s])
                    acc.append(np.asarray(q.points))
            return np.vstack(acc) if acc else None

        whole_a = stack(group_a, t_a)
        whole_b = stack(group_b, t_b)
        if whole_a is None or whole_b is None:
            raise ValueError('One half produced no aligned slices')

        check_cancel()
        r = run_icp(_mkpcd(whole_b), _mkpcd(whole_a), voxel_size)
        report(message=f'\n  Half B -> Half A: fitness={r.fitness:.3f}  '
                       f'RMSE={r.inlier_rmse:.4f}m')
        half_link = {'fitness': float(r.fitness), 'rmse': float(r.inlier_rmse),
                     'transform': np.asarray(r.transformation).tolist()}
        transforms = dict(t_a)
        for s, m in t_b.items():
            transforms[s] = np.asarray(r.transformation) @ m
    else:
        transforms = chain(valid, 'All slices')
        half_link = None

    # ── Merge the aligned cores ───────────────────────────────────
    merged = o3d.geometry.PointCloud()
    used = 0
    for s in range(slices):
        if s not in transforms or core_pcds[s] is None:
            continue
        q = _mkpcd(np.asarray(core_pcds[s].points))
        q.transform(transforms[s])
        merged += q
        used += 1

    n_total = len(merged.points)
    if n_total == 0:
        raise ValueError('No slices survived alignment')
    report(message=f'\n  Merged {used}/{slices} slices — {n_total:,} points '
                   f'in {time.time()-t0:.1f}s')

    if map_voxel > 0:
        merged = merged.voxel_down_sample(map_voxel)
        report(message=f'  After downsample ({map_voxel:.3f}m): '
                       f'{len(merged.points):,} pts')

    o3d.io.write_point_cloud(output, merged)
    out_path = str(Path(output).resolve())
    report(stage='done', current=1, total=1, message=f'\n  Saved to {out_path}')

    return {
        'points':        np.asarray(merged.points, dtype=np.float32),
        'path':          out_path,
        'n_total':       int(n_total),
        'n_downsampled': int(len(merged.points)),
        'slices_used':   used,
        'slices':        slices,
        'rejected':      rejected,
        'half_link':     half_link,
    }
