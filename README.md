# DeskewStudio

Deskew, merge and view rotating-platform lidar scans in one local web app.

A lidar on a rotating platform sweeps its own beams *while the platform turns*, so a raw cloud
comes out smeared. DeskewStudio interpolates the platform encoder angle at each point's own
timestamp, rotates every point back into the platform frame, and merges a full scan into one
clean cloud — then shows it to you in the browser without a round-trip through the terminal.

Built for a Hesai Pandar40P on a rotating platform, reading ROS 2 `.mcap` bags.

```
python run.py     →     drop in a bag     →     tune     →     Run Half-Merge     →     fly through it
```

---

## Install

Requires Python 3.9+.

```bash
git clone <your-fork> DeskewStudio
cd DeskewStudio
python -m venv .venv
.venv\Scripts\activate          # Windows
# source .venv/bin/activate     # macOS / Linux
pip install -r requirements.txt
```

## Run

```bash
python run.py                   # start the server, open the browser
python run.py scan.pcd          # start with a cloud already loaded
python run.py a.pcd b.pcd       # compare two clouds side by side
```

The server binds `127.0.0.1:5173` only. It reads files by absolute server-side path by design,
so do not expose it to a network.

---

## The workflow

**1. Open a bag.** *Open Bag…* on the drop zone, or the `…` button in the **Bag Probe** panel.
Pick a `.mcap` file or a bag directory. By default only the first 60 s is loaded so tuning stays
snappy — set `Load (s)` to `0` for the whole bag.

**2. Tune the deskew.** Step through frames and watch a single sweep deskew live. A well-calibrated
frame looks rigid; a bad one smears walls into curves. Four controls:

| Control | What it does | Default |
|---|---|---|
| **Rotation Axis** | Which platform axis the encoder turns about | `y` |
| **Invert Rotation** | Encoder counts the opposite way from the maths | on |
| **Angle Offset (°)** | Constant bias between encoder zero and sensor zero | `0.0` |
| **Time Offset (ms)** | Clock skew between encoder stamps and point stamps | `0.0` |

*Raw* shows points at their un-deskewed positions for comparison, and *Accum* stacks frames so you
can see whether successive sweeps land on top of each other — the real test of calibration.

**3. Run the merge.** The **Deskew Pipeline** panel echoes the calibration you just tuned, so what
you see is what the merge uses. Hit **Run Half-Merge**. It runs in the background with live progress
and a Cancel button; a full bag takes a few minutes.

Every cloud is deskewed and sorted into two 180° halves by encoder angle. The halves are kept
distinct because each sees the scene from a mirrored platform orientation — if your mount
calibration is off, they disagree, and `Save halves` writes them separately so you can check.

**4. View it.** The merged cloud drops straight into the Clouds list, and everything else in the
app works on it: height/distance colouring, eye-dome lighting, outlier filtering, Poisson meshing
with OBJ/PLY export, ICP alignment against another cloud, and Save PCD.

---

## Pipeline options

| Option | Meaning | Default |
|---|---|---|
| **Map voxel (m)** | Final voxel downsample. `0` keeps every point — expect ~17 M for a 200-cloud bag | `0.01` |
| **Skip first clouds** | Drop the first N clouds, which arrive before the encoder settles | `2` |
| **Trim end (s)** | Drop the last N seconds of the bag | `0` |
| **Save halves** | Also write `_halfA.pcd` / `_halfB.pcd` for calibration checks | off |

## Command line

The same pipeline runs headless, producing byte-identical output:

```bash
python -m deskewstudio.pipeline <bag.mcap>
python -m deskewstudio.pipeline <bag.mcap> -o scan.pcd --map-voxel 0.02
python -m deskewstudio.pipeline <bag.mcap> --save-halves
python -m deskewstudio.pipeline <bag.mcap> --axis y --angle-offset 1.5 --time-offset -10
python -m deskewstudio.pipeline --help
```

---

## Calibration constants

The four sliders cover per-scan tuning. The rig geometry lives in
[`deskewstudio/deskew.py`](deskewstudio/deskew.py) and changes only if you rebuild the mount:

```python
ROTATION_CENTER = np.array([-0.0039, 0.0, 0.0177])   # platform axis in sensor frame, metres
MOUNT_RPY_DEG   = [0.0, 0.0, -1.70]                  # sensor mount rotation, ZYX Euler
MOUNT_AXES      = ['+x', '+y', '+z']                 # sensor → platform axis remap
MIN_RANGE_M, MAX_RANGE_M = 0.5, 80.0                 # range gate
```

Bag topics are also set there: `/rotating_platform/joint_state` for encoder angles (falling back to
`/rotating_platform/angle`) and `/velodyne_points` for clouds.

## Layout

```
run.py                    entrypoint
deskewstudio/
  deskew.py               deskew maths, PointCloud2 parsing, bag reader
  pipeline.py             half-merge — library function + CLI
  jobs.py                 background job runner with progress and cancel
  server.py               Flask app and JSON/binary API
web/                      WebGL viewer (Three.js, no build step)
```

Point data moves over the wire as raw `Float32Array` bytes rather than JSON — a 2.6 M-point cloud
is 32 MB binary, and would be several times that as text.

## Supported formats

Bags: `.mcap` (and `.mcap.zstd`, decompressed on open).
Clouds: `.pcd`, `.ply`, `.npz`, `.las`, `.laz`.

## License

MIT — see [LICENSE](LICENSE).
