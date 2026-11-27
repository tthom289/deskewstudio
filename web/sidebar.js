import { viewer, CLOUD_HEX, CLOUD_RGB, fmtN } from './app.js';

export class Sidebar {
  constructor(v) {
    this.viewer = v;
    this.selId  = null;
    this._pipePoll = null;
    this._pipeJob  = null;
    this._bind();
    this._bindBagProbe();
    this._bindPipeline();
  }

  // ── Wiring ────────────────────────────────────────────────

  _bind() {
    // Collapsible panels — all start collapsed (see index.html)
    document.querySelectorAll('.panel-header.collapsible').forEach(hdr => {
      hdr.addEventListener('click', () => {
        const body = hdr.nextElementSibling;
        hdr.classList.toggle('collapsed');
        body.classList.toggle('hidden');
      });
    });

    // Point size
    const slPs = document.getElementById('sl-ps');
    slPs.addEventListener('input', () => {
      const v = parseFloat(slPs.value);
      document.getElementById('val-ps').textContent = v.toFixed(1);
      this.viewer.setPointSize(v);
      this.syncAllCloudSliders(v, null);
    });

    // Color buttons. Scoped to [data-mode] because .cbtn is the generic small
    // button used all over the sidebar — without this every bag-frame and
    // half-select button also fires setColorMode(undefined), which falls through
    // to solid and silently drops you out of height colouring.
    document.querySelectorAll('.cbtn[data-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.viewer.setColorMode(btn.dataset.mode);
        this.setColorMode(btn.dataset.mode);
        this.viewer.toast('Color: ' + btn.dataset.mode);
      });
    });

    // Display density slider (client-side stride — no server roundtrip)
    const slDens = document.getElementById('sl-density');
    slDens.addEventListener('input', () => {
      const pct = parseInt(slDens.value);
      document.getElementById('val-density').textContent = pct + '%';
      this.viewer.setDisplayStride(Math.max(1, Math.round(100 / pct)));
      this.syncAllCloudSliders(null, pct);
    });

    // EDL toggle
    document.getElementById('cb-edl').addEventListener('change', e => {
      this.viewer.edlEnabled = e.target.checked;
    });

    // EDL strength
    const slS = document.getElementById('sl-edls');
    slS.addEventListener('input', () => {
      const v = parseFloat(slS.value);
      document.getElementById('val-edls').textContent = v.toFixed(1);
      this.viewer.edlStr = v;
      this.viewer.edlMat.uniforms.u_str.value = v;
    });

    // EDL radius
    const slR = document.getElementById('sl-edlr');
    slR.addEventListener('input', () => {
      const v = parseFloat(slR.value);
      document.getElementById('val-edlr').textContent = v.toFixed(1);
      this.viewer.edlRad = v;
      this.viewer.edlMat.uniforms.u_rad.value = v;
    });

    // Scene rotation buttons
    document.querySelectorAll('.rot-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        this.viewer.rotateScene(btn.dataset.axis, parseFloat(btn.dataset.dir) * 90);
      });
    });
    document.getElementById('btn-rot-reset').addEventListener('click', () => {
      this.viewer.resetSceneRot();
    });

    // Tools
    document.getElementById('btn-filter').addEventListener('click', () => {
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id != null) this.viewer.filterOutliers(id);
    });

    document.getElementById('btn-reset-cam').addEventListener('click', () => {
      this.viewer.resetCamera();
    });

    document.getElementById('btn-save').addEventListener('click', () => {
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id == null) return;
      const c = this.viewer.clouds.find(c => c.id === id);
      const name = prompt('Save as:', c?.name || 'output');
      if (name) this.viewer.savePCD(id, name);
    });

    document.getElementById('btn-origin-plane').addEventListener('click', () => {
      if (this.viewer.pickMode) this.viewer.cancelOriginPlanePick();
      else                      this.viewer.startOriginPlanePick();
    });

    // Alignment
    document.getElementById('btn-icp').addEventListener('click', () => {
      this.viewer.runICP();
    });

    document.getElementById('btn-merge').addEventListener('click', () => {
      const name = prompt('Merge filename:', 'merged');
      if (name) this.viewer.mergeClouds(name);
    });

    document.getElementById('btn-grab').addEventListener('click', () => {
      this.viewer.toast('Grab mode — coming in next update');
    });

    document.getElementById('btn-pick').addEventListener('click', () => {
      this.viewer.toast('Pick mode — coming in next update');
    });

    // ── Mesh panel ─────────────────────────────────────────────────
    document.getElementById('sl-mesh-depth').addEventListener('input', e => {
      document.getElementById('val-mesh-depth').textContent = e.target.value;
    });

    document.getElementById('btn-build-mesh').addEventListener('click', () => {
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id == null) { this.viewer.toast('Load a cloud first'); return; }
      this.viewer.buildMesh(id);
    });

    document.getElementById('sl-mesh-opacity').addEventListener('input', e => {
      const pct = parseInt(e.target.value);
      document.getElementById('val-mesh-opacity').textContent = pct + '%';
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id != null) this.viewer.setMeshOpacity(id, pct / 100);
    });

    document.getElementById('cb-mesh-wire').addEventListener('change', e => {
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id != null) this.viewer.setMeshWireframe(id, e.target.checked);
    });

    document.getElementById('btn-export-obj').addEventListener('click', () => {
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id != null) this.viewer.exportMesh(id, 'obj');
    });

    document.getElementById('btn-export-ply').addEventListener('click', () => {
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id != null) this.viewer.exportMesh(id, 'ply');
    });

    document.getElementById('btn-remove-mesh').addEventListener('click', () => {
      const id = this.selId ?? this.viewer.clouds[0]?.id;
      if (id != null) this.viewer.removeMeshForCloud(id);
    });
  }

  /** Origin-plane pick progress; empty text hides the row and un-arms the button. */
  setOriginStatus(text) {
    const el = document.getElementById('origin-status');
    if (el) {
      el.textContent   = text || '';
      el.style.display = text ? '' : 'none';
    }
    const btn = document.getElementById('btn-origin-plane');
    if (btn) {
      const armed = !!text;
      btn.classList.toggle('active', armed);
      btn.textContent = armed ? 'Cancel Origin Plane' : 'Set Origin Plane (3 pts)';
    }
  }

  syncAllCloudSliders(ptSize, densityPct) {
    document.querySelectorAll('.cloud-item').forEach(row => {
      if (ptSize != null) {
        const sl = row.querySelector('.cloud-ps-sl');
        if (sl) { sl.value = ptSize; row.querySelector('.cloud-ps-val').textContent = ptSize.toFixed(1); }
      }
      if (densityPct != null) {
        const sl = row.querySelector('.cloud-den-sl');
        if (sl) { sl.value = densityPct; row.querySelector('.cloud-den-val').textContent = densityPct + '%'; }
      }
    });
  }

  onMeshBuilt(cloudId, nVerts, nTris) {
    const c = this.viewer.clouds.find(c=>c.id===cloudId);
    document.getElementById('mesh-result-div').style.display = '';
    document.getElementById('mesh-info').style.display = '';
    document.getElementById('mesh-info').textContent =
      `${c?.name||cloudId} · ${nVerts.toLocaleString()} verts · ${nTris.toLocaleString()} tri`;
    document.getElementById('mesh-controls').style.display = '';
    // Reset controls to defaults
    document.getElementById('sl-mesh-opacity').value = 70;
    document.getElementById('val-mesh-opacity').textContent = '70%';
    document.getElementById('cb-mesh-wire').checked = false;
  }

  onMeshRemoved(cloudId) {
    document.getElementById('mesh-result-div').style.display = 'none';
    document.getElementById('mesh-info').style.display = 'none';
    document.getElementById('mesh-controls').style.display = 'none';
  }

  // ── Bag Probe wiring ─────────────────────────────────────

  _bindBagProbe() {
    const v = this.viewer;

    const bagBtns = () => this.syncBagControls();

    const _loadPath = async (path) => {
      if (!path) return;
      document.getElementById('inp-bag-path').value = path;
      document.getElementById('bag-status').textContent = 'Loading…';
      const dur = parseFloat(document.getElementById('inp-bag-dur').value) || null;
      await v.openBag(path, dur);
      bagBtns();
    };

    // Shared browse handler — called by both drop-zone Open Bag and sidebar "…" button
    const _browseAndLoad = async () => {
      v.toast('Opening file dialog…');
      try {
        const res  = await fetch('/api/browse/bag');
        const json = await res.json();
        if (!json.path) { v.toast('No file selected'); return; }
        await _loadPath(json.path);
      } catch(e) {
        v.toast('Browse error: ' + e.message);
      }
    };

    // Drop-zone "Open Bag…" button
    document.getElementById('btn-bag-open')?.addEventListener('click', _browseAndLoad);

    // Sidebar "…" change button
    document.getElementById('btn-bag-change')?.addEventListener('click', _browseAndLoad);

    // Enter key in path field → load typed path directly
    document.getElementById('inp-bag-path').addEventListener('keydown', async e => {
      if (e.key === 'Enter') {
        const path = document.getElementById('inp-bag-path').value.trim();
        await _loadPath(path);
      }
    });

    // Frame navigation
    document.getElementById('btn-bag-first').addEventListener('click', () => v.loadBagFrame(0));
    document.getElementById('btn-bag-last' ).addEventListener('click', () => v.loadBagFrame(v.bagTotal - 1));
    document.getElementById('btn-bag-prev' ).addEventListener('click', () => v.loadBagFrame(v.bagN - 1));
    document.getElementById('btn-bag-next' ).addEventListener('click', () => v.loadBagFrame(v.bagN + 1));

    const sl = document.getElementById('sl-bag-frame');
    sl.addEventListener('input', () => v.loadBagFrame(parseInt(sl.value)));

    // Keyboard nav when sidebar not focused (handled in app.js _onKey via delegate)

    // Mode buttons
    document.getElementById('btn-bag-raw').addEventListener('click', () => {
      const on = v.toggleBagRaw();
      document.getElementById('btn-bag-raw').classList.toggle('active', on);
      v.toast(on ? 'Raw (encoder-angle positions)' : 'Deskewed');
    });

    document.getElementById('btn-bag-accum').addEventListener('click', () => {
      const on = v.toggleBagAccum();
      document.getElementById('btn-bag-accum').classList.toggle('active', on);
      v.toast(on ? 'Accumulate: ON — frames stack up' : 'Accumulate: OFF');
    });

    document.getElementById('btn-bag-clear').addEventListener('click', () => {
      v.clearBagAccum();
      document.getElementById('btn-bag-accum').classList.remove('active');
      v.toast('Accumulation cleared');
    });

    document.getElementById('btn-bag-pandar-rot').addEventListener('click', () => {
      // Apply X-axis -90° to match Pandar40P Y-axis rig (matches calibration_probe scene_rot)
      v.rotateScene('x', -90);
      v.toast('Pandar40P rotation applied (X −90°)');
    });

    // Parameter controls
    const reloadFrame = () => { if (v.bagLoaded) v.loadBagFrame(v.bagN); };

    document.getElementById('sel-bag-axis').addEventListener('change', e => {
      v.bagParams.axis = e.target.value; reloadFrame();
    });

    document.getElementById('cb-bag-invert').addEventListener('change', e => {
      v.bagParams.invert = e.target.checked; reloadFrame();
    });

    // Debounce text inputs so we don't fire on every keypress
    let _debTimer = null;
    const _debReload = () => { clearTimeout(_debTimer); _debTimer = setTimeout(reloadFrame, 300); };

    document.getElementById('inp-bag-offset').addEventListener('input', e => {
      const val = parseFloat(e.target.value);
      if (!isNaN(val)) { v.bagParams.offset_deg = val; _debReload(); }
    });

    document.getElementById('inp-bag-toff').addEventListener('input', e => {
      const val = parseFloat(e.target.value);
      if (!isNaN(val)) { v.bagParams.toff_ms = val; _debReload(); }
    });
  }

  // ── Deskew Pipeline ──────────────────────────────────────
  //
  // Runs the full half-merge on the server as a background job, polls it for
  // progress, then hands the finished cloud to the viewer's normal load path
  // so it lands in the Clouds list like any other file.

  _bindPipeline() {
    const slLoad = document.getElementById('sl-loadpct');
    slLoad.addEventListener('input', () => {
      this.viewer.setLoadPct(parseInt(slLoad.value));
      this.syncLoadPct();
    });

    document.getElementById('btn-pipe-run').addEventListener('click', () => this._pipeRun());
    document.getElementById('btn-pipe-cancel').addEventListener('click', () => this._pipeCancel());
    document.getElementById('btn-pipe-split').addEventListener('click', () => this._splitRun());
    document.getElementById('btn-icp-run').addEventListener('click', () => this._icpRun());
    document.getElementById('btn-bag-inspect').addEventListener('click', () => this._inspectBag());
    this._bindHalves();

    // Keep the calibration echo in sync with the Bag Probe controls, so it is
    // always obvious which numbers the merge is about to use.
    ['sel-bag-axis', 'cb-bag-invert', 'inp-bag-offset', 'inp-bag-toff', 'inp-bag-path']
      .forEach(id => {
        const el = document.getElementById(id);
        if (el) {
          el.addEventListener('change', () => this.syncPipelineParams());
          el.addEventListener('input',  () => this.syncPipelineParams());
        }
      });

    this.syncPipelineParams();
  }

  /** Current calibration + bag as the pipeline would send them. */
  pipelineParams() {
    const num = (id, dflt) => {
      const val = parseFloat(document.getElementById(id)?.value);
      return isNaN(val) ? dflt : val;
    };
    return {
      path:        (document.getElementById('inp-bag-path')?.value || '').trim(),
      axis:         document.getElementById('sel-bag-axis')?.value  || 'y',
      invert:       document.getElementById('cb-bag-invert')?.checked ?? true,
      offset_deg:   num('inp-bag-offset', 0),
      toff_ms:      num('inp-bag-toff',   0),
      map_voxel:    num('inp-pipe-voxel', 0.01),
      skip_clouds:  Math.max(0, Math.round(num('inp-pipe-skip', 2))),
      trim_end:     Math.max(0, num('inp-pipe-trim', 0)),
      save_halves:  document.getElementById('cb-pipe-halves')?.checked ?? false,
    };
  }

  syncPipelineParams() {
    const p    = this.pipelineParams();
    const bag  = document.getElementById('pipe-bag');
    const cal  = document.getElementById('pipe-calib');
    if (bag) {
      bag.textContent = p.path
        ? p.path.split(/[\\/]/).pop()
        : 'No bag selected — use the Open Bag panel above';
    }
    if (cal) {
      cal.textContent = `axis=${p.axis} invert=${p.invert ? 'on' : 'off'} ` +
                        `off=${p.offset_deg}° t=${p.toff_ms}ms`;
    }
  }

  /** Label the load-density slider, and say what it means in points. */
  syncLoadPct() {
    const pct = this.viewer.loadPct;
    document.getElementById('val-loadpct').textContent = pct + '%';

    // A bare percentage is hard to judge, so anchor it to a real number: the
    // biggest cloud currently loaded, which for a fresh pipeline run is the
    // result you are about to reload at a different density.
    const note = document.getElementById('loadpct-note');
    if (!note) return;
    const src = Math.max(0, ...this.viewer.clouds.map(c => c.fullCount ?? c.count));
    if (pct >= 100 && !src) { note.textContent = 'Every point the pipeline produces'; return; }
    note.textContent = src
      ? `${fmtN(src)} pts in the largest cloud → ${fmtN(Math.round(src * pct / 100))} loaded`
      : `${pct}% of the result is loaded; the PCD on disk keeps every point`;
  }

  _pipeSetRunning(on) {
    // The job runner allows one job at a time, so every launcher greys out
    // together rather than letting a second click return a 409.
    for (const id of ['btn-pipe-run', 'btn-pipe-split', 'btn-icp-run']) {
      const b = document.getElementById(id);
      if (b) b.disabled = on;
    }
    document.getElementById('pipe-progress').style.display = on ? '' : 'none';
    if (on) document.getElementById('pipe-result').style.display = 'none';
  }

  // The three bag pipelines share one launcher: same params, same job polling,
  // same progress bar. Only the endpoint and what happens on completion differ.
  _pipeRun()  { return this._pipeLaunch('/api/pipeline/halfmerge', this.pipelineParams(), 'halfmerge'); }
  _splitRun() { return this._pipeLaunch('/api/pipeline/halfsplit', this.pipelineParams(), 'halfsplit'); }

  _icpRun() {
    const num = (id, dflt) => {
      const val = parseFloat(document.getElementById(id)?.value);
      return isNaN(val) ? dflt : val;
    };
    return this._pipeLaunch('/api/pipeline/icpmerge', {
      ...this.pipelineParams(),
      slices:             Math.max(2, Math.round(num('inp-icp-slices', 12))),
      overlap:            num('inp-icp-overlap', 2.0),
      voxel:              num('inp-icp-voxel', 0.05),
      independent_halves: document.getElementById('cb-icp-halves')?.checked ?? true,
    }, 'icpmerge');
  }

  async _pipeLaunch(endpoint, p, kind) {
    const v = this.viewer;
    if (!p.path) {
      v.toast('Select a bag first (Open Bag panel → …)');
      return;
    }

    this._pipeKind = kind;
    this._pipeSetRunning(true);
    this.expandPanel('panel-pipeline');
    document.getElementById('pipe-stage').textContent = 'Starting…';
    document.getElementById('pipe-log').textContent   = '';
    document.getElementById('pipe-result').style.display = 'none';
    document.getElementById('pipe-bar-fill').classList.add('indeterminate');

    let json;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p),
      });
      json = await res.json();
    } catch (e) {
      this._pipeSetRunning(false);
      v.toast('Pipeline error: ' + e.message);
      return;
    }

    if (json.error) {
      this._pipeSetRunning(false);
      v.toast('Pipeline error: ' + json.error);
      return;
    }

    this._pipeJob  = json.job_id;
    this._pipeBusy = false;
    this._pipePoll = setInterval(() => this._pipeTick(), 500);
  }

  async _pipeCancel() {
    if (!this._pipeJob) return;
    document.getElementById('pipe-stage').textContent = 'Cancelling…';
    await fetch(`/api/pipeline/cancel/${this._pipeJob}`, { method: 'POST' });
  }

  _pipeStop() {
    clearInterval(this._pipePoll);
    this._pipePoll = null;
    this._pipeJob  = null;
    this._pipeSetRunning(false);
  }

  async _pipeTick() {
    const v = this.viewer;
    // The interval fires on a timer, not on the previous tick finishing. While
    // the merge runs the server barely yields, so status polls pile up — and
    // without this guard every queued one sees status 'done' at the same moment
    // and loads the finished cloud again. That is where duplicate clouds came from.
    if (!this._pipeJob || this._pipeBusy) return;
    this._pipeBusy = true;
    try {
      await this._pipeTickBody(v);
    } finally {
      this._pipeBusy = false;
    }
  }

  async _pipeTickBody(v) {
    let s;
    try {
      const res = await fetch(`/api/pipeline/status/${this._pipeJob}`);
      s = await res.json();
    } catch (e) {
      return;   // transient — keep polling
    }
    if (!this._pipeJob) return;   // stopped while the status request was in flight

    const STAGE_LABEL = {
      read:   'Reading bag',
      deskew: 'Deskewing clouds',
      slice:  'Building slices',
      align:  'Aligning slices',
      merge:  'Merging halves',
      done:   'Writing PCD',
    };

    const fill = document.getElementById('pipe-bar-fill');
    if (s.total > 0) {
      fill.classList.remove('indeterminate');
      fill.style.width = `${Math.round(100 * s.current / s.total)}%`;
    } else {
      fill.classList.add('indeterminate');
    }

    const label = STAGE_LABEL[s.stage] || 'Working';
    document.getElementById('pipe-stage').textContent =
      s.total > 0 ? `${label} — ${s.current} / ${s.total}` : `${label}…`;
    document.getElementById('pipe-log').textContent = (s.log || []).join('\n');

    if (s.status === 'running') return;

    if (s.status === 'error') {
      this._pipeStop();
      v.toast('Half-merge failed: ' + (s.error || 'unknown error'));
      return;
    }
    if (s.status === 'cancelled') {
      this._pipeStop();
      v.toast('Half-merge cancelled');
      return;
    }

    // Done — pull the result in through the normal load path
    const r    = s.result || {};
    const kind = this._pipeKind;
    this._pipeStop();

    const box = document.getElementById('pipe-result');
    box.style.display = '';

    if (kind === 'halfsplit') {
      box.textContent =
        `A ${r.counts?.[0] ?? '?'} / B ${r.counts?.[1] ?? '?'} clouds · ` +
        `${fmtN(r.n_pts_a ?? 0)} + ${fmtN(r.n_pts_b ?? 0)} pts — kept separate`;
      if (r.cloud_a && r.cloud_b) {
        await v._addCloud(r.cloud_a.id, r.cloud_a.name, r.cloud_a.count);
        await v._addCloud(r.cloud_b.id, r.cloud_b.name, r.cloud_b.count);
        v.setHalves(r.cloud_a.id, r.cloud_b.id);
        v._afterLoad();
        this.expandPanel('panel-halves');
        v.toast('Halves loaded — A amber, B cyan');
      }
      return;
    }

    if (kind === 'icpmerge') {
      const rej = (r.rejected || []).length;
      box.textContent =
        `${r.slices_used ?? '?'}/${r.slices ?? '?'} slices merged` +
        (rej ? ` · ${rej} rejected` : '') +
        (r.half_link ? ` · half link fitness ${r.half_link.fitness.toFixed(3)}` : '') +
        `\n${fmtN(r.n_total ?? 0)} → ${fmtN(r.n_downsampled ?? 0)} pts\n${r.path ?? ''}`;
    } else {
      box.textContent =
        `A ${r.counts?.[0] ?? '?'} / B ${r.counts?.[1] ?? '?'} clouds · ` +
        `${fmtN(r.n_total ?? 0)} → ${fmtN(r.n_downsampled ?? 0)} pts\n${r.path ?? ''}`;
    }

    if (r.cloud) {
      await v._addCloud(r.cloud.id, r.cloud.name, r.cloud.count);
      v._afterLoad();
      v.toast(`Complete — ${fmtN(r.n_downsampled ?? 0)} pts`);
    }
  }

  // ── Scan halves ───────────────────────────────────────────

  _bindHalves() {
    const v   = this.viewer;
    const num = (id, dflt) => {
      const val = parseFloat(document.getElementById(id)?.value);
      return isNaN(val) ? dflt : val;
    };
    const on = (id, fn) => document.getElementById(id)?.addEventListener('click', fn);

    on('btn-half-a',    () => { v.showHalf('a');    this._setHalfSeg('a'); });
    on('btn-half-b',    () => { v.showHalf('b');    this._setHalfSeg('b'); });
    on('btn-half-both', () => { v.showHalf('both'); this._setHalfSeg('both'); });

    on('btn-half-align', async () => {
      const r = await v.alignHalves(num('inp-half-voxel', 0.15));
      if (!r) return;
      this._halfResult(
        `ICP  fitness ${r.fitness.toFixed(3)}   RMSE ${r.rmse.toFixed(4)} m\n` +
        `ghost  dx ${r.translation[0].toFixed(4)}  dy ${r.translation[1].toFixed(4)}  ` +
        `dz ${r.translation[2].toFixed(4)}   |T| ${r.t_mag.toFixed(4)} m\n` +
        `rotation  ${r.rot_summary}` +
        (r.low_fitness ? '\n\nLOW FITNESS — the halves may not share enough\n' +
                         'geometry. Try a smaller ICP voxel.' : ''));
    });

    on('btn-half-solve', async () => {
      const r = await v.solveMountOffset(num('inp-half-voxel', 0.15));
      if (!r) return;
      const f = a => `[${a.map(x => x.toFixed(4)).join(', ')}]`;
      this._halfResult(
        `ICP  fitness ${r.fitness.toFixed(3)}   RMSE ${r.rmse.toFixed(4)} m\n` +
        `axis ${r.rotation_axis}   optical centre ~${r.offaxis_mm.toFixed(1)} mm off-axis\n\n` +
        `current ROTATION_CENTER ${f(r.current_center)}\n` +
        `delta                   ${f(r.delta)}\n` +
        `suggested               ${f(r.new_center)}\n\n` +
        `Set ROTATION_CENTER in deskewstudio/deskew.py, then re-run the split.` +
        (r.low_fitness ? '\n\nLOW FITNESS — treat this solution with suspicion.' : ''));
    });

    on('btn-half-merge', async () => {
      const btn = document.getElementById('btn-half-merge');
      btn.disabled = true;
      try {
        await v.mergeHalves({
          voxel:      Math.max(0, num('inp-half-mvoxel', 0)),
          save:       document.getElementById('cb-half-save')?.checked ?? true,
          keepHalves: document.getElementById('cb-half-keep')?.checked ?? false,
          name:       'halfmerge',
        });
      } finally { btn.disabled = false; }
    });

    on('btn-half-reset', () => {
      if (v.halfB === null) { v.toast('No halves loaded'); return; }
      v.resetCloudTransform(v.halfB);
      this._halfResult('');
    });
  }

  _setHalfSeg(which) {
    for (const [id, key] of [['btn-half-a','a'], ['btn-half-b','b'], ['btn-half-both','both']]) {
      document.getElementById(id)?.classList.toggle('active', key === which);
    }
  }

  _halfResult(text) {
    const box = document.getElementById('halves-result');
    if (!box) return;
    box.style.display = text ? '' : 'none';
    box.textContent   = text;
  }

  setHalves(idA, idB) {
    const has  = idA !== null && idB !== null;
    const v    = this.viewer;
    const cA   = v.clouds.find(c => c.id === idA);
    const cB   = v.clouds.find(c => c.id === idB);

    document.getElementById('halves-status').textContent = has
      ? 'Halves loaded — inspect the ghost, then merge'
      : 'No halves loaded — use “Split Halves” in the Deskew Pipeline panel';
    document.getElementById('halves-legend').style.display   = has ? '' : 'none';
    document.getElementById('halves-controls').style.display = has ? '' : 'none';
    if (has) {
      document.getElementById('halves-count-a').textContent = fmtN(cA?.count ?? 0) + ' pts';
      document.getElementById('halves-count-b').textContent = fmtN(cB?.count ?? 0) + ' pts';
      this._setHalfSeg('both');
    }
    this._halfResult('');
  }

  async _inspectBag() {
    const v   = this.viewer;
    const out = document.getElementById('bag-inspect-out');
    const p   = (document.getElementById('inp-bag-path')?.value || '').trim();
    if (!p) { v.toast('Select a bag first'); return; }

    out.style.display = '';
    out.textContent   = 'Reading bag…';
    let r;
    try {
      const res = await fetch('/api/bag/inspect', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p }),
      });
      r = await res.json();
      if (r.error) throw new Error(r.error);
    } catch (e) { out.textContent = 'Inspect failed: ' + e.message; return; }

    const L = [];
    L.push(`encoder   ${r.encoder_samples} samples over ${r.duration_s.toFixed(1)}s`);
    L.push(`angle     ${r.angle_min_deg.toFixed(1)} … ${r.angle_max_deg.toFixed(1)} deg ` +
           `(span ${r.angle_span_deg.toFixed(1)}) ${r.full_rotation ? 'OK' : 'PARTIAL'}`);
    L.push(`clouds    ${r.n_clouds}`);
    for (const c of r.clouds || []) {
      L.push('');
      L.push(`--- cloud ${c.index} · ${c.n_points} pts`);
      L.push(`fields    ${(c.fields || []).join(', ')}`);
      L.push(`time      ${c.time_field}`);
      if (c.span_ms !== undefined) {
        L.push(`span      ${c.span_ms.toFixed(1)} ms ${c.span_ok ? 'OK' : 'UNEXPECTED'}`);
        L.push(`in range  ${c.in_range_pct.toFixed(1)}% ${c.in_range_ok ? 'OK' : 'LOW — clock mismatch'}`);
      }
    }
    for (const w of r.warnings || []) { L.push(''); L.push('WARNING: ' + w); }
    out.textContent = L.join('\n');
  }

  /** Enable/disable every bag-probe control from viewer.bagLoaded. */
  syncBagControls() {
    const on = this.viewer.bagLoaded;
    ['btn-bag-first','btn-bag-prev','btn-bag-next','btn-bag-last',
     'btn-bag-raw','btn-bag-accum','btn-bag-clear','btn-bag-pandar-rot',
     'sel-bag-axis','cb-bag-invert','inp-bag-offset','inp-bag-toff',
     'sl-bag-frame'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.disabled = !on;
    });
  }

  onBagUnloaded() {
    this.syncBagControls();
    document.getElementById('bag-status').textContent = 'No bag loaded';
    document.getElementById('bag-frame-lbl').textContent = '—';
    const sl = document.getElementById('sl-bag-frame');
    if (sl) { sl.max = 0; sl.value = 0; }
    document.getElementById('btn-bag-accum')?.classList.remove('active');
    document.getElementById('btn-bag-raw')?.classList.remove('active');
  }

  onBagLoaded(nFrames, params) {
    this.expandPanel('panel-bag');   // frame controls are the point once a bag is open
    document.getElementById('bag-status').textContent =
      `${nFrames} frames loaded`;
    const sl = document.getElementById('sl-bag-frame');
    sl.max   = nFrames - 1;
    sl.value = 0;
    this.setBagParams(params);
    // The path field is filled programmatically, which fires no input event
    this.syncPipelineParams();
  }

  // Expand a collapsed panel by id (panels start collapsed for a clean sidebar)
  expandPanel(panelId) {
    const hdr = document.querySelector(`#${panelId} .panel-header.collapsible`);
    if (!hdr || !hdr.classList.contains('collapsed')) return;
    hdr.classList.remove('collapsed');
    hdr.nextElementSibling?.classList.remove('hidden');
  }

  setBagParams(params) {
    if (!params) return;
    const selAxis = document.getElementById('sel-bag-axis');
    if (selAxis) selAxis.value = params.axis;
    const cbInv = document.getElementById('cb-bag-invert');
    if (cbInv) cbInv.checked = params.invert;
    const inpOff = document.getElementById('inp-bag-offset');
    if (inpOff) inpOff.value = params.offset_deg;
    const inpToff = document.getElementById('inp-bag-toff');
    if (inpToff) inpToff.value = params.toff_ms;
  }

  setBagNav(n, total) {
    document.getElementById('bag-frame-lbl').textContent = `${n+1} / ${total}`;
    const sl = document.getElementById('sl-bag-frame');
    sl.value = n;
  }

  updateBagStats(stats, n, total, displayPts) {
    document.getElementById('ps-frame').textContent  = `${n+1} / ${total}`;
    document.getElementById('ps-enc'  ).textContent  =
      stats.enc_deg != null ? stats.enc_deg.toFixed(1) + '°' : '—';

    const spanEl  = document.getElementById('ps-span');
    const span    = stats.span_deg ?? 0;
    spanEl.textContent = span.toFixed(2) + '°';
    spanEl.className   = 'val ' + (span > 0.5 ? 'span-good' : 'span-bad');

    document.getElementById('ps-pts'   ).textContent =
      displayPts != null ? fmtN(Math.round(displayPts)) : '—';
    document.getElementById('ps-timing').textContent =
      stats.timing_mode ?? '—';
  }

  // ── Cloud list (CloudCompare style) ──────────────────────

  addCloudRow(id, name, count, cidx) {
    document.getElementById('cloud-empty')?.remove();

    const list = document.getElementById('cloud-list');
    const row  = document.createElement('div');
    row.className  = 'cloud-item';
    row.dataset.id = id;

    const hex = CLOUD_HEX[cidx % CLOUD_HEX.length];

    const initPs  = this.viewer.pointSize;
    const initPct = Math.round(100 / Math.max(1, this.viewer.displayStride));

    row.innerHTML = `
      <input  type="checkbox" class="cloud-cb" checked title="Toggle visibility">
      <button class="cloud-dot-btn" style="background:${hex}" title="Color options" data-id="${id}"></button>
      <span   class="cloud-name" title="${name}">${name}</span>
      <span   class="cloud-count">${fmtN(count)}</span>
      <button class="cloud-grab" title="Grab: left-drag translate · right-drag rotate Z · scroll raise/lower · Esc exit" data-id="${id}">⊹</button>
      <button class="cloud-x"   title="Remove">×</button>
      <div class="cloud-detail">
        <div class="cloud-detail-row">
          <label>Pt</label>
          <input type="range" class="cloud-ps-sl" min="0.5" max="8" step="0.5" value="${initPs}">
          <span class="dval cloud-ps-val">${initPs.toFixed(1)}</span>
        </div>
        <div class="cloud-detail-row">
          <label>Den</label>
          <input type="range" class="cloud-den-sl" min="1" max="100" step="1" value="${initPct}">
          <span class="dval cloud-den-val">${initPct}%</span>
        </div>
      </div>
    `;

    row.addEventListener('click', e => {
      if (e.target.classList.contains('cloud-cb') ||
          e.target.classList.contains('cloud-x')  ||
          e.target.classList.contains('cloud-dot-btn') ||
          e.target.classList.contains('cloud-grab')) return;
      this._select(id);
    });

    row.querySelector('.cloud-cb').addEventListener('change', e => {
      this.viewer.setVisible(id, e.target.checked);
    });

    row.querySelector('.cloud-dot-btn').addEventListener('click', e => {
      e.stopPropagation();
      this._openColorPop(id, cidx, e.currentTarget);
    });

    row.querySelector('.cloud-grab').addEventListener('click', e => {
      e.stopPropagation();
      this.viewer.setGrabCloud(id);
    });

    row.querySelector('.cloud-x').addEventListener('click', e => {
      e.stopPropagation();
      if (confirm(`Remove "${name}"?`)) this.viewer.removeCloud(id);
    });

    row.querySelector('.cloud-ps-sl').addEventListener('input', e => {
      e.stopPropagation();
      const v = parseFloat(e.target.value);
      row.querySelector('.cloud-ps-val').textContent = v.toFixed(1);
      this.viewer.setCloudPointSize(id, v);
    });

    row.querySelector('.cloud-den-sl').addEventListener('input', e => {
      e.stopPropagation();
      const pct = parseInt(e.target.value);
      row.querySelector('.cloud-den-val').textContent = pct + '%';
      this.viewer.setCloudStride(id, Math.max(1, Math.round(100 / pct)));
    });

    list.appendChild(row);
    this._select(id);
    this._alignPanel();
  }

  // ── Grab highlight ────────────────────────────────────────────────

  setGrabHighlight(grabId) {
    document.querySelectorAll('.cloud-grab').forEach(btn => {
      const id = parseInt(btn.dataset.id);
      btn.classList.toggle('active', id === grabId);
    });
  }

  // ── Per-cloud color popover ───────────────────────────────────────

  _openColorPop(id, cidx, anchor) {
    // Close any open popover first — through its own close(), so its outside-click
    // listener and its dot's highlight ring go with it
    this._closeColorPop?.();
    document.getElementById('color-pop')?.remove();

    const pop = document.createElement('div');
    pop.id = 'color-pop';
    pop.className = 'color-pop';

    // Current cloud colorOverride
    const c = this.viewer.clouds.find(c => c.id === id);
    const cur = c?.colorOverride ?? null;
    const curRgb = c?.solidRgb ?? CLOUD_RGB[cidx % CLOUD_RGB.length];

    const modes = [
      {key:'height',   label:'Height'},
      {key:'distance', label:'Dist'},
      {key:'solid',    label:'Solid'},
    ];

    const modesHtml = modes.map(m =>
      `<button class="cpop-btn${cur===m.key?' active':''}" data-mode="${m.key}">${m.label}</button>`
    ).join('');

    // All three channels: several palette colours share red = 1, so matching red
    // alone ringed two swatches at once
    const sameRgb = (a, b) => !!a && !!b && a.every((v, k) => Math.abs(v - b[k]) < 0.01);

    const swatchHtml = CLOUD_HEX.map((hex, i) => {
      const rgb = CLOUD_RGB[i];
      const active = cur==='solid' && sameRgb(curRgb, rgb);
      return `<button class="cpop-swatch${active?' active':''}" style="background:${hex}" data-i="${i}" title="${hex}"></button>`;
    }).join('');

    pop.innerHTML = `
      <div class="cpop-modes">
        ${modesHtml}
        <button class="cpop-btn cpop-reset" data-mode="reset" title="Reset to global color mode">↺</button>
      </div>
      <div class="cpop-swatches" id="cpop-swatches" style="${cur==='solid'?'':'display:none'}">${swatchHtml}</div>
    `;

    document.body.appendChild(pop);

    // Position below the anchor dot button
    const rect = anchor.getBoundingClientRect();
    pop.style.left = Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8) + 'px';
    pop.style.top  = (rect.bottom + 4) + 'px';
    anchor.classList.add('pop-open');

    // Outside-click close. Clicks inside the popover (Solid, a swatch) bubble to
    // document too, so they must be ignored here — a once-listener closed the
    // popover on the Solid click itself, before a swatch could ever be picked.
    // Every close path removes the listener, so none outlive their popover.
    const onDocClick = e => { if (!pop.contains(e.target)) close(); };
    const close = () => {
      pop.remove();
      anchor.classList.remove('pop-open');
      document.removeEventListener('click', onDocClick);
      if (this._closeColorPop === close) this._closeColorPop = null;
    };
    this._closeColorPop = close;

    pop.querySelector('.cpop-modes').addEventListener('click', e => {
      const btn = e.target.closest('.cpop-btn'); if(!btn) return;
      const mode = btn.dataset.mode;
      if (mode === 'reset') {
        this.viewer.setCloudColorMode(id, null, null);
        close();
      } else if (mode === 'solid') {
        // The cloud's live solid colour, not the one captured at open: a swatch
        // picked since then would otherwise be reverted by this click
        const rgb = c?.solidRgb ?? curRgb;
        this.viewer.setCloudColorMode(id, 'solid', rgb);
        // Show swatches, ringing the one now applied
        pop.querySelectorAll('.cpop-btn').forEach(b => b.classList.toggle('active', b.dataset.mode==='solid'));
        pop.querySelectorAll('.cpop-swatch').forEach(s =>
          s.classList.toggle('active', sameRgb(rgb, CLOUD_RGB[parseInt(s.dataset.i)])));
        document.getElementById('cpop-swatches').style.display = '';
        // Reposition in case height changed
        pop.style.top = (anchor.getBoundingClientRect().bottom + 4) + 'px';
      } else {
        this.viewer.setCloudColorMode(id, mode, null);
        close();
      }
    });

    pop.querySelector('.cpop-swatches')?.addEventListener('click', e => {
      const btn = e.target.closest('.cpop-swatch'); if(!btn) return;
      const rgb = CLOUD_RGB[parseInt(btn.dataset.i)];
      this.viewer.setCloudColorMode(id, 'solid', rgb);
      pop.querySelectorAll('.cpop-swatch').forEach(s => s.classList.toggle('active', s===btn));
    });

    // Armed after this click has finished dispatching, so it can't close itself
    setTimeout(() => {
      if (this._closeColorPop === close) document.addEventListener('click', onDocClick);
    }, 0);
  }

  _select(id) {
    this.selId = id;
    document.querySelectorAll('.cloud-item').forEach(el => {
      el.classList.toggle('selected', parseInt(el.dataset.id) === id);
    });
    const c = this.viewer.clouds.find(c=>c.id===id);
    const lbl = document.getElementById('mesh-cloud-lbl');
    if (lbl) lbl.textContent = c ? c.name : 'Select a cloud in the list above';
    // Show/hide mesh controls based on whether this cloud has a mesh
    const hasMesh = id != null && !!this.viewer.meshes[id];
    document.getElementById('mesh-result-div').style.display = hasMesh ? '' : 'none';
    document.getElementById('mesh-info').style.display = hasMesh ? '' : 'none';
    document.getElementById('mesh-controls').style.display = hasMesh ? '' : 'none';
    this.viewer.tree?.refresh();
  }

  updateCount(id, count) {
    const row = document.querySelector(`.cloud-item[data-id="${id}"]`);
    if (row) row.querySelector('.cloud-count').textContent = fmtN(count);
  }

  clearList() {
    // The colour popover is anchored to a row that is about to be destroyed (and
    // may be for a cloud that is gone) — close it rather than leave it orphaned
    this._closeColorPop?.();
    document.getElementById('cloud-list').innerHTML = '';
    this.selId = null;
  }

  refresh() {
    const keep = this.selId;
    this.syncLoadPct();   // the estimate is relative to what is loaded
    this.clearList();
    const list = document.getElementById('cloud-list');
    if (!this.viewer.clouds.length) {
      list.innerHTML = '<div id="cloud-empty">Drop files or click ⊕ to load</div>';
    } else {
      for (const c of this.viewer.clouds) {
        this.addCloudRow(c.id, c.name, c.pts.length / 3, c.cidx);
        // addCloudRow builds a checked box; carry over whatever the model tree
        // or this list had it set to.
        const cb = document.querySelector(`.cloud-item[data-id="${c.id}"] .cloud-cb`);
        if (cb) cb.checked = c.visible;
      }
      // Each addCloudRow selects its own row — put the selection back where it was
      if (keep != null && this.viewer.clouds.some(c => c.id === keep)) this._select(keep);
    }
    this._alignPanel();
  }

  _alignPanel() {
    const panel = document.getElementById('panel-align');
    const multi = this.viewer.clouds.length >= 2;
    panel.style.display = multi ? '' : 'none';
    if (multi) {
      document.getElementById('align-status').textContent =
        `${this.viewer.clouds[1]?.name ?? 'Cloud 2'} will align onto ${this.viewer.clouds[0]?.name ?? 'Cloud 1'}`;
    }
  }

  // ── Sync helpers (called from keypress handlers in app.js) ──

  setColorMode(mode) {
    document.querySelectorAll('.cbtn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mode === mode);
    });
  }

  setPS(size) {
    document.getElementById('sl-ps').value = size;
    document.getElementById('val-ps').textContent = size.toFixed(1);
    this.syncAllCloudSliders(size, null);
  }

  updateStatus() {
    // placeholder — status bar is updated by app.js directly
  }
}
