# DeskewStudio

**Deskew, merge and explore rotating-platform lidar scans, from raw ROS 2 bag to clean point
cloud, in one desktop app.**

![A 42-million-point cave scan open in DeskewStudio, coloured by height](docs/images/big-room-cave-scan.jpg)
<sub>*A 42 M-point cave chamber (`Big_Room.ply`) opened directly from disk. It is auto-reduced to 15 M points
for display, and the full cloud is kept for Save and Merge.*</sub>

---

## Why it exists

A lidar on a rotating platform sweeps its beams *while the platform turns*, so every raw frame
comes out smeared. Walls bend into curves and edges double up. Fixing that used to mean a
three-step terminal workflow and guessing at calibration numbers.

DeskewStudio takes the platform encoder angle at each point's own timestamp, rotates the point
back into the platform frame, and merges a full rotation into one rigid cloud. The tuning, the merge
and the 3D viewer all live in one window, so you can see the effect of every calibration change
on a real frame before you commit to a full merge.

It was built for a **Hesai Pandar40P on a rotating platform**, reading ROS 2 `.mcap` bags. It
also works as a fast general-purpose viewer for `.pcd`, `.ply`, `.las`, `.laz` and `.npz` clouds.

```
python run.py   →   open a bag   →   tune on a live frame   →   Run Half-Merge   →   fly through it
```

## What you can do with it

- **Tune the deskew live:** step through bag frames and adjust rotation axis, direction, angle
  offset and time offset. *Raw* and *Accum* views show whether successive sweeps line up.
- **Merge a full scan:** one click runs the half-merge in the background, with progress and Cancel.
  The result loads straight into the viewer.
- **Diagnose calibration:** split the scan into its two 180° halves, ICP-align one onto the other to
  measure the ghost, and solve the mount offset in closed form. A bag inspector checks
  timestamp and encoder health.
- **Merge without calibration:** ICP Slice Merge lets ICP place N angular slices when no single
  rigid offset removes the ghost.
- **Open very large clouds:** a 1 GB, 42 M-point PLY loads in about a second. Anything past the
  display budget is thinned evenly on screen only.
- **Explore and finish:** FPS and orbit cameras, eye-dome lighting, height/distance/compare colouring,
  per-cloud colours, motion LOD, a scene tree, light and dark themes, outlier filtering, Poisson
  meshing with OBJ/PLY export, ICP alignment, origin-plane levelling, and Save PCD.

---

## Quick start

Requires **Python 3.9–3.12**. Open3D has no wheels for 3.13 yet, and without it every load and merge
endpoint fails, so check `python -V` before creating the venv.

```bash
git clone https://github.com/tthom289/deskewstudio.git
cd deskewstudio
python -m venv .venv
.venv\Scripts\activate          # Windows
# source .venv/bin/activate     # macOS / Linux
pip install -r requirements.txt
```

```bash
python run.py                   # open the viewer in its own window
python run.py scan.pcd          # start with a cloud already loaded
python run.py a.pcd b.pcd       # compare two clouds side by side
```

The viewer opens as a native desktop window (pywebview over the system webview). Because it isn't a
browser tab, the shortcuts the viewer uses can't collide with browser ones. Ctrl+W and Ctrl+R can't
close or reload your session mid-scan, and F12 reaches the viewer's Save prompt rather than devtools.
If no webview backend is present (pywebview missing, or no WebView2 runtime on Windows), it says so
and falls back to a browser tab.

```bash
python run.py --web             # serve to a browser tab instead
python run.py --port 5200       # pin the loopback port
python run.py --debug           # enable webview devtools (F12 goes back to devtools)
```

The server binds to `127.0.0.1` only, in both modes: port 5173 when it's free, otherwise an
OS-assigned one. It reads files by absolute server-side path by design, so do not expose it to a
network. The viewer loads Three.js and its fonts from public CDNs, so it needs an internet
connection.

---

## The workflow

![Stepping through a Pandar40P bag in the Open Bag panel, with accumulated sweeps and the bag inspector](docs/images/open-bag-frame-probe.jpg)
<sub>*Open Bag: frame 48 of 601 with sweeps accumulated, the calibration controls, and Inspect Bag reporting
per-cloud timestamp health.*</sub>

**1. Open a bag.** Click *Open Bag…* on the start screen, or the folder button in the **Open Bag** panel.
Pick a `.mcap` file or a bag directory. By default only the first 60 s are loaded so tuning stays
fast. Set `Load (s)` to `0` for the whole bag.

**2. Tune the deskew.** Step through frames and watch a single sweep deskew live. A well-calibrated
frame looks rigid; a bad one smears walls into curves. There are four controls:

| Control | What it does | Default |
|---|---|---|
| **Rotation Axis** | Which platform axis the encoder turns about | `y` |
| **Invert Rotation** | Encoder counts the opposite way from the maths | on |
| **Angle Offset (°)** | Constant bias between encoder zero and sensor zero | `0.0` |
| **Time Offset (ms)** | Clock skew between encoder stamps and point stamps | `0.0` |

*Raw* shows points at their un-deskewed positions for comparison. *Accum* stacks frames so you can
see whether successive sweeps land on top of each other, which is the real test of calibration.

**3. Run the merge.** The **Deskew Pipeline** panel shows the calibration you just tuned, so what you
see is what the merge uses. Click **Run Half-Merge**. It runs in the background with live progress and
a Cancel button; a full bag takes a few minutes.

Every cloud is deskewed and sorted into two 180° halves by encoder angle. The halves are kept
separate because each sees the scene from a mirrored platform orientation. If your mount calibration
is off they disagree, and `Save halves` writes them separately so you can check.

**4. View it.** The merged cloud drops straight into the Clouds list, and every viewer tool works on it.

**5. Level it (optional).** A scan comes out in the sensor's frame, which is rarely the frame you
want. **Tools → Set Origin Plane (3 pts)** fixes that. Click three points on a flat surface, such as
a floor, a wall or a table, and that surface becomes `Z = 0`. The first point you click becomes the
origin and the second defines `+X`. Clicks are picks; dragging still moves the camera. `Backspace`
drops the last point and `Esc` cancels.

The plane's normal points toward the camera, so look *at* the surface from the side you want to be
"up". The transform is applied to every loaded cloud at once, so relative alignment is preserved.
It is baked into the point data on the server, so Save, Merge and Mesh all see the new frame.

### Around the viewer

- **Motion LOD**: the **LOD** chip in the top bar, or `L`. It is on by default. While the camera
  moves, the cloud is thinned to about 300 k points so flying stays smooth, then it snaps back to full
  density when you stop. Turn it off for screen recordings. The setting is remembered between runs.
- **Scene tree**: the panel in the top-left of the viewport lists what is actually being rendered,
  which is not the same as the Clouds panel. A bag frame is on screen without being a loaded file, and
  a Poisson surface shares one cloud's slot. Each row has a show/hide eye that stays in sync with the
  Clouds panel checkboxes, and an × on hover that unloads that item.
- **Per-cloud colour**: click a cloud's colour dot to give it its own height, distance or solid
  colour, independent of the global colour mode.
- **Themes**: the sun/moon button switches between dark and light. Your choice is remembered.

## Opening large clouds

Use **Browse Files** or **⊕**. They open a native file dialog, and the server reads the file
straight from disk, so a multi-gigabyte cloud never passes through the page. Drag-and-drop also works,
but it uploads the file, which is slow for files around 1 GB.

- **Binary PLY** is read directly into `float32`, with no Open3D round trip. 42 M points take about
  a second.
- **Display budget:** any cloud over **15 M points** is thinned evenly for the viewer, and a toast
  says so. The server keeps the full cloud, so Save PCD and Merge use every point. Change the
  budget with `HARD_MAX_CLIENT_PTS` in [`web/app.js`](web/app.js) if your GPU can hold more.
- **Server ceiling:** clouds over **60 M points** are thinned evenly on load to keep memory bounded
  (`SERVER_MAX_PTS` in [`deskewstudio/server.py`](deskewstudio/server.py)).

There are two related controls that are easy to confuse:

- **Load into viewer** (Deskew Pipeline panel) sets how much of the next cloud is *downloaded and
  held in memory*.
- **Display Density** (Display panel) sets how many of the points you already hold are *drawn*.
  It is instant and reversible, but the full download stays resident.

## Where files land

Every PCD the app writes goes to `data/pcds/`: half-merge output, `Save PCD`, and `Merge → PCD`.
The folder is created on first use. On the command line a bare `-o name.pcd` goes there too. Pass a
path with a directory in it (`-o out/name.pcd`, or an absolute path) to write somewhere else. Mesh
exports (OBJ / PLY) are browser downloads.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| `W` `A` `S` `D`, `Space` / `Ctrl` | Move (FPS); up / down |
| Left drag, scroll | Look (FPS) or rotate (orbit); move speed or zoom |
| Middle / right drag | Pan the pivot (orbit) |
| `1`–`5` | Speed presets |
| `O` / `F` | Orbit / FPS camera |
| `R` | Reset camera to the centroid |
| `C` | Cycle colour mode |
| `E` | Eye-dome lighting |
| `L` | Motion LOD |
| `+` / `−` | Point size |
| `X` | Filter outliers (selected cloud) |
| `Ctrl`+`Z` | Undo the last cloud move / rotate |
| `F12` | Save the selected cloud to PCD |
| `H` / `?` | Help |

---

## Pipeline options

| Option | Meaning | Default |
|---|---|---|
| **Map voxel (m)** | Final voxel downsample. `0` keeps every point; expect about 17 M for a 200-cloud bag | `0.01` |
| **Load into viewer (%)** | How much of the result is pulled into the viewer. The PCD on disk always keeps every point; this only decides what you fly through | `100%` |
| **Skip first clouds** | Drop the first N clouds, which arrive before the encoder settles | `2` |
| **Trim end (s)** | Drop the last N seconds of the bag | `0` |
| **Save halves** | Also write `_halfA.pcd` / `_halfB.pcd` next to the output for calibration checks | off |

## Scan halves

A rotating-platform scan sees the world twice: once over encoder 0–180°, and once over 180–360°. If
the lidar's optical centre sits exactly on the rotation axis, the two halves land on top of each
other. If it doesn't, every point picks up a `(R(θ) − I)·c` error and the halves separate into a
visible ghost. That ghost is the calibration signal, so it is worth looking at before merging it
away.

**Split Halves** (Deskew Pipeline panel) deskews the bag and loads the two halves as separate
clouds, amber A and cyan B, without merging or writing anything. The **Scan Halves** panel then
gives you:

| Control | What it does |
|---|---|
| **Only A / Only B / Both** | Flip between halves to spot the ghost by eye |
| **Align B → A** | ICP one half onto the other and report fitness, RMSE and the offset `\|T\|`. View-only: the stored points are untouched, and Ctrl+Z undoes it |
| **Solve Mount Offset** | Inverts that ICP translation into a suggested `ROTATION_CENTER`, and reports how far off-axis the optical centre is, in mm |
| **Merge Halves** | Bakes any alignment into the points, then merges. `Merge voxel 0` keeps every point, which is what you want when judging a calibration, since downsampling averages the ghost away |
| **Reset B Transform** | Discard an alignment and put B back |

The solver is closed-form. Averaged over a uniform 180° sweep, the deskew error integrates to a pure
translation, so the ICP translation inverts straight back to the centre offset (the `π/4` factor is
that integral). Only the two axes perpendicular to the rotation axis are observable, because sliding the
lidar along the axis itself changes nothing. It assumes constant platform speed.

**Inspect Bag** (Open Bag panel) reports encoder coverage and per-point timestamp health: which time
convention the lidar uses, whether the span looks like one revolution, and whether the point clocks
agree with the encoder's. Run it first when a scan looks smeared, because every geometric tool
downstream depends on those timestamps. It skips the first two clouds, which often straddle the
moment the encoder started publishing and would otherwise report a clock mismatch on a good bag.

## ICP Slice Merge

The alternative when no single rigid offset fixes the ghost. Instead of calibrating the mount, it
cuts the sweep into N angular slices and lets ICP place each one. Each slice is aligned using a
window `overlap`× wider than the slice it contributes, because adjacent 30° wedges of a scan barely
share geometry and ICP needs something to lock onto.

| Option | Meaning | Default |
|---|---|---|
| **Slices** | Angular slices around the full rotation | `12` |
| **Window overlap** | How much wider the ICP window is than the slice itself | `2.0` |
| **ICP voxel (m)** | Downsample for the ICP passes | `0.05` |
| **Independent halves** | Chain each 180° half separately, then align the two halves as wholes. This beats one chain all the way round, which accumulates drift and closes badly at the seam | on |

Slices whose ICP fitness falls below the threshold are dropped rather than chained, since a bad link
drags every slice after it out of place.

## Command line

The same pipeline runs headless and produces byte-identical output:

```bash
python -m deskewstudio.pipeline <bag.mcap>
python -m deskewstudio.pipeline <bag.mcap> -o scan.pcd --map-voxel 0.02
python -m deskewstudio.pipeline <bag.mcap> --save-halves
python -m deskewstudio.pipeline <bag.mcap> --axis y --angle-offset 1.5 --time-offset -10
python -m deskewstudio.pipeline --help
```

## Calibration constants

The four sliders cover per-scan tuning. The rig geometry lives in
[`deskewstudio/deskew.py`](deskewstudio/deskew.py) and changes only if you rebuild the mount:

```python
ROTATION_CENTER = np.array([-0.0039, 0.0, 0.0177])   # platform axis in sensor frame, metres
MOUNT_RPY_DEG   = [0.0, 0.0, -1.70]                  # sensor mount rotation, ZYX Euler
MOUNT_AXES      = ['+x', '+y', '+z']                 # sensor → platform axis remap
MIN_RANGE_M, MAX_RANGE_M = 0.5, 80.0                 # range gate
```

Bag topics are set there too: `/rotating_platform/joint_state` for encoder angles (falling back to
`/rotating_platform/angle`) and `/velodyne_points` for clouds.

## Project layout

```
run.py                    entrypoint
deskewstudio/
  deskew.py               deskew maths, PointCloud2 parsing, bag reader
  pipeline.py             deskew scan + half-merge, as a library function and CLI
  tools.py                half alignment, mount-offset solver, bag inspect,
                          ICP slice merge
  jobs.py                 background job runner with progress and cancel
  server.py               Flask app and JSON/binary API, cloud readers
  desktop.py              native window host (pywebview)
web/                      WebGL viewer (Three.js, no build step)
  index.html, style.css   layout and styling
  app.js                  viewer, camera, picking, cloud state, scan halves
  sidebar.js              left-hand panels
  tree.js                 in-viewport scene tree
docs/images/              README screenshots
data/pcds/                every PCD the app writes (git-ignored, created on demand)
```

Point data moves over the wire as raw `Float32Array` bytes rather than JSON. A 2.6 M-point cloud
is 32 MB in binary, and would be several times that as text.

## Supported formats

- **Bags:** `.mcap` (and `.mcap.zstd`, decompressed on open)
- **Clouds:** `.pcd`, `.ply`, `.npz`, `.las`, `.laz`

## Support this project

If DeskewStudio is useful to you, you can [leave a tip on Ko-fi](https://ko-fi.com/subterraneansystems).
Tips go toward parts and prototypes.

## License

MIT. See [LICENSE](LICENSE).
