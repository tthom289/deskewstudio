#!/usr/bin/env python3
"""
Two-half deskew merge for Pandar40P.

Deskews every cloud in a bag and splits them into two 180-degree halves by
encoder angle, then merges both halves into a single point cloud. The split
exists because each half sees the scene from a mirrored platform orientation —
keeping them separate lets you inspect them independently (--save-halves) to
check mount calibration before trusting the merge.

Usable two ways, and both produce identical output:

    # as a library (the web server calls this on a background thread)
    from deskewstudio.pipeline import half_merge
    result = half_merge(bag, progress=cb, cancel=job.cancelled)

    # as a CLI
    python -m deskewstudio.pipeline <bag_path>
    python -m deskewstudio.pipeline <bag_path> -o output.pcd
    python -m deskewstudio.pipeline <bag_path> --map-voxel 0.02
    python -m deskewstudio.pipeline <bag_path> --save-halves
"""

import argparse
import sys
from pathlib import Path

import numpy as np

from . import enable_utf8_console
from .deskew import (
    read_bag, parse_pointcloud2, deskew_cloud, filter_points,
    ROTATION_AXIS, ANGLE_OFFSET_DEG, ROTATION_CENTER,
    INVERT_ROTATION, ENCODER_TIME_OFFSET_MS,
    MOUNT_RPY_DEG, MOUNT_AXES,
)
from .jobs import JobCancelled


def default_output_for(bag_path):
    """Output name derived from the bag: <bag_stem>_halfmerge.pcd in the CWD."""
    return Path(bag_path).resolve().stem + '_halfmerge.pcd'


def half_merge(bag_path,
               axis=ROTATION_AXIS,
               invert=INVERT_ROTATION,
               angle_offset_deg=ANGLE_OFFSET_DEG,
               encoder_time_offset_ms=ENCODER_TIME_OFFSET_MS,
               map_voxel=0.01,
               trim_end=0.0,
               skip_clouds=2,
               save_halves=False,
               output=None,
               progress=None,
               cancel=None):
    """Deskew a whole bag, split by encoder half, merge, and write a PCD.

    progress: optional callable(stage=, current=, total=, message=)
    cancel:   optional callable() -> bool, polled once per cloud
    Returns a dict describing the result (see bottom of this function).
    """
    import open3d as o3d

    def report(**kw):
        if progress is not None:
            progress(**kw)
        if 'message' in kw and kw['message']:
            print(kw['message'])

    def check_cancel():
        if cancel is not None and cancel():
            raise JobCancelled('Cancelled by user')

    if output is None:
        output = default_output_for(bag_path)
    if not str(output).lower().endswith('.pcd'):
        output = str(output) + '.pcd'

    report(stage='read', message='=' * 60)
    report(message='  Two-Half Deskew Merge')
    report(message=f'  axis={axis}  invert={invert}  offset={angle_offset_deg}deg  '
                   f'toff={encoder_time_offset_ms}ms')
    report(message='=' * 60)

    # ── Step 1: Read bag ──────────────────────────────────────────
    report(stage='read', current=0, total=0, message='\n[1/3] Reading bag...')
    # read_bag prints its own key lines, so the bridge forwards to the UI only
    angle_times, angle_values, raw_clouds = read_bag(
        bag_path,
        progress=(lambda m: progress(message=m)) if progress is not None else None)
    check_cancel()

    if trim_end > 0:
        cutoff_ns = angle_times[-1] - trim_end * 1e9
        angle_mask = angle_times <= cutoff_ns
        angle_times  = angle_times[angle_mask]
        angle_values = angle_values[angle_mask]
        raw_clouds   = [(t, m) for t, m in raw_clouds if t <= cutoff_ns]
        report(message=f'  Trimmed last {trim_end:.0f}s — {len(raw_clouds)} clouds remaining')

    if skip_clouds > 0:
        raw_clouds = raw_clouds[skip_clouds:]
        report(message=f'  Skipped first {skip_clouds} clouds (pre-encoder edge)')

    if not raw_clouds:
        raise ValueError('No point clouds left after trim/skip — '
                         'lower --skip-clouds or --trim-end')

    angles_unwrapped = np.unwrap(angle_values)

    # ── Step 2: Deskew and split into halves ──────────────────────
    n_clouds = len(raw_clouds)
    report(stage='deskew', current=0, total=n_clouds,
           message=f'\n[2/3] Deskewing {n_clouds} clouds and splitting into halves...')
    half_a = []   # encoder angle in [0°, 180°)
    half_b = []   # encoder angle in [180°, 360°)
    counts = [0, 0]

    for i, (cloud_time_ns, cloud_msg) in enumerate(raw_clouds):
        check_cancel()

        points = parse_pointcloud2(cloud_msg)
        if len(points) == 0:
            continue

        corrected = deskew_cloud(
            points, cloud_time_ns, angle_times, angle_values,
            rotation_axis=axis,
            angle_offset_deg=angle_offset_deg,
            rotation_center=ROTATION_CENTER,
            invert_rotation=invert,
            encoder_time_offset_ms=encoder_time_offset_ms,
            mount_rpy_deg=MOUNT_RPY_DEG,
            mount_axes=MOUNT_AXES,
        )
        pts = filter_points(corrected.astype(np.float32))
        if len(pts) == 0:
            continue

        # Determine half by encoder angle at cloud header time
        t_clip = np.clip(float(cloud_time_ns), angle_times[0], angle_times[-1])
        cloud_angle_rad = np.interp(t_clip, angle_times, angles_unwrapped)
        cloud_angle_deg = np.degrees(cloud_angle_rad) % 360.0

        if cloud_angle_deg < 180.0:
            half_a.append(pts)
            counts[0] += 1
        else:
            half_b.append(pts)
            counts[1] += 1

        if (i + 1) % 10 == 0 or i + 1 == n_clouds:
            report(stage='deskew', current=i + 1, total=n_clouds,
                   message=(f'  {i+1}/{n_clouds} clouds  (A:{counts[0]}  B:{counts[1]})'
                            if (i + 1) % 50 == 0 else None))

    report(message=f'\n  Half A (0-180°):   {counts[0]} clouds')
    report(message=f'  Half B (180-360°): {counts[1]} clouds')

    if not half_a or not half_b:
        raise ValueError(
            'One half is empty — the bag does not contain a full platform '
            f'rotation (A:{counts[0]} B:{counts[1]}). Record a longer scan.')

    def build_pcd(chunks):
        pts = np.vstack(chunks)
        pcd = o3d.geometry.PointCloud()
        pcd.points = o3d.utility.Vector3dVector(pts.astype(np.float64))
        return pcd

    pcd_a = build_pcd(half_a)
    pcd_b = build_pcd(half_b)
    report(message=f'\n  Half A: {len(pcd_a.points):,} pts  |  '
                   f'Half B: {len(pcd_b.points):,} pts')

    half_paths = []
    if save_halves:
        stem = Path(output).stem
        path_a = str(Path(output).parent / (stem + '_halfA.pcd'))
        path_b = str(Path(output).parent / (stem + '_halfB.pcd'))
        o3d.io.write_point_cloud(path_a, pcd_a)
        o3d.io.write_point_cloud(path_b, pcd_b)
        half_paths = [path_a, path_b]
        report(message=f'  Saved halves: {path_a}  {path_b}')

    # ── Step 3: Merge and save ────────────────────────────────────
    check_cancel()
    report(stage='merge', current=0, total=1, message='\n[3/3] Merging...')
    merged = pcd_a + pcd_b
    n_total = len(merged.points)
    report(message=f'  Total: {n_total:,} points')

    if map_voxel > 0:
        merged = merged.voxel_down_sample(map_voxel)
        report(message=f'  After downsample ({map_voxel:.3f}m): '
                       f'{len(merged.points):,} pts')

    o3d.io.write_point_cloud(output, merged)
    out_path = str(Path(output).resolve())
    report(stage='done', current=1, total=1,
           message=f'\n  Saved to {out_path}')

    return {
        'points':         np.asarray(merged.points, dtype=np.float32),
        'path':           out_path,
        'n_total':        int(n_total),
        'n_downsampled':  int(len(merged.points)),
        'counts':         [counts[0], counts[1]],
        'n_pts_a':        int(len(pcd_a.points)),
        'n_pts_b':        int(len(pcd_b.points)),
        'halves':         half_paths,
    }


# ── CLI ───────────────────────────────────────────────────────────
def main():
    enable_utf8_console()
    parser = argparse.ArgumentParser(description='Two-half deskew merge for Pandar40P')
    parser.add_argument('bag_path', help='Bag directory or .mcap file')
    parser.add_argument('-o', '--output', default=None,
                        help='Output PCD (default: <bag_stem>_halfmerge.pcd)')
    parser.add_argument('--map-voxel', type=float, default=0.01,
                        help='Final voxel downsample in metres, 0 to disable (default: 0.01)')
    parser.add_argument('--trim-end', type=float, default=0,
                        help='Trim last N seconds from bag (default: 0)')
    parser.add_argument('--skip-clouds', type=int, default=2,
                        help='Skip first N clouds (pre-encoder, default: 2)')
    parser.add_argument('--save-halves', action='store_true',
                        help='Also save each half as a separate PCD for inspection')
    parser.add_argument('--axis', default=ROTATION_AXIS, choices=['x', 'y', 'z'],
                        help=f'Platform rotation axis (default: {ROTATION_AXIS})')
    parser.add_argument('--no-invert', dest='invert', action='store_false',
                        default=INVERT_ROTATION,
                        help='Do not invert the encoder rotation direction')
    parser.add_argument('--angle-offset', type=float, default=ANGLE_OFFSET_DEG,
                        help=f'Encoder angle offset in degrees (default: {ANGLE_OFFSET_DEG})')
    parser.add_argument('--time-offset', type=float, default=ENCODER_TIME_OFFSET_MS,
                        help=f'Encoder time offset in ms (default: {ENCODER_TIME_OFFSET_MS})')
    args = parser.parse_args()

    try:
        result = half_merge(
            args.bag_path,
            axis=args.axis,
            invert=args.invert,
            angle_offset_deg=args.angle_offset,
            encoder_time_offset_ms=args.time_offset,
            map_voxel=args.map_voxel,
            trim_end=args.trim_end,
            skip_clouds=args.skip_clouds,
            save_halves=args.save_halves,
            output=args.output,
        )
    except (ValueError, FileNotFoundError) as e:
        print(f'\nERROR: {e}')
        sys.exit(1)

    print(f"  View: python run.py \"{result['path']}\"")
    print('=' * 60)


if __name__ == '__main__':
    main()
