import * as THREE from 'three';
import { Sidebar } from './sidebar.js';
import { ModelTree } from './tree.js';

// ── GLSL shaders ──────────────────────────────────────────────────
//
// Colors are computed entirely on the GPU from position — no CPU color
// buffer needed. This halves GPU memory and eliminates all JS math
// over millions of points.  Switching color mode = one uniform write.

const POINT_VERT = `
uniform float u_ps;
uniform float u_cmode;   // 0=height  1=dist  2=solid
uniform vec3  u_scol;    // solid color (white or compare tint)
uniform float u_zlo, u_zhi;
uniform float u_dlo, u_dhi;
varying vec3  v_col;

vec3 jet(float t) {
  return vec3(
    clamp(4.0*t - 2.0, 0.0, 1.0),
    t < 0.5 ? clamp(4.0*t, 0.0, 1.0) : clamp(4.0-4.0*t, 0.0, 1.0),
    clamp(2.0 - 4.0*t, 0.0, 1.0)
  );
}

void main() {
  // Color from WORLD position, not object position. Scene rotation and per-cloud
  // grab/gizmo transforms live in the model matrix, so reading the raw attribute
  // would pin the height ramp to the cloud's original axes — rotate the scene and
  // the gradient would tumble with it instead of staying vertical on screen.
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec4 mv = viewMatrix * wp;
  gl_Position = projectionMatrix * mv;
  float eyeDist = length(mv.xyz);
  gl_PointSize  = clamp(u_ps * 4.0 / max(eyeDist, 0.1), 1.0, 64.0);

  if (u_cmode < 0.5) {
    float t = clamp((wp.z - u_zlo) / max(u_zhi - u_zlo, 0.001), 0.0, 1.0);
    v_col = jet(t);
  } else if (u_cmode < 1.5) {
    float d = length(wp.xyz);
    float t = clamp((d - u_dlo) / max(u_dhi - u_dlo, 0.001), 0.0, 1.0);
    v_col = vec3(t, 1.0 - abs(t-0.5)*2.0, 1.0-t);
  } else {
    v_col = u_scol;
  }
}`;

// Opaque circular splats — no blending overhead.
const POINT_FRAG = `
varying vec3 v_col;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  if (dot(c,c) > 0.25) discard;
  gl_FragColor = vec4(v_col, 1.0);
}`;

const EDL_VERT = `
varying vec2 v_uv;
void main() { v_uv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const EDL_FRAG = `
uniform sampler2D u_col;
uniform sampler2D u_dep;
uniform vec2  u_sz;
uniform float u_str;
uniform float u_rad;
uniform float u_near;
uniform float u_far;
varying vec2 v_uv;

float lin(float d) {
  return (2.0*u_near*u_far) / (u_far + u_near - (2.0*d-1.0)*(u_far-u_near));
}
void main() {
  vec4 col = texture2D(u_col, v_uv);
  float d  = texture2D(u_dep, v_uv).r;
  if (d >= 0.9999) { gl_FragColor = col; return; }
  float ld = log2(max(lin(d), 0.001));
  vec2 px  = u_rad / u_sz;
  float s  = 0.0;
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2( px.x, 0.0)).r),0.001)));
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2(-px.x, 0.0)).r),0.001)));
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2(0.0,  px.y)).r),0.001)));
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2(0.0, -px.y)).r),0.001)));
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2( px.x, px.y)).r),0.001)));
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2(-px.x, px.y)).r),0.001)));
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2( px.x,-px.y)).r),0.001)));
  s += max(0.0, ld - log2(max(lin(texture2D(u_dep, v_uv+vec2(-px.x,-px.y)).r),0.001)));
  float shade = exp(-s / 8.0 * u_str * 300.0);
  gl_FragColor = vec4(col.rgb * shade, 1.0);
}`;

// ── Constants ─────────────────────────────────────────────────────

export const CLOUD_HEX = ['#e8ff00','#c8d0d8','#ff6644','#44ddbb','#ffaa33','#8888ff'];
// Fixed half colours — amber A / cyan B, chosen to stay distinct against both
// the light and dark viewport grounds and to read apart where the halves ghost.
export const HALF_A_RGB = [1.00, 0.72, 0.20];
export const HALF_B_RGB = [0.25, 0.80, 1.00];
export const HALF_A_HEX = '#ffb833';
export const HALF_B_HEX = '#40ccff';

export const CLOUD_RGB = [[0.91,1,0],[0.78,0.82,0.85],[1,0.4,0.27],[0.27,0.87,0.73],[1,0.67,0.2],[0.53,0.53,1]];

// Client-side point budget. `loadPct` (Deskew Pipeline panel) decides how much
// of a cloud is pulled in; past this a large cloud is auto-reduced (evenly, by
// the server) for display. A point costs 12 bytes in the Float32Array and again
// in the GPU buffer, so 15 M is roughly 360 MB resident. The server keeps the
// full cloud, so Save / Merge are not affected.
const HARD_MAX_CLIENT_PTS = 15_000_000;
// Above this a load is worth warning about, but it is not refused.
const HEAVY_LOAD_PTS = 8_000_000;

export function fmtN(n) {
  if (n>=1e6) return (n/1e6).toFixed(1)+'M';
  if (n>=1e3) return Math.round(n/1e3)+'K';
  return String(n);
}

// ── Fast bounds scan (typed-array, no allocations) ─────────────────

function bounds(pts) {
  let xlo=Infinity, xhi=-Infinity, ylo=Infinity, yhi=-Infinity;
  let zlo=Infinity, zhi=-Infinity, dlo=Infinity, dhi=-Infinity;
  for (let i=0; i<pts.length; i+=3) {
    const x=pts[i], y=pts[i+1], z=pts[i+2];
    if (x<xlo) xlo=x; if (x>xhi) xhi=x;
    if (y<ylo) ylo=y; if (y>yhi) yhi=y;
    if (z<zlo) zlo=z; if (z>zhi) zhi=z;
    const d=Math.sqrt(x*x+y*y+z*z);
    if (d<dlo) dlo=d; if (d>dhi) dhi=d;
  }
  return {xlo,xhi,ylo,yhi,zlo,zhi,dlo,dhi};
}

// Object-space AABB → world-space colour ramp limits.
//
// The shader colours by world position, so the ramps have to be re-derived
// whenever anything moves. World Z is a linear function over the box, so its
// extremes always land on a corner — exact for the 90° scene rotations, and a
// tight envelope for arbitrary gizmo angles. Eight corners per cloud, so this
// is cheap enough to call on every mouse-move of a grab.
const _cornerV = new THREE.Vector3();

function worldColorBounds(b, matrixWorld) {
  let zlo=Infinity, zhi=-Infinity, dlo=Infinity, dhi=-Infinity;
  for (let i=0; i<8; i++) {
    _cornerV.set(i&1 ? b.xhi : b.xlo,
                 i&2 ? b.yhi : b.ylo,
                 i&4 ? b.zhi : b.zlo).applyMatrix4(matrixWorld);
    if (_cornerV.z<zlo) zlo=_cornerV.z;
    if (_cornerV.z>zhi) zhi=_cornerV.z;
    const d=_cornerV.length();
    if (d<dlo) dlo=d; if (d>dhi) dhi=d;
  }
  return {zlo,zhi,dlo,dhi};
}

// THREE stores matrices column-major; the API takes plain row-major nested arrays
function mat4Rows(m) {
  const e = m.elements;
  return [[e[0],e[4],e[8], e[12]],
          [e[1],e[5],e[9], e[13]],
          [e[2],e[6],e[10],e[14]],
          [e[3],e[7],e[11],e[15]]];
}

function cmodeVal(mode) {
  return mode==='height' ? 0 : mode==='distance' ? 1 : 2;
}

// Keep every Nth point — instant client-side density control, no server roundtrip
function strideSample(pts, stride) {
  if (stride <= 1) return pts;
  const n = pts.length / 3;
  const out = new Float32Array(Math.ceil(n / stride) * 3);
  let j = 0;
  for (let i = 0; i < n; i += stride) {
    const b = i * 3;
    out[j] = pts[b]; out[j+1] = pts[b+1]; out[j+2] = pts[b+2];
    j += 3;
  }
  return out.subarray(0, j);
}

// ── Viewer ────────────────────────────────────────────────────────

class Viewer {
  constructor() {
    this.clouds = [];   // {id,name,count,fullPts,pts,mesh,group,visible,cidx,bounds,centroid,colorOverride,solidRgb}
    this.displayStride = 1;  // 1 = full res; N = keep every Nth point
    this.loadPct       = 100; // % of a cloud's points to download into the viewer
    this.meshes = {};   // cloudId -> {meshObj, wireObj, meshId, mat, wireMat}

    // Per-cloud grab/transform state
    this.grabId         = null;   // cloud id currently grabbed
    this.grabDragging   = null;   // 'translate' | 'gizmo' | null
    // Transform gizmo
    this.gizmo          = null;   // THREE.Group (lives in scene, not scGroup)
    this.gizmoHitMeshes = [];     // [{mesh, axis, visRing}]
    this.gizmoAxis      = null;   // 'x'|'y'|'z' — ring being dragged
    this.gizmoHovered   = null;   // 'x'|'y'|'z'|null
    // Undo stack for cloud transforms
    this._undoStack      = [];    // [{id, pos:Vector3, quat:Quaternion}]
    this._wheelUndoPushed = false;
    // Point picking (origin-plane tool)
    this.pickMode    = null;      // 'origin' | null
    this.pickPts     = [];        // picked points, world space
    this.pickMarkers = [];        // THREE.Mesh spheres marking them
    // LOD during camera motion. Off means fly at full density — slower, but a
    // recording must not show the cloud thinning out every time the camera moves.
    this.lodEnabled   = true;
    this._lodActive   = false;
    this._lodTimer    = null;
    this._camMoving   = false;
    this._wheelActive = false;
    this._wheelTimer  = null;

    // Bag probe state
    this.bagLoaded  = false;
    this.bagTotal   = 0;
    this.bagN       = 0;
    this.bagRaw     = false;
    this.bagAccum   = false;
    this.bagParams  = {axis:'y', invert:true, offset_deg:0.0, toff_ms:0.0};
    this.bagVisible = true;   // model-tree toggle, kept across frame reloads
    this.bagMesh    = null;   // Three.js Points (separate from this.clouds)
    this.bagBuf     = null;   // Float32Array accumulation buffer
    this.bagCamSet  = false;  // camera framed once per bag — frame nav keeps viewpoint

    // Render settings
    this.colorMode  = 'height';
    this.halfA      = null;   // cloud id of encoder half A (0-180°)
    this.halfB      = null;   // cloud id of encoder half B (180-360°)
    this.pointSize  = 2.0;
    this.edlEnabled = false;   // off by default — user can enable; big clouds are faster without
    this.edlStr     = 1.0;
    this.edlRad     = 1.5;
    this.NEAR       = 0.1;
    this.FAR        = 500.0;

    // FPS camera
    this.camPos  = new THREE.Vector3();
    this.yaw     = 0;
    this.pitch   = 0;
    this.speed   = 0.10;
    this.keys    = {};
    this.fpsDrag = false;

    // Orbit camera
    this.camMode = 'fps';
    this.pivot   = new THREE.Vector3();
    this.oRadius = 10;
    this.oTheta  = 0;
    this.oPhi    = Math.PI/3;
    this.oDrag   = false;
    this.oPan    = false;
    this.lastMX=0; this.lastMY=0;

    // Scene rotation
    this.scMat = new THREE.Matrix4();

    this._initRenderer();
    this._initScene();
    this._initEDL();
    this._initEvents();
    this.sidebar = new Sidebar(this);
    this.tree    = new ModelTree(this);
    this._loop();
    this._startup();
  }

  // ── Renderer ────────────────────────────────────────────────────

  _initRenderer() {
    const canvas = document.getElementById('gl-canvas');
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias:false, powerPreference:'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x08090a);
    // Sorting hurts large point clouds — we handle depth ourselves
    this.renderer.sortObjects = false;

    const vp = document.getElementById('viewport');
    new ResizeObserver(() => this._onResize(vp)).observe(vp);
    setTimeout(() => this._onResize(vp), 0);
  }

  _onResize(vp) {
    const w=vp.clientWidth, h=vp.clientHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w/h;
    this.camera.updateProjectionMatrix();
    this.edlTarget.setSize(w, h);
    this.edlMat.uniforms.u_sz.value.set(w, h);
  }

  _initScene() {
    this.scene  = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(70, 1, this.NEAR, this.FAR);
    this.camera.up.set(0,0,1);
    this.scGroup = new THREE.Group();
    this.scGroup.matrixAutoUpdate = false;
    this.scene.add(this.scGroup);
    this._raycaster = new THREE.Raycaster();
    // Lights for mesh rendering (point cloud ignores these via ShaderMaterial)
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 0.9));
    const sun = new THREE.DirectionalLight(0xffffff, 0.8);
    sun.position.set(5, 8, 12);
    this.scene.add(sun);
    const fill = new THREE.DirectionalLight(0xaabbcc, 0.3);
    fill.position.set(-4, -3, 6);
    this.scene.add(fill);
  }

  _initEDL() {
    this.edlTarget = new THREE.WebGLRenderTarget(800,600,{
      minFilter:THREE.LinearFilter, magFilter:THREE.LinearFilter, format:THREE.RGBAFormat
    });
    this.edlTarget.depthTexture = new THREE.DepthTexture(800,600);
    this.edlTarget.depthTexture.format = THREE.DepthFormat;
    this.edlTarget.depthTexture.type   = THREE.UnsignedIntType;

    this.edlMat = new THREE.ShaderMaterial({
      uniforms:{
        u_col: {value:this.edlTarget.texture},
        u_dep: {value:this.edlTarget.depthTexture},
        u_sz:  {value:new THREE.Vector2(800,600)},
        u_str: {value:this.edlStr},
        u_rad: {value:this.edlRad},
        u_near:{value:this.NEAR},
        u_far: {value:this.FAR},
      },
      vertexShader:EDL_VERT, fragmentShader:EDL_FRAG,
      depthTest:false, depthWrite:false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2,2), this.edlMat);
    this.edlScene = new THREE.Scene();
    this.edlScene.add(quad);
    this.edlCam = new THREE.OrthographicCamera(-1,1,1,-1,0,1);
  }

  // ── Camera ──────────────────────────────────────────────────────

  _fwd()   { return new THREE.Vector3(Math.cos(this.pitch)*Math.cos(this.yaw), Math.cos(this.pitch)*Math.sin(this.yaw), Math.sin(this.pitch)); }
  _right() { return new THREE.Vector3(Math.cos(this.yaw-Math.PI/2), Math.sin(this.yaw-Math.PI/2), 0); }

  _applyFPS() {
    const t=this.camPos.clone().add(this._fwd());
    this.camera.position.copy(this.camPos);
    this.camera.up.set(0,0,1);
    this.camera.lookAt(t);
  }

  _applyOrbit() {
    const sp=Math.sin(this.oPhi), cp=Math.cos(this.oPhi);
    this.camera.position.set(
      this.pivot.x+this.oRadius*sp*Math.cos(this.oTheta),
      this.pivot.y+this.oRadius*sp*Math.sin(this.oTheta),
      this.pivot.z+this.oRadius*cp);
    this.camera.up.set(0,0,1);
    this.camera.lookAt(this.pivot);
  }

  _move(dt) {
    if (this.camMode!=='fps') return;
    const spd=this.speed*dt*60;
    const f=this._fwd(), r=this._right(), u=new THREE.Vector3(0,0,1);
    if(this.keys['KeyW']||this.keys['ArrowUp'])    this.camPos.addScaledVector(f, spd);
    if(this.keys['KeyS']||this.keys['ArrowDown'])  this.camPos.addScaledVector(f,-spd);
    if(this.keys['KeyA']||this.keys['ArrowLeft'])  this.camPos.addScaledVector(r,-spd);
    if(this.keys['KeyD']||this.keys['ArrowRight']) this.camPos.addScaledVector(r, spd);
    if(this.keys['Space'])       this.camPos.addScaledVector(u, spd);
    if(this.keys['ControlLeft']||this.keys['ControlRight']) this.camPos.addScaledVector(u,-spd);
  }

  resetCamera() {
    if (!this.clouds.length) return;
    let cx=0,cy=0,cz=0,n=0;
    for(const c of this.clouds){
      if(!c.visible) continue;
      // group.position is the current world centroid (original centroid + any grab translation)
      cx+=c.group.position.x; cy+=c.group.position.y; cz+=c.group.position.z; n++;
    }
    if(!n) return;
    const v=new THREE.Vector3(cx/n,cy/n,cz/n).applyMatrix4(this.scMat);
    this.camPos.copy(v); this.yaw=0; this.pitch=0;
    this.pivot.copy(v); this.oRadius=10; this.oTheta=0; this.oPhi=Math.PI/3;
    this.toast('Camera reset');
  }

  // ── Scene rotation ──────────────────────────────────────────────

  rotateScene(axis, deg) {
    const rad=deg*Math.PI/180, R=new THREE.Matrix4();
    if(axis==='x') R.makeRotationX(rad);
    else if(axis==='y') R.makeRotationY(rad);
    else R.makeRotationZ(rad);
    this.scMat.premultiply(R);
    this.scGroup.matrix.copy(this.scMat);
    this.scGroup.matrixWorldNeedsUpdate=true;
    this._refreshColorBounds();
    this.toast(`Scene ${axis.toUpperCase()} ${deg>0?'+':''}${deg}°`);
  }

  resetSceneRot() {
    this.scMat.identity();
    this.scGroup.matrix.identity();
    this.scGroup.matrixWorldNeedsUpdate=true;
    this._refreshColorBounds();
    this.toast('Scene rotation reset');
  }

  // ── Cloud management ────────────────────────────────────────────

  async loadPaths(paths) {
    this.toast(`Loading ${paths.length} file(s)…`);
    const res  = await fetch('/api/load',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({paths})});
    const json = await res.json();
    if(json.error){this.toast('Error: '+json.error); return;}
    for(const m of json.clouds) await this._addCloud(m.id, m.name, m.count);
    this._afterLoad();
  }

  async uploadFile(file) {
    const buf  = await file.arrayBuffer();
    const res  = await fetch(`/api/upload?name=${encodeURIComponent(file.name)}`,{
      method:'POST',headers:{'Content-Type':'application/octet-stream'},body:buf});
    const json = await res.json();
    if(json.error){this.toast('Error: '+json.error); return;}
    await this._addCloud(json.id, json.name, json.count);
  }

  // Points to request for a cloud the server says has `count` of them.
  _loadBudget(count) {
    const want = Math.round(count * this.loadPct / 100);
    return Math.max(1000, Math.min(want, HARD_MAX_CLIENT_PTS));
  }

  async _addCloud(id, name, count) {
    // One server cloud is one row. Guards against any caller loading the same
    // id twice — six copies of a finished merge is a lot of wasted GPU memory.
    if (this.clouds.some(c => c.id === id)) { this.tree?.refresh(); return; }
    const budget = this._loadBudget(count);
    if (budget > HEAVY_LOAD_PTS) {
      this.toast(`Downloading ${name} — ${fmtN(budget)} pts, this will be heavy…`);
    } else {
      this.toast(`Downloading ${name} (${fmtN(count)} pts)…`);
    }
    const res = await fetch(`/api/data/${id}?max_pts=${budget}`);
    const buf = await res.arrayBuffer();
    const fullPts = new Float32Array(buf);
    const fullCount = parseInt(res.headers.get('X-Full-Count') || '0') || count;
    count = fullPts.length / 3;
    if (count < fullCount) {
      const why = budget >= HARD_MAX_CLIENT_PTS
        ? 'large cloud, auto-reduced for display; full cloud kept for Save / Merge'
        : `Load into viewer = ${this.loadPct}%`;
      this.toast(`${name}: loaded ${fmtN(count)} of ${fmtN(fullCount)} pts (${why})`);
    }

    // Bounds + centroid always from full data so color ranges are correct
    const b = bounds(fullPts);
    let cx=0, cy=0, cz=0;
    for(let i=0; i<fullPts.length; i+=3){ cx+=fullPts[i]; cy+=fullPts[i+1]; cz+=fullPts[i+2]; }
    if(count>0){ cx/=count; cy/=count; cz/=count; }
    const centroid = {x:cx, y:cy, z:cz};

    // Apply current display stride (may be 1 = full)
    const pts = strideSample(fullPts, this.displayStride);
    const dispCount = pts.length / 3;

    // Pre-compute LOD buffer: target ≤300 k pts for smooth camera motion
    const lodStride = Math.max(this.displayStride, Math.ceil(count / 300000));
    const lodPts = strideSample(fullPts, lodStride);

    const cidx = this.clouds.length % CLOUD_HEX.length;
    const solidRgb = [...CLOUD_RGB[cidx % CLOUD_RGB.length]];

    // Positions only — colors computed in vertex shader
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pts, 3));

    const mat = new THREE.ShaderMaterial({
      uniforms:{
        u_ps:  {value:this.pointSize},
        u_cmode:{value:cmodeVal(this.colorMode)},
        u_scol: {value:new THREE.Vector3(...(this.colorMode==='compare'?CLOUD_RGB[cidx%CLOUD_RGB.length]:[.85,.85,.85]))},
        u_zlo:  {value:b.zlo}, u_zhi:{value:b.zhi},
        u_dlo:  {value:b.dlo}, u_dhi:{value:b.dhi},
      },
      vertexShader:POINT_VERT, fragmentShader:POINT_FRAG,
      transparent:false, depthTest:true, depthWrite:true,
    });

    // Wrap in a Group pivoted at centroid so grab-rotate spins around cloud centre
    const mesh = new THREE.Points(geo, mat);
    mesh.position.set(-cx, -cy, -cz);  // centre geometry within group
    const group = new THREE.Group();
    group.position.set(cx, cy, cz);    // group pivot = cloud centroid
    group.add(mesh);
    this.scGroup.add(group);

    this.clouds.push({id,name,count,fullCount,fullPts,pts,lodPts,mesh,group,visible:true,cidx,bounds:b,
                      centroid, colorOverride:null, solidRgb,
                      ptSize:this.pointSize, stride:this.displayStride});
    this.sidebar.addCloudRow(id, name, dispCount, cidx);
    this._updateStatus();
    this.tree?.refresh();
  }

  _afterLoad() {
    document.getElementById('drop-zone').classList.add('hidden');
    this.resetCamera();
    this._refreshColorBounds();   // a cloud can arrive while a scene rotation is active
    this.sidebar.refresh();
    // Auto-disable EDL for large scenes (>20M pts total) — too slow otherwise
    const total=this.clouds.reduce((s,c)=>s+c.count,0);
    if (total>20e6 && this.edlEnabled) {
      this.edlEnabled=false;
      document.getElementById('cb-edl').checked=false;
      this.toast('EDL disabled for large cloud (>20M pts) — enable in Display panel');
    }
  }

  removeCloud(id) {
    const i=this.clouds.findIndex(c=>c.id===id); if(i<0) return;
    const c=this.clouds[i];
    if(this.grabId===id){ this.grabId=null; this.grabDragging=null; this.sidebar.setGrabHighlight(null); this._hideGizmo(); }
    this.removeMeshForCloud(id);  // dispose any surface mesh first
    c.group.remove(c.mesh); c.mesh.geometry.dispose(); c.mesh.material.dispose();
    this.scGroup.remove(c.group);
    this.clouds.splice(i,1);
    // Half tracking must not outlive the clouds it points at
    if(id===this.halfA||id===this.halfB) this.clearHalves();
    fetch('/api/remove',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cloud_id:id})});
    if(!this.clouds.length) document.getElementById('drop-zone').classList.remove('hidden');
    this._updateStatus(); this.sidebar.refresh(); this.tree?.refresh();
  }

  // Single funnel for visibility — the sidebar checkbox and the model tree both
  // route through here, so whichever one you click, the other follows.
  setVisible(id,v) {
    const c=this.clouds.find(c=>c.id===id); if(!c) return;
    c.visible=v; c.mesh.visible=v;
    const cb=document.querySelector(`.cloud-item[data-id="${id}"] .cloud-cb`);
    if(cb) cb.checked=v;
    this._updateStatus();
    this.tree?.refresh();
  }

  setBagVisible(v) {
    this.bagVisible=v;
    if(this.bagMesh) this.bagMesh.visible=v;
    this.tree?.refresh();
  }

  // Color mode = just update uniforms, zero buffer uploads
  setColorMode(mode) {
    this.colorMode=mode;
    const cval=cmodeVal(mode);
    for(const c of this.clouds){
      if(c.colorOverride!==null) continue; // per-cloud override active
      const u=c.mesh.material.uniforms;
      u.u_cmode.value=cval;
      if(mode==='compare') u.u_scol.value.set(...CLOUD_RGB[c.cidx%CLOUD_RGB.length]);
      else if(mode==='white') u.u_scol.value.set(.85,.85,.85);
    }
    if(this.bagMesh) this.bagMesh.material.uniforms.u_cmode.value=cval;
  }

  // Re-derive the height/distance ramps in world space.
  //
  // Must run after anything that moves geometry — scene rotation, gizmo turns,
  // grab translate, undo, reset — or the gradient keeps the limits of wherever
  // the cloud used to be and the colours stop matching what you see.
  _refreshColorBounds() {
    this.scene.updateMatrixWorld(true);
    for(const c of this.clouds){
      const wb=worldColorBounds(c.bounds, c.mesh.matrixWorld);
      const u=c.mesh.material.uniforms;
      u.u_zlo.value=wb.zlo; u.u_zhi.value=wb.zhi;
      u.u_dlo.value=wb.dlo; u.u_dhi.value=wb.dhi;
      c.worldBounds=wb;
    }
    if(this.bagMesh && this.bagBounds){
      const wb=worldColorBounds(this.bagBounds, this.bagMesh.matrixWorld);
      const u=this.bagMesh.material.uniforms;
      u.u_zlo.value=wb.zlo; u.u_zhi.value=wb.zhi;
      u.u_dlo.value=wb.dlo; u.u_dhi.value=wb.dhi;
    }
  }

  // ── Scan halves ─────────────────────────────────────────────────
  //
  // The two encoder halves are the calibration signal: if the lidar sits off the
  // rotation axis they separate into a visible ghost. Everything here exists to
  // keep them apart and comparable until you decide to merge.

  setHalves(idA, idB) {
    this.halfA=idA; this.halfB=idB;
    // Fixed solid colours, not the usual per-cloud palette — telling which half
    // you are looking at matters more here than a height ramp does.
    this.setCloudColorMode(idA,'solid',[...HALF_A_RGB]);
    this.setCloudColorMode(idB,'solid',[...HALF_B_RGB]);
    this.sidebar.setHalves(idA,idB);
    this.tree?.refresh();
  }

  clearHalves() {
    this.halfA=null; this.halfB=null;
    this.sidebar.setHalves(null,null);
  }

  halfClouds() {
    const a=this.clouds.find(c=>c.id===this.halfA);
    const b=this.clouds.find(c=>c.id===this.halfB);
    return (a&&b) ? [a,b] : null;
  }

  showHalf(which) {
    const pair=this.halfClouds(); if(!pair) return;
    const [a,b]=pair;
    this.setVisible(a.id, which==='a'||which==='both');
    this.setVisible(b.id, which==='b'||which==='both');
    this.toast(which==='both'?'Showing both halves':`Showing half ${which.toUpperCase()}`);
  }

  // Net object→world matrix for a cloud, excluding the view-only scene rotation.
  // Identity means the cloud has not been moved since it loaded.
  _netCloudMatrix(c) {
    c.group.updateMatrix(); c.mesh.updateMatrix();
    return new THREE.Matrix4().multiplyMatrices(c.group.matrix, c.mesh.matrix);
  }

  _isIdentity(m, eps=1e-6) {
    const e=m.elements, I=new THREE.Matrix4().elements;
    for(let i=0;i<16;i++) if(Math.abs(e[i]-I[i])>eps) return false;
    return true;
  }

  // Measure the ghost with ICP and move half B onto half A to show the result.
  // View-only: the stored points are untouched, so Ctrl+Z still works and the
  // measurement can be thrown away if it looks wrong.
  async alignHalves(icpVoxel=0.15) {
    const pair=this.halfClouds();
    if(!pair){ this.toast('No halves loaded — run Split Halves first'); return null; }
    const [a,b]=pair;
    this.toast('Aligning halves…');
    let json;
    try {
      const res=await fetch('/api/tools/align',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({src_id:b.id,tgt_id:a.id,icp_voxel:icpVoxel})});
      json=await res.json();
      if(json.error) throw new Error(json.error);
    } catch(e){ this.toast('Align failed: '+e.message); return null; }

    const T=json.transform;
    const M=new THREE.Matrix4().set(
      T[0][0],T[0][1],T[0][2],T[0][3],
      T[1][0],T[1][1],T[1][2],T[1][3],
      T[2][0],T[2][1],T[2][2],T[2][3],
      T[3][0],T[3][1],T[3][2],T[3][3]);

    this._pushUndo(b.id);
    b.group.updateMatrix();
    b.group.matrix.premultiply(M);
    b.group.matrix.decompose(b.group.position,b.group.quaternion,b.group.scale);
    this._refreshColorBounds();
    this.toast(`Aligned — fitness ${json.fitness.toFixed(3)}, RMSE ${json.rmse.toFixed(4)} m`);
    return json;
  }

  async solveMountOffset(icpVoxel=0.15) {
    const pair=this.halfClouds();
    if(!pair){ this.toast('No halves loaded — run Split Halves first'); return null; }
    const [a,b]=pair;
    this.toast('Solving mount offset…');
    try {
      const res=await fetch('/api/tools/solve-offset',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({a_id:a.id,b_id:b.id,icp_voxel:icpVoxel,
                             axis:this.sidebar.pipelineParams().axis})});
      const json=await res.json();
      if(json.error) throw new Error(json.error);
      return json;
    } catch(e){ this.toast('Solve failed: '+e.message); return null; }
  }

  // Push any view-side transforms into the stored points so a merge/save keeps
  // them. Clouds that were never moved are skipped — no pointless round-trip.
  async bakeCloudTransforms(ids) {
    const transforms=[];
    for(const id of ids){
      const c=this.clouds.find(c=>c.id===id); if(!c) continue;
      const m=this._netCloudMatrix(c);
      if(this._isIdentity(m)) continue;
      transforms.push({cloud_id:id, matrix:mat4Rows(m)});
    }
    if(!transforms.length) return true;

    const res=await fetch('/api/transform',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({transforms})});
    if(!res.ok) throw new Error(`HTTP ${res.status}`);
    const json=await res.json();
    if(json.error) throw new Error(json.error);

    this._undoStack.length=0;   // those undos point at coordinates that no longer exist
    for(const t of transforms) await this._reloadCloudData(t.cloud_id);
    return true;
  }

  async mergeHalves({voxel=0, save=true, name='halfmerge', keepHalves=false}={}) {
    const pair=this.halfClouds();
    if(!pair){ this.toast('No halves loaded — run Split Halves first'); return null; }
    const [a,b]=pair;
    this.toast('Merging halves…');
    try {
      await this.bakeCloudTransforms([a.id,b.id]);
      const res=await fetch('/api/merge',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({cloud_ids:[a.id,b.id],filename:name,voxel,save})});
      const json=await res.json();
      if(json.error) throw new Error(json.error);

      await this._addCloud(json.cloud.id,json.cloud.name,json.cloud.count);
      if(!keepHalves){ await this.removeCloud(a.id); await this.removeCloud(b.id); this.clearHalves(); }
      this._afterLoad();
      this.toast(`Merged — ${fmtN(json.cloud.count)} pts`);
      return json;
    } catch(e){ this.toast('Merge failed: '+e.message); return null; }
  }

  // Set per-cloud color override (mode: 'height'|'distance'|'solid'|null for global)
  setCloudColorMode(id, mode, rgbArr) {
    const c=this.clouds.find(c=>c.id===id); if(!c) return;
    c.colorOverride=mode;
    const u=c.mesh.material.uniforms;
    if(mode===null){
      // Revert to global color mode
      u.u_cmode.value=cmodeVal(this.colorMode);
      if(this.colorMode==='compare') u.u_scol.value.set(...CLOUD_RGB[c.cidx%CLOUD_RGB.length]);
      else if(this.colorMode==='white') u.u_scol.value.set(.85,.85,.85);
    } else if(mode==='height'){
      u.u_cmode.value=0;
    } else if(mode==='distance'){
      u.u_cmode.value=1;
    } else { // solid
      u.u_cmode.value=2;
      const rgb=rgbArr||c.solidRgb;
      c.solidRgb=[...rgb];
      u.u_scol.value.set(rgb[0],rgb[1],rgb[2]);
    }
  }

  // ── Transform Gizmo (rotation rings + axis lines) ────────────────

  _createGizmo() {
    const g = new THREE.Group();
    g.visible = false;
    this.scene.add(g);
    this.gizmo = g;
    this.gizmoHitMeshes = [];

    // Three rings: X=red (YZ plane), Y=green (XZ plane), Z=blue (XY plane)
    const rings = [
      {axis:'x', color:0xff3333, rx:0,          ry:Math.PI/2},
      {axis:'y', color:0x22dd55, rx:Math.PI/2,  ry:0},
      {axis:'z', color:0x3388ff, rx:0,          ry:0},
    ];

    rings.forEach(({axis,color,rx,ry})=>{
      // Visible ring (thin)
      const vGeo = new THREE.TorusGeometry(1,0.024,10,80);
      const vMat = new THREE.MeshBasicMaterial({color, depthTest:false, depthWrite:false, transparent:true, opacity:0.92});
      const vRing = new THREE.Mesh(vGeo, vMat);
      vRing.rotation.set(rx,ry,0);
      vRing.renderOrder = 999;
      g.add(vRing);

      // Hit ring (invisible, fatter tube for easier clicking)
      const hGeo = new THREE.TorusGeometry(1,0.12,6,40);
      const hMat = new THREE.MeshBasicMaterial({transparent:true,opacity:0,depthTest:false,side:THREE.DoubleSide});
      const hRing = new THREE.Mesh(hGeo, hMat);
      hRing.rotation.set(rx,ry,0);
      g.add(hRing);
      this.gizmoHitMeshes.push({mesh:hRing,axis,visRing:vRing,baseColor:color});
    });

    // Axis lines from centre outward
    const mkLine = (dir,color)=>{
      const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0,0,0),new THREE.Vector3(...dir)]);
      const mat = new THREE.LineBasicMaterial({color,depthTest:false,depthWrite:false,transparent:true,opacity:0.7});
      const l   = new THREE.Line(geo,mat);
      l.renderOrder=999; return l;
    };
    g.add(mkLine([1.45,0,0],0xff3333), mkLine([0,1.45,0],0x22dd55), mkLine([0,0,1.45],0x3388ff));

    // Small sphere tips at axis ends
    const tipGeo = new THREE.SphereGeometry(0.07,8,8);
    [[1.45,0,0,0xff3333],[0,1.45,0,0x22dd55],[0,0,1.45,0x3388ff]].forEach(([x,y,z,col])=>{
      const m = new THREE.Mesh(tipGeo.clone(),
        new THREE.MeshBasicMaterial({color:col,depthTest:false,depthWrite:false}));
      m.position.set(x,y,z); m.renderOrder=999; g.add(m);
    });

    // Faint wireframe sphere so rings look like they sit on a ball
    const sGeo = new THREE.SphereGeometry(1,18,10);
    const sMat = new THREE.MeshBasicMaterial({color:0x606060,wireframe:true,depthTest:false,depthWrite:false,transparent:true,opacity:0.06});
    const sph  = new THREE.Mesh(sGeo,sMat); sph.renderOrder=998; g.add(sph);
  }

  _showGizmo(worldPos) {
    if(!this.gizmo) this._createGizmo();
    this.gizmo.position.copy(worldPos);
    this.gizmo.visible=true;
  }

  _hideGizmo() {
    if(this.gizmo) this.gizmo.visible=false;
    this.gizmoAxis=null; this.gizmoHovered=null;
  }

  _updateGizmoScale() {
    if(!this.gizmo||!this.gizmo.visible) return;
    // Track grabbed cloud's current world position
    const c=this.clouds.find(c=>c.id===this.grabId);
    if(c) this.gizmo.position.copy(c.group.position.clone().applyMatrix4(this.scGroup.matrixWorld));
    // Keep gizmo a constant ~100px radius on screen regardless of camera distance
    const dist=this.camera.position.distanceTo(this.gizmo.position);
    const vpH=this.renderer.domElement.clientHeight||600;
    const scale=(100/vpH)*2*dist*Math.tan(THREE.MathUtils.degToRad(this.camera.fov)*0.5);
    this.gizmo.scale.setScalar(Math.max(0.001,scale));
  }

  _gizmoRaycast(mx,my) {
    if(!this.gizmo||!this.gizmo.visible) return null;
    const rect=this.renderer.domElement.getBoundingClientRect();
    const x=((mx-rect.left)/rect.width)*2-1;
    const y=-((my-rect.top)/rect.height)*2+1;
    this._raycaster.setFromCamera(new THREE.Vector2(x,y),this.camera);
    const hits=this._raycaster.intersectObjects(this.gizmoHitMeshes.map(r=>r.mesh),false);
    if(!hits.length) return null;
    return this.gizmoHitMeshes.find(r=>r.mesh===hits[0].object)?.axis??null;
  }

  _setGizmoHover(axis) {
    if(this.gizmoHovered===axis) return;
    this.gizmoHovered=axis;
    this.gizmoHitMeshes.forEach(r=>{
      const hot=r.axis===axis;
      r.visRing.material.opacity = hot ? 1.0 : 0.92;
      r.visRing.scale.setScalar( hot ? 1.06 : 1.0);
    });
  }

  _applyGizmoRotation(mx,my) {
    const c=this.clouds.find(c=>c.id===this.grabId); if(!c) return;
    const rect=this.renderer.domElement.getBoundingClientRect();
    // Project gizmo centre to screen for angle-based rotation
    const gs=this.gizmo.position.clone().project(this.camera);
    const cx=(gs.x+1)*rect.width/2+rect.left;
    const cy=(-gs.y+1)*rect.height/2+rect.top;
    const prevA=Math.atan2(this.lastMY-cy,this.lastMX-cx);
    const currA=Math.atan2(my-cy,mx-cx);
    let da=currA-prevA;
    if(da> Math.PI) da-=2*Math.PI;
    if(da<-Math.PI) da+=2*Math.PI;
    // World axis → scGroup local axis, then rotate cloud group
    const W={x:new THREE.Vector3(1,0,0),y:new THREE.Vector3(0,1,0),z:new THREE.Vector3(0,0,1)};
    const invSc=new THREE.Matrix4().copy(this.scGroup.matrixWorld).invert();
    const localAxis=W[this.gizmoAxis].clone().transformDirection(invSc).normalize();
    c.group.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(localAxis,da));
    this._refreshColorBounds();
  }

  // Grab mode — individual cloud transform
  setGrabCloud(id) {
    const entering=this.grabId!==id;
    this.grabId=entering?id:null;
    this.grabDragging=null;
    this.sidebar.setGrabHighlight(this.grabId);
    const canvas=document.getElementById('gl-canvas');
    if(this.grabId!==null){
      const c=this.clouds.find(c=>c.id===this.grabId);
      if(c){
        const wPos=c.group.position.clone().applyMatrix4(this.scGroup.matrixWorld);
        this._showGizmo(wPos);
      }
      canvas.style.cursor='move';
      this.toast('Grab: left-drag translate · drag rings to rotate · scroll raise/lower · Esc exit');
    } else {
      this._hideGizmo();
      canvas.style.cursor=this.camMode==='fps'?'grab':'default';
    }
  }

  resetCloudTransform(id) {
    const c=this.clouds.find(c=>c.id===id); if(!c) return;
    this._pushUndo(id);
    c.group.position.set(c.centroid.x,c.centroid.y,c.centroid.z);
    c.group.quaternion.set(0,0,0,1);
    this._refreshColorBounds();
    this.toast('Transform reset');
  }

  _pushUndo(id) {
    const c=this.clouds.find(x=>x.id===id); if(!c) return;
    this._undoStack.push({id, pos:c.group.position.clone(), quat:c.group.quaternion.clone()});
    if(this._undoStack.length>50) this._undoStack.shift();
  }

  _undoTransform() {
    if(!this._undoStack.length){ this.toast('Nothing to undo'); return; }
    const {id,pos,quat}=this._undoStack.pop();
    const c=this.clouds.find(x=>x.id===id);
    if(!c){ this.toast('Undo: cloud no longer exists'); return; }
    c.group.position.copy(pos);
    c.group.quaternion.copy(quat);
    if(this.grabId===id) this._showGizmo(c.group.position);
    this._refreshColorBounds();
    this.toast(`Undo — "${c.name}"`);
  }

  _applyGrabMove(dx,dy) {
    const c=this.clouds.find(c=>c.id===this.grabId); if(!c) return;

    // Camera screen-plane axes (col 0 = right, col 1 = up) in world space.
    // Using the full camera axes (no ground-plane projection) so the cloud tracks
    // the mouse correctly at any camera angle AND after any scene rotation.
    const camRight=new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld,0);
    const camUp   =new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld,1);

    // Convert to scGroup local space — essential when scene rotation has been applied,
    // since c.group.position lives in scGroup local space, not world space.
    const invSc=new THREE.Matrix4().copy(this.scGroup.matrixWorld).invert();
    camRight.transformDirection(invSc);
    camUp.transformDirection(invSc);

    // Scale proportional to camera-cloud distance (consistent at any zoom level)
    const cloudW=c.group.position.clone().applyMatrix4(this.scGroup.matrixWorld);
    const camW=new THREE.Vector3().setFromMatrixPosition(this.camera.matrixWorld);
    const scale=Math.max(0.1,cloudW.distanceTo(camW))*0.0012;

    c.group.position.addScaledVector(camRight,dx*scale);
    c.group.position.addScaledVector(camUp,-dy*scale);  // screen Y↓ = world up↑ inverted
    this._refreshColorBounds();
  }

  setPointSize(size) {
    this.pointSize=size;
    for(const c of this.clouds){ c.ptSize=size; c.mesh.material.uniforms.u_ps.value=size; }
    if(this.bagMesh) this.bagMesh.material.uniforms.u_ps.value=size;
  }

  setCloudPointSize(id, size) {
    const c=this.clouds.find(c=>c.id===id); if(!c) return;
    c.ptSize=size;
    c.mesh.material.uniforms.u_ps.value=size;
  }

  setCloudStride(id, stride) {
    const c=this.clouds.find(c=>c.id===id); if(!c) return;
    c.stride=stride;
    c.pts=strideSample(c.fullPts, stride);
    const ls=Math.max(stride, Math.ceil(c.fullPts.length/3/300000));
    c.lodPts=strideSample(c.fullPts, ls);
    if(!this._lodActive){
      c.mesh.geometry.setAttribute('position', new THREE.BufferAttribute(c.pts, 3));
      c.mesh.geometry.attributes.position.needsUpdate=true;
    }
    this.sidebar.updateCount(c.id, c.pts.length/3);
    this._updateStatus();
    this.tree?.refresh();
  }

  // ── Tools ───────────────────────────────────────────────────────

  async filterOutliers(id) {
    this.toast('Filtering outliers…');
    const res  = await fetch('/api/filter',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cloud_id:id})});
    const json = await res.json();
    if(json.error){this.toast('Error: '+json.error); return;}
    const c=this.clouds.find(c=>c.id===id); if(!c) return;
    const r=await fetch(`/api/data/${id}`);
    c.fullPts=new Float32Array(await r.arrayBuffer());
    c.count=c.fullPts.length/3;
    c.bounds=bounds(c.fullPts);
    const u=c.mesh.material.uniforms;
    u.u_zlo.value=c.bounds.zlo; u.u_zhi.value=c.bounds.zhi;
    u.u_dlo.value=c.bounds.dlo; u.u_dhi.value=c.bounds.dhi;
    c.pts=strideSample(c.fullPts,this.displayStride);
    c.lodPts=strideSample(c.fullPts,Math.max(this.displayStride,Math.ceil(c.count/300000)));
    c.mesh.geometry.setAttribute('position',new THREE.BufferAttribute(c.pts,3));
    c.mesh.geometry.attributes.position.needsUpdate=true;
    this.sidebar.updateCount(id,c.pts.length/3);
    this._updateStatus();
    this.tree?.refresh();
    this.toast(`Filtered → ${fmtN(c.pts.length/3)} pts`);
  }

  async runICP() {
    if(this.clouds.length<2){this.toast('Need 2+ clouds'); return;}
    this.toast('Running ICP…');
    const src=this.clouds[1].id, tgt=this.clouds[0].id;
    const res  = await fetch('/api/icp',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({src_id:src,tgt_id:tgt})});
    const json = await res.json();
    if(json.error){this.toast('ICP error: '+json.error); return;}
    const c=this.clouds.find(c=>c.id===src); if(!c) return;
    const r=await fetch(`/api/data/${src}`);
    c.fullPts=new Float32Array(await r.arrayBuffer());
    c.count=c.fullPts.length/3;
    c.bounds=bounds(c.fullPts);
    const u=c.mesh.material.uniforms;
    u.u_zlo.value=c.bounds.zlo; u.u_zhi.value=c.bounds.zhi;
    u.u_dlo.value=c.bounds.dlo; u.u_dhi.value=c.bounds.dhi;
    c.pts=strideSample(c.fullPts,this.displayStride);
    c.lodPts=strideSample(c.fullPts,Math.max(this.displayStride,Math.ceil(c.count/300000)));
    c.mesh.geometry.setAttribute('position',new THREE.BufferAttribute(c.pts,3));
    c.mesh.geometry.attributes.position.needsUpdate=true;
    this.toast(`ICP done  fitness=${json.fitness.toFixed(3)}  RMSE=${json.rmse.toFixed(4)}m`);
  }

  async savePCD(id,name) {
    const res  = await fetch('/api/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cloud_id:id,filename:name})});
    const json = await res.json();
    if(json.error){this.toast('Error: '+json.error); return;}
    this.toast('Saved → '+json.path);
  }

  // ── Origin plane (pick 3 points → that plane becomes Z=0) ────────
  //
  // Picking is a CPU ray-vs-points sweep over the displayed buffers rather than
  // THREE's Raycaster, which allocates an intersection object per candidate and
  // chokes on millions of points. One pass, no allocations, ~20 ms at 5 M pts.

  startOriginPlanePick() {
    if (!this.clouds.length) { this.toast('Load a cloud first'); return; }
    if (this.grabId !== null) this.setGrabCloud(this.grabId);   // leave grab mode
    this.pickMode = 'origin';
    this.pickPts  = [];
    this._clearPickMarkers();
    this._syncPickStatus();
    this.toast('Origin plane: click 3 points on the surface · Backspace undo · Esc cancel');
  }

  cancelOriginPlanePick(msg = 'Origin plane cancelled') {
    if (!this.pickMode) return;
    this.pickMode = null;
    this.pickPts  = [];
    this._clearPickMarkers();
    this.sidebar.setOriginStatus('');
    if (msg) this.toast(msg);
  }

  _syncPickStatus() {
    this.sidebar.setOriginStatus(
      `Click 3 points on the plane — ${this.pickPts.length} / 3 · Esc cancels`);
  }

  /** Nearest visible cloud point under (mx,my), in world space. Null if none. */
  _pickPoint(mx, my) {
    // The click lands between frames, so bring the camera matrix up to date
    // rather than casting from wherever it was when the last frame rendered.
    this.camera.updateMatrixWorld();
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc  = new THREE.Vector2(((mx-rect.left)/rect.width)*2-1,
                                   -((my-rect.top)/rect.height)*2+1);
    this._raycaster.setFromCamera(ndc, this.camera);

    // Points within ~9 px of the click count as hits; that radius grows with
    // distance along the ray, so k*t is the world-space tolerance at depth t.
    const vpH = rect.height || 600;
    const k   = (9/vpH) * 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov)*0.5);

    const localRay = new THREE.Ray();
    const inv      = new THREE.Matrix4();
    let bestT = Infinity, bestCloud = null, bx=0, by=0, bz=0;

    for (const c of this.clouds) {
      if (!c.visible) continue;
      c.mesh.updateWorldMatrix(true, false);
      inv.copy(c.mesh.matrixWorld).invert();
      localRay.copy(this._raycaster.ray).applyMatrix4(inv);
      const o = localRay.origin, d = localRay.direction;
      const pts = c.pts;
      for (let i = 0; i < pts.length; i += 3) {
        const vx = pts[i]-o.x, vy = pts[i+1]-o.y, vz = pts[i+2]-o.z;
        const t  = vx*d.x + vy*d.y + vz*d.z;
        if (t <= 0 || t >= bestT) continue;          // behind camera, or already beaten
        const px = vx - d.x*t, py = vy - d.y*t, pz = vz - d.z*t;
        const rad = k*t;
        if (px*px + py*py + pz*pz > rad*rad) continue;
        bestT = t; bestCloud = c; bx = pts[i]; by = pts[i+1]; bz = pts[i+2];
      }
    }
    if (!bestCloud) return null;
    return new THREE.Vector3(bx, by, bz).applyMatrix4(bestCloud.mesh.matrixWorld);
  }

  _addPickMarker(worldPos) {
    const m = new THREE.Mesh(
      new THREE.SphereGeometry(1, 12, 10),
      new THREE.MeshBasicMaterial({color:0xe8ff00, depthTest:false, depthWrite:false}));
    m.position.copy(worldPos);
    m.renderOrder = 999;
    this.scene.add(m);
    this.pickMarkers.push(m);
  }

  _clearPickMarkers() {
    for (const m of this.pickMarkers) {
      this.scene.remove(m); m.geometry.dispose(); m.material.dispose();
    }
    this.pickMarkers = [];
  }

  // Constant ~7 px on screen whatever the zoom, same trick as the gizmo
  _updatePickMarkerScale() {
    if (!this.pickMarkers.length) return;
    const vpH = this.renderer.domElement.clientHeight || 600;
    const k   = (7/vpH) * 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov)*0.5);
    for (const m of this.pickMarkers) {
      m.scale.setScalar(Math.max(1e-4, k * this.camera.position.distanceTo(m.position)));
    }
  }

  async _applyOriginPlane() {
    // Work in scGroup-local space: scene rotation stays a view-only convenience
    // and does not get baked into the saved coordinates.
    const invSc = new THREE.Matrix4().copy(this.scGroup.matrixWorld).invert();
    const [a, b, c] = this.pickPts.map(p => p.clone().applyMatrix4(invSc));

    const e1 = new THREE.Vector3().subVectors(b, a);
    const e2 = new THREE.Vector3().subVectors(c, a);
    const n  = new THREE.Vector3().crossVectors(e1, e2);
    if (n.lengthSq() < 1e-12) {
      this.cancelOriginPlanePick('Those 3 points are collinear — pick points spread across the plane');
      return;
    }
    n.normalize();

    // Point the normal at the camera, so the surface you picked becomes +Z up
    const camLocal = this.camera.position.clone().applyMatrix4(invSc);
    if (n.dot(camLocal.sub(a)) < 0) n.negate();

    // In-plane X from the first edge; Y completes a right-handed frame
    const xAxis = e1.clone().addScaledVector(n, -e1.dot(n));
    if (xAxis.lengthSq() < 1e-12) {
      this.cancelOriginPlanePick('Degenerate plane — pick 3 points further apart');
      return;
    }
    xAxis.normalize();
    const yAxis = new THREE.Vector3().crossVectors(n, xAxis).normalize();

    // p' = R (p - a):  rows of R are the new basis vectors
    const R = new THREE.Matrix4().set(
      xAxis.x, xAxis.y, xAxis.z, 0,
      yAxis.x, yAxis.y, yAxis.z, 0,
      n.x,     n.y,     n.z,     0,
      0,       0,       0,       1);
    const P = R.multiply(new THREE.Matrix4().makeTranslation(-a.x, -a.y, -a.z));

    // Per cloud: data coords → scene-local (bakes any grab transform) → plane frame
    const transforms = this.clouds.map(cl => {
      cl.mesh.updateWorldMatrix(true, false);
      const local = new THREE.Matrix4().multiplyMatrices(invSc, cl.mesh.matrixWorld);
      return {cloud_id: cl.id,
              matrix:   mat4Rows(new THREE.Matrix4().multiplyMatrices(P, local))};
    });

    // Picks and markers stay put until the server confirms — a failed request
    // must not cost you three clicks.
    this.pickMode = null;
    this.sidebar.setOriginStatus('Applying…');
    this.toast('Applying origin plane…');

    try {
      const res = await fetch('/api/transform', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({transforms})
      });
      if (!res.ok) {
        // A stale server has no /api/transform, so the catch-all static route
        // answers the POST with an HTML error page rather than JSON.
        throw new Error(res.status===404||res.status===405
          ? 'this server predates the origin-plane tool — restart run.py'
          : `HTTP ${res.status} ${res.statusText}`);
      }
      const json = await res.json();
      if (json.error) throw new Error(json.error);
    } catch (e) {
      this.pickMode = 'origin';           // keep the 3 picks; next click retries
      this.sidebar.setOriginStatus(`Failed — click anywhere to retry · Esc cancels`);
      this.toast('Origin plane failed: ' + e.message);
      return;
    }
    this._clearPickMarkers();

    // Transforms are now baked into the stored data — earlier grab undos would
    // re-apply on top of coordinates that no longer exist.
    this._undoStack.length = 0;
    for (const cl of [...this.clouds]) {
      this.removeMeshForCloud(cl.id);   // surface mesh is in the old frame
      await this._reloadCloudData(cl.id);
    }
    this.pickPts = [];
    this.sidebar.setOriginStatus('');
    this._updateStatus();
    this.resetCamera();
    this.toast('Origin plane set — picked surface is now Z = 0');
  }

  /** Re-pull a cloud's points after a server-side edit and reset its group transform. */
  async _reloadCloudData(id) {
    const c = this.clouds.find(c => c.id === id); if (!c) return;
    const res = await fetch(`/api/data/${id}?max_pts=${this._loadBudget(c.fullCount ?? c.count)}`);
    c.fullPts = new Float32Array(await res.arrayBuffer());
    c.fullCount = parseInt(res.headers.get('X-Full-Count') || '0') || c.fullCount || c.count;
    c.count   = c.fullPts.length / 3;
    c.bounds  = bounds(c.fullPts);

    let cx=0, cy=0, cz=0;
    for (let i=0; i<c.fullPts.length; i+=3){ cx+=c.fullPts[i]; cy+=c.fullPts[i+1]; cz+=c.fullPts[i+2]; }
    if (c.count > 0) { cx/=c.count; cy/=c.count; cz/=c.count; }
    c.centroid = {x:cx, y:cy, z:cz};
    c.mesh.position.set(-cx, -cy, -cz);
    c.group.position.set(cx, cy, cz);
    c.group.quaternion.set(0,0,0,1);

    const u = c.mesh.material.uniforms;
    u.u_zlo.value=c.bounds.zlo; u.u_zhi.value=c.bounds.zhi;
    u.u_dlo.value=c.bounds.dlo; u.u_dhi.value=c.bounds.dhi;
    this._refreshColorBounds();

    c.pts    = strideSample(c.fullPts, c.stride);
    c.lodPts = strideSample(c.fullPts, Math.max(c.stride, Math.ceil(c.count/300000)));
    c.mesh.geometry.setAttribute('position', new THREE.BufferAttribute(c.pts, 3));
    c.mesh.geometry.attributes.position.needsUpdate = true;
    this.sidebar.updateCount(id, c.pts.length/3);
    this.tree?.refresh();
  }

  // ── Surface mesh ─────────────────────────────────────────────────

  async buildMesh(cloudId) {
    const c = this.clouds.find(c=>c.id===cloudId);
    if (!c) { this.toast('Select a cloud first'); return; }

    const depth = parseInt(document.getElementById('sl-mesh-depth').value) || 9;
    const vox   = parseFloat(document.getElementById('inp-mesh-vox').value) || 0.04;

    this.toast(`Building mesh (depth ${depth}) — may take 20–60 s…`);
    document.getElementById('btn-build-mesh').disabled = true;

    let res;
    try {
      res = await fetch('/api/mesh', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({cloud_id:cloudId, depth, vox})
      });
    } catch(e) {
      this.toast('Mesh error: '+e); document.getElementById('btn-build-mesh').disabled=false; return;
    }

    document.getElementById('btn-build-mesh').disabled = false;

    if (!res.ok) {
      const err = await res.json().catch(()=>({error:res.statusText}));
      this.toast('Mesh error: '+(err.error||res.statusText)); return;
    }

    const meshId = parseInt(res.headers.get('X-Mesh-Id'));
    const nVerts = parseInt(res.headers.get('X-Vert-Count'));
    const nTris  = parseInt(res.headers.get('X-Tri-Count'));
    const buf    = await res.arrayBuffer();

    const vertsOff = 8;
    const trisOff  = 8 + nVerts * 3 * 4;
    const verts = new Float32Array(buf.slice(vertsOff, trisOff));
    const tris  = new Uint32Array(buf.slice(trisOff));

    this.removeMeshForCloud(cloudId);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    geo.setIndex(new THREE.BufferAttribute(tris, 1));
    geo.computeVertexNormals();

    const mat = new THREE.MeshPhongMaterial({
      color:0xc8d0d8, specular:0x224466, shininess:25,
      transparent:true, opacity:0.72,
      side:THREE.DoubleSide,
    });
    const meshObj = new THREE.Mesh(geo, mat);
    const {x:cx,y:cy,z:cz} = c.centroid;
    meshObj.position.set(-cx,-cy,-cz);  // same offset as the point cloud mesh
    c.group.add(meshObj);

    // Wireframe overlay (hidden by default)
    const wireMat = new THREE.MeshBasicMaterial({color:0x88aacc, wireframe:true, transparent:true, opacity:0.25});
    const wireObj = new THREE.Mesh(geo, wireMat);
    wireObj.position.set(-cx,-cy,-cz);
    wireObj.visible = false;
    c.group.add(wireObj);

    this.meshes[cloudId] = {meshObj, wireObj, meshId, mat, wireMat};
    this.toast(`Mesh: ${nVerts.toLocaleString()} verts · ${nTris.toLocaleString()} triangles`);
    this.sidebar.onMeshBuilt(cloudId, nVerts, nTris);
    this.tree?.refresh();
  }

  removeMeshForCloud(cloudId) {
    const entry = this.meshes[cloudId];
    if (!entry) return;
    const c = this.clouds.find(c=>c.id===cloudId);
    if (c) {
      c.group.remove(entry.meshObj);
      c.group.remove(entry.wireObj);
    }
    entry.meshObj.geometry.dispose();
    entry.mat.dispose(); entry.wireMat.dispose();
    delete this.meshes[cloudId];
    fetch(`/api/mesh/${entry.meshId}/remove`, {method:'POST'}).catch(()=>{});
    this.sidebar.onMeshRemoved(cloudId);
    this.tree?.refresh();
  }

  setMeshOpacity(cloudId, opacity) {
    const e = this.meshes[cloudId]; if (!e) return;
    e.mat.opacity = opacity;
  }

  setMeshWireframe(cloudId, on) {
    const e = this.meshes[cloudId]; if (!e) return;
    e.wireObj.visible = on;
  }

  exportMesh(cloudId, fmt='obj') {
    const e = this.meshes[cloudId]; if (!e) return;
    const a = document.createElement('a');
    a.href = `/api/mesh/${e.meshId}/export?fmt=${fmt}`;
    a.download = `mesh.${fmt}`;
    a.click();
  }

  setDisplayStride(stride) {
    this.displayStride = stride;
    for (const c of this.clouds) {
      c.stride = stride;
      c.pts = strideSample(c.fullPts, stride);
      // Also refresh lodPts now that display stride changed
      const ls = Math.max(stride, Math.ceil(c.fullPts.length/3/300000));
      c.lodPts = strideSample(c.fullPts, ls);
      if (!this._lodActive) {
        c.mesh.geometry.setAttribute('position', new THREE.BufferAttribute(c.pts, 3));
        c.mesh.geometry.attributes.position.needsUpdate = true;
      }
      this.sidebar.updateCount(c.id, c.pts.length / 3);
    }
    this._updateStatus();
    this.tree?.refresh();
  }

  _applyLOD(on) {
    this._lodActive = on;
    for (const c of this.clouds) {
      const pts = on && c.lodPts.length < c.pts.length ? c.lodPts : c.pts;
      c.mesh.geometry.setAttribute('position', new THREE.BufferAttribute(pts, 3));
      c.mesh.geometry.attributes.position.needsUpdate = true;
    }
  }

  async mergeClouds(name) {
    const ids=this.clouds.map(c=>c.id);
    const res  = await fetch('/api/merge',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cloud_ids:ids,filename:name})});
    const json = await res.json();
    if(json.error){this.toast('Error: '+json.error); return;}
    for(const c of [...this.clouds]){c.group.remove(c.mesh);c.mesh.geometry.dispose();c.mesh.material.dispose();this.scGroup.remove(c.group);}
    this.clouds=[]; this.sidebar.clearList();
    await this._addCloud(json.cloud.id,json.cloud.name,json.cloud.count);
    this._afterLoad();
    this.toast('Merged → '+json.path);
  }

  // ── Bag Probe ───────────────────────────────────────────────────

  async openBag(path, durationS) {
    this.toast('Loading bag — this may take a moment…');
    try {
      const res  = await fetch('/api/bag/open', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({path, duration_s: durationS || null})
      });
      const json = await res.json();
      if (json.error) { this.toast('Bag error: ' + json.error); return; }

      this.bagLoaded = true;
      this.bagTotal  = json.n_frames;
      this.bagN      = 0;
      this.bagBuf    = null;
      this.bagCamSet = false;   // frame the camera on this bag's first frame only
      this.toast(`Bag loaded: ${json.n_frames} frames`);

      // Fetch default params from server (reads pandar_deskew.py constants)
      const pr = await fetch('/api/bag/params');
      if (pr.ok) {
        const p = await pr.json();
        this.bagParams = {axis: p.axis, invert: p.invert,
                          offset_deg: p.offset_deg, toff_ms: p.toff_ms};
      }
      this.sidebar.onBagLoaded(this.bagTotal, this.bagParams);
      await this.loadBagFrame(0);
    } catch(e) {
      this.toast('Bag error: ' + e.message);
    }
  }

  async loadBagFrame(n) {
    if (!this.bagLoaded) return;
    this.bagN = Math.max(0, Math.min(n, this.bagTotal - 1));
    const p   = this.bagParams;
    const qs  = new URLSearchParams({
      n: this.bagN, axis: p.axis, invert: p.invert,
      offset_deg: p.offset_deg, toff_ms: p.toff_ms, raw: this.bagRaw,
    });
    this.sidebar.setBagNav(this.bagN, this.bagTotal);
    try {
      const res      = await fetch('/api/bag/frame?' + qs);
      const statsHdr = res.headers.get('X-Stats');
      const stats    = statsHdr ? JSON.parse(statsHdr) : {};
      const buf      = await res.arrayBuffer();
      const pts      = new Float32Array(buf);

      if (this.bagAccum && this.bagBuf !== null && this.bagBuf.length > 0) {
        const combined = new Float32Array(this.bagBuf.length + pts.length);
        combined.set(this.bagBuf); combined.set(pts, this.bagBuf.length);
        this.bagBuf = combined;
      } else {
        this.bagBuf = pts;
      }

      this._setBagCloud(this.bagBuf);
      this.sidebar.updateBagStats(stats, this.bagN, this.bagTotal,
                                  this.bagBuf.length / 3);
      this.tree?.refresh();
    } catch(e) {
      this.toast('Frame error: ' + e.message);
    }
  }

  _setBagCloud(pts) {
    if (this.bagMesh) {
      this.scGroup.remove(this.bagMesh);
      this.bagMesh.geometry.dispose();
      this.bagMesh.material.dispose();
      this.bagMesh = null;
    }
    if (!pts || pts.length === 0) return;

    const b   = bounds(pts);
    this.bagBounds = b;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pts, 3));
    const mat = new THREE.ShaderMaterial({
      uniforms:{
        u_ps:   {value: this.pointSize},
        u_cmode:{value: cmodeVal(this.colorMode)},
        u_scol: {value: new THREE.Vector3(0.85, 0.85, 0.85)},
        u_zlo:  {value: b.zlo}, u_zhi:{value: b.zhi},
        u_dlo:  {value: b.dlo}, u_dhi:{value: b.dhi},
      },
      vertexShader: POINT_VERT, fragmentShader: POINT_FRAG,
      transparent:false, depthTest:true, depthWrite:true,
    });
    this.bagMesh = new THREE.Points(geo, mat);
    this.bagMesh.visible = this.bagVisible;   // survive the per-frame rebuild
    this.scGroup.add(this.bagMesh);
    this._refreshColorBounds();

    if (!this.clouds.length) {
      document.getElementById('drop-zone').classList.add('hidden');
      // Frame the camera on the first frame of a bag only — stepping through
      // frames afterwards keeps whatever viewpoint the user has set up.
      let cx=0, cy=0, cz=0, n=pts.length/3;
      for(let i=0;i<pts.length;i+=3){cx+=pts[i];cy+=pts[i+1];cz+=pts[i+2];}
      if(n>0 && !this.bagCamSet){
        const v=new THREE.Vector3(cx/n,cy/n,cz/n).applyMatrix4(this.scMat);
        this.camPos.copy(v); this.yaw=0; this.pitch=0;
        this.pivot.copy(v); this.oRadius=10;
        this.bagCamSet = true;
      }
    }
  }

  toggleBagRaw() {
    this.bagRaw = !this.bagRaw;
    if (this.bagLoaded) { this.bagBuf = null; this.loadBagFrame(this.bagN); }
    return this.bagRaw;
  }

  toggleBagAccum() {
    this.bagAccum = !this.bagAccum;
    if (!this.bagAccum) this.bagBuf = null;
    return this.bagAccum;
  }

  // Drop the bag probe out of the scene entirely — the model tree's remove
  // button, as distinct from Clear (which only empties the accumulation buffer).
  // The bag stays open server-side, so reopening the same path is cheap.
  unloadBag() {
    this._setBagCloud(null);
    this.bagLoaded = false;
    this.bagBuf    = null;
    this.bagAccum  = false;
    this.bagTotal  = 0;
    this.bagN      = 0;
    this.bagCamSet = false;
    this.sidebar.onBagUnloaded();
    this.tree?.refresh();
    this._updateStatus();
    this.toast('Bag frame unloaded');
  }

  clearBagAccum() {
    this.bagBuf  = null;
    this.bagAccum = false;
    if (this.bagLoaded) this.loadBagFrame(this.bagN);
    else this.tree?.refresh();
  }

  // ── Events ──────────────────────────────────────────────────────

  _initEvents() {
    const canvas=document.getElementById('gl-canvas');
    const vp=document.getElementById('viewport');

    document.addEventListener('mousemove', e=>{
      // Grab mode — transform individual cloud instead of camera
      if(this.grabDragging && this.grabId!==null){
        if(this.grabDragging==='gizmo'&&this.gizmoAxis){
          this._applyGizmoRotation(e.clientX,e.clientY);
        } else if(this.grabDragging==='translate'){
          this._applyGrabMove(e.clientX-this.lastMX, e.clientY-this.lastMY);
        }
        this.lastMX=e.clientX; this.lastMY=e.clientY;
        return;
      }
      // Gizmo hover highlighting when not dragging
      if(this.grabId!==null&&!this.grabDragging){
        const axis=this._gizmoRaycast(e.clientX,e.clientY);
        this._setGizmoHover(axis);
        document.getElementById('gl-canvas').style.cursor=axis?'pointer':'move';
        this.lastMX=e.clientX; this.lastMY=e.clientY;
        return;
      }
      if(this.camMode==='fps'&&this.fpsDrag){
        this.yaw  -=e.movementX*.002;
        this.pitch -=e.movementY*.002;
        this.pitch  =Math.max(-Math.PI/2+.01,Math.min(Math.PI/2-.01,this.pitch));
        return;
      }
      const dx=e.clientX-this.lastMX, dy=e.clientY-this.lastMY;
      this.lastMX=e.clientX; this.lastMY=e.clientY;
      if(this.oDrag){
        this.oTheta-=dx*.006;
        this.oPhi=Math.max(.01,Math.min(Math.PI-.01,this.oPhi+dy*.006));
      } else if(this.oPan){
        const fwd=new THREE.Vector3(); this.camera.getWorldDirection(fwd);
        const right=new THREE.Vector3().crossVectors(new THREE.Vector3(0,0,1),fwd).normalize().negate();
        const spd=this.oRadius*.001;
        this.pivot.addScaledVector(right,dx*spd); this.pivot.z-=dy*spd;
      }
    });

    vp.addEventListener('mousedown',e=>{
      this.lastMX=e.clientX; this.lastMY=e.clientY;
      this._downX=e.clientX; this._downY=e.clientY;
      // Grab mode intercepts ALL mouse drags on the viewport
      if(this.grabId!==null){
        const axis=this._gizmoRaycast(e.clientX,e.clientY);
        if(axis){
          this._pushUndo(this.grabId);  // snapshot before rotation
          this.gizmoAxis=axis;
          this.grabDragging='gizmo';
        } else if(e.button===0){
          this._pushUndo(this.grabId);  // snapshot before translate
          this.grabDragging='translate';
        }
        e.preventDefault();
        return;
      }
      if(this.camMode==='fps'&&e.button===0){
        this.fpsDrag=true; canvas.style.cursor='grabbing';
      } else if(this.camMode==='orbit'){
        if(e.button===0) this.oDrag=true;
        if(e.button===1||e.button===2) this.oPan=true;
      }
    });
    window.addEventListener('mouseup',()=>{
      this.grabDragging=null;
      this.gizmoAxis=null;
      this.oDrag=false; this.oPan=false; this.fpsDrag=false;
      if(this.grabId!==null) canvas.style.cursor='move';
      else if(this.camMode==='fps') canvas.style.cursor='grab';
    });
    vp.addEventListener('contextmenu',e=>e.preventDefault());

    // Point picking — a click, not a drag, so the camera still works while picking
    vp.addEventListener('click',e=>{
      if(!this.pickMode) return;
      if(Math.abs(e.clientX-this._downX)>4||Math.abs(e.clientY-this._downY)>4) return;
      // Already have 3 and still in pick mode ⇒ the last apply failed; retry it
      if(this.pickPts.length>=3){ this._applyOriginPlane(); return; }
      const hit=this._pickPoint(e.clientX,e.clientY);
      if(!hit){ this.toast('No point under the cursor — click directly on the cloud'); return; }
      this.pickPts.push(hit);
      this._addPickMarker(hit);
      this._syncPickStatus();
      if(this.pickPts.length===3) this._applyOriginPlane();
    });

    vp.addEventListener('wheel',e=>{
      e.preventDefault();
      if(this.grabId!==null){
        // Push undo once at the start of each scroll burst (resets after 600ms idle)
        if(!this._wheelUndoPushed){ this._pushUndo(this.grabId); this._wheelUndoPushed=true; }
        clearTimeout(this._wheelUndoTimer);
        this._wheelUndoTimer=setTimeout(()=>{ this._wheelUndoPushed=false; },600);
        const c=this.clouds.find(c=>c.id===this.grabId);
        if(c){
          const cloudW=c.group.position.clone().applyMatrix4(this.scGroup.matrixWorld);
          const camW=new THREE.Vector3().setFromMatrixPosition(this.camera.matrixWorld);
          const step=Math.max(0.01,cloudW.distanceTo(camW))*0.008;
          c.group.position.z+=(e.deltaY<0?1:-1)*step;
          this._refreshColorBounds();
        }
        return;
      }
      if(this.camMode==='orbit'){
        this.oRadius=Math.max(.5,this.oRadius*(e.deltaY>0?1.12:.89));
      } else {
        this.speed=Math.max(.01,Math.min(10,this.speed*(e.deltaY>0?.8:1.2)));
        this._updateStatus();
      }
      // Signal LOD system that the camera is moving via scroll
      this._wheelActive=true;
      clearTimeout(this._wheelTimer);
      this._wheelTimer=setTimeout(()=>{ this._wheelActive=false; },300);
    },{passive:false});

    window.addEventListener('keydown',e=>{this.keys[e.code]=true; this._onKey(e);});
    window.addEventListener('keyup',  e=>{this.keys[e.code]=false;});

    // Drag-and-drop
    vp.addEventListener('dragover',e=>{
      e.preventDefault();
      const dz=document.getElementById('drop-zone');
      dz.classList.remove('hidden'); dz.classList.add('over');
    });
    vp.addEventListener('dragleave',()=>{
      const dz=document.getElementById('drop-zone');
      dz.classList.remove('over');
      if(this.clouds.length) dz.classList.add('hidden');
    });
    vp.addEventListener('drop',e=>{
      e.preventDefault();
      const dz=document.getElementById('drop-zone');
      dz.classList.remove('over');
      this._dropFiles([...e.dataTransfer.files]);
    });

    const fi=document.getElementById('file-input');
    fi.addEventListener('change',()=>{this._dropFiles([...fi.files]);fi.value='';});
    document.getElementById('btn-browse').addEventListener('click',()=>this._browseClouds(fi));
    document.getElementById('btn-add').addEventListener('click',()=>this._browseClouds(fi));

    document.getElementById('btn-mode-fps').addEventListener('click',()=>this.setCamMode('fps'));
    document.getElementById('btn-mode-orbit').addEventListener('click',()=>this.setCamMode('orbit'));
    document.getElementById('btn-help').addEventListener('click',()=>this.toggleHelp());
    document.getElementById('btn-close-help').addEventListener('click',()=>this.toggleHelp());
    document.getElementById('btn-theme').addEventListener('click',()=>this.toggleTheme());
    document.getElementById('btn-lod').addEventListener('click',()=>this.setLodEnabled(!this.lodEnabled));
    document.getElementById('btn-hide-cursor').addEventListener('click',()=>this.toggleCursorHide());
  }

  // How much of a cloud to download when it is loaded. Applies to the next
  // load — clouds already in the viewer keep the density they arrived with.
  setLoadPct(pct) {
    this.loadPct = Math.max(1, Math.min(100, Math.round(pct)));
  }

  setLodEnabled(on) {
    this.lodEnabled = on;
    document.getElementById('btn-lod')?.classList.toggle('active', on);
    // Turning it off mid-flight must restore density now, not whenever the
    // camera next comes to rest — the idle timer only runs while LOD is live.
    clearTimeout(this._lodTimer);
    this._camMoving = false;
    if (!on && this._lodActive) this._applyLOD(false);
    try { localStorage.setItem('pcv-lod', on ? '1' : '0'); } catch(_) {}
    this.toast(on ? 'Motion LOD: ON' : 'Motion LOD: OFF — full density while flying');
  }

  toggleCursorHide() {
    this._cursorHidden = !this._cursorHidden;
    const canvas = document.getElementById('gl-canvas');
    const btn    = document.getElementById('btn-hide-cursor');
    if (this._cursorHidden) {
      document.body.style.cursor = 'none';
      canvas.style.cursor = 'none';
      btn.classList.add('active');
    } else {
      document.body.style.cursor = '';
      canvas.style.cursor = this.camMode === 'fps' ? 'grab' : 'default';
      btn.classList.remove('active');
    }
  }

  _applyTheme(light) {
    document.body.classList.toggle('light', light);
    const btn = document.getElementById('btn-theme');
    if (btn) btn.textContent = light ? '☾' : '☀';
    this.renderer.setClearColor(light ? 0xe9edee : 0x08090a);
  }

  toggleTheme() {
    const light = !document.body.classList.contains('light');
    this._applyTheme(light);
    try { localStorage.setItem('pcv-theme', light ? 'light' : 'dark'); } catch(_){}
  }

  // Native dialog -> the server reads the files by path, so a multi-GB cloud is
  // never uploaded through the page. Falls back to the browser's picker when no
  // native dialog is available.
  async _browseClouds(fi) {
    let json = null;
    try { json = await (await fetch('/api/browse/cloud')).json(); } catch(_) {}
    if (!json || json.error) { fi.click(); return; }
    if (!json.paths?.length) { this.toast('No file selected'); return; }
    await this.loadPaths(json.paths);
  }

  async _dropFiles(files) {
    this.toast(`Uploading ${files.length} file(s)…`);
    for(const f of files) await this.uploadFile(f);
    this._afterLoad();
  }

  setCamMode(mode) {
    this.camMode=mode; this.fpsDrag=false; this.oDrag=false; this.oPan=false;
    if(mode==='orbit') this.pivot.copy(this.camPos);
    const canvas=document.getElementById('gl-canvas');
    if(!this._cursorHidden) canvas.style.cursor=mode==='fps'?'grab':'default';
    document.getElementById('btn-mode-fps').classList.toggle('active',  mode==='fps');
    document.getElementById('btn-mode-orbit').classList.toggle('active',mode==='orbit');
    this.toast(mode==='fps'?'FPS — drag to look, WASD to move':'Orbit — drag to rotate, right-drag to pan');
  }

  toggleHelp() {
    const h=document.getElementById('help-overlay');
    h.style.display=h.style.display==='none'?'flex':'none';
  }

  _onKey(e) {
    if(['INPUT','TEXTAREA'].includes(document.activeElement.tagName)&&
       document.activeElement.type!=='range') return;
    switch(e.code){
      case 'Escape':
        if(this.pickMode){ this.cancelOriginPlanePick(); break; }
        if(this.grabId!==null){
          this.grabId=null; this.grabDragging=null; this.gizmoAxis=null;
          this.sidebar.setGrabHighlight(null);
          this._hideGizmo();
          document.getElementById('gl-canvas').style.cursor=this.camMode==='fps'?'grab':'default';
          this.toast('Grab mode exited');
        }
        break;
      case 'Backspace':
        if(this.pickMode&&this.pickPts.length){
          e.preventDefault();
          this.pickPts.pop();
          const m=this.pickMarkers.pop();
          if(m){ this.scene.remove(m); m.geometry.dispose(); m.material.dispose(); }
          this._syncPickStatus();
        } break;
      case 'KeyO': case 'KeyF': this.setCamMode(this.camMode==='fps'?'orbit':'fps'); break;
      case 'KeyR': this.resetCamera(); break;
      case 'KeyC': {
        const modes=['height','distance','white','compare'];
        this.setColorMode(modes[(modes.indexOf(this.colorMode)+1)%modes.length]);
        this.sidebar.setColorMode(this.colorMode);
        this.toast('Color: '+this.colorMode); break;
      }
      case 'KeyL': this.setLodEnabled(!this.lodEnabled); break;
      case 'KeyE':
        this.edlEnabled=!this.edlEnabled;
        document.getElementById('cb-edl').checked=this.edlEnabled;
        this.toast('EDL: '+(this.edlEnabled?'ON':'OFF')); break;
      case 'KeyH': this.toggleHelp(); break;
      case 'KeyX':
        if(this.clouds.length){const id=this.sidebar.selId??this.clouds[0].id; this.filterOutliers(id);} break;
      case 'Equal': case 'NumpadAdd':
        this.setPointSize(Math.min(20,this.pointSize+(this.pointSize<2?.5:1)));
        this.sidebar.setPS(this.pointSize); break;
      case 'Minus': case 'NumpadSubtract':
        this.setPointSize(Math.max(.5,this.pointSize-(this.pointSize<=2?.5:1)));
        this.sidebar.setPS(this.pointSize); break;
      case 'Digit1': this.speed=.05;  this._updateStatus(); break;
      case 'Digit2': this.speed=.15;  this._updateStatus(); break;
      case 'Digit3': this.speed=.30;  this._updateStatus(); break;
      case 'Digit4': this.speed=.60;  this._updateStatus(); break;
      case 'Digit5': this.speed=1.5;  this._updateStatus(); break;
      case 'F12':
        e.preventDefault();
        if(this.clouds.length){
          const id=this.sidebar.selId??this.clouds[0].id;
          const c=this.clouds.find(c=>c.id===id);
          const name=prompt('Save as:',c?.name||'output');
          if(name) this.savePCD(id,name);
        } break;
      // Bag probe frame nav (Left/Right arrows when bag is loaded)
      case 'ArrowLeft':
        if(this.bagLoaded){e.preventDefault(); this.loadBagFrame(this.bagN-1);} break;
      case 'ArrowRight':
        if(this.bagLoaded){e.preventDefault(); this.loadBagFrame(this.bagN+1);} break;
      case 'KeyZ':
        if(e.ctrlKey){ e.preventDefault(); this._undoTransform(); break; }
        if(this.bagLoaded){
          const on=this.toggleBagAccum();
          document.getElementById('btn-bag-accum')?.classList.toggle('active',on);
          this.toast(on?'Accumulate: ON':'Accumulate: OFF');
        } break;
    }
  }

  // ── Render loop ─────────────────────────────────────────────────

  _loop() {
    requestAnimationFrame(()=>this._loop());
    const now=performance.now()/1000;
    const dt=Math.min(now-(this._lt||now),.05);
    this._lt=now;

    this._move(dt);
    if(this.camMode==='fps') this._applyFPS();
    else this._applyOrbit();
    this._updateGizmoScale();
    this._updatePickMarkerScale();

    // LOD: swap in thin cloud during camera motion, restore full density when idle
    if(this.lodEnabled && this.clouds.length && this.grabId===null){
      const camMoving=this.fpsDrag||this.oDrag||this.oPan||this._wheelActive||
        (this.camMode==='fps'&&(this.keys['KeyW']||this.keys['KeyA']||
         this.keys['KeyS']||this.keys['KeyD']||this.keys['Space']||this.keys['ControlLeft']));
      if(camMoving!==this._camMoving){
        this._camMoving=camMoving;
        clearTimeout(this._lodTimer);
        if(camMoving){ this._applyLOD(true); }
        else { this._lodTimer=setTimeout(()=>this._applyLOD(false),200); }
      }
    }

    const anyVis=this.clouds.some(c=>c.visible);
    if(this.edlEnabled&&anyVis){
      this.renderer.setRenderTarget(this.edlTarget);
      this.renderer.clear(true,true,true);
      this.renderer.render(this.scene,this.camera);
      this.renderer.setRenderTarget(null);
      this.renderer.clear(true,true,true);
      this.renderer.render(this.edlScene,this.edlCam);
    } else {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene,this.camera);
    }

    if(!this._st||now-this._st>.15){this._st=now; this._updateStatus();}
  }

  _updateStatus() {
    const vis=this.clouds.filter(c=>c.visible).reduce((s,c)=>s+c.count,0);
    document.getElementById('s-pts').textContent  =fmtN(vis)+' pts';
    document.getElementById('s-mode').textContent =this.camMode.toUpperCase();
    const p=this.camera.position;
    document.getElementById('s-pos').textContent  =`[${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}]`;
    document.getElementById('s-speed').textContent=this.camMode==='fps'?`Speed: ${this.speed.toFixed(2)}`:`Zoom: ${this.oRadius.toFixed(1)}`;
  }

  toast(msg) {
    const el=document.getElementById('toast');
    el.textContent=msg; el.classList.add('on');
    clearTimeout(this._tt);
    this._tt=setTimeout(()=>el.classList.remove('on'),2600);
  }

  async _startup() {
    try { if(localStorage.getItem('pcv-theme')==='light') this._applyTheme(true); } catch(_){}
    try {
      if(localStorage.getItem('pcv-lod')==='0'){
        this.lodEnabled=false;
        document.getElementById('btn-lod')?.classList.remove('active');
      }
    } catch(_){}
    const res=await fetch('/api/startup');
    const json=await res.json();
    if(json.paths?.length) await this.loadPaths(json.paths);
  }
}

export const viewer = new Viewer();
