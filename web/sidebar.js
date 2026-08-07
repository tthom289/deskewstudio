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
    // Collapsible panels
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

    // Color buttons
    document.querySelectorAll('.cbtn').forEach(btn => {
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

    const bagBtns = () => {
      const on = v.bagLoaded;
      ['btn-bag-first','btn-bag-prev','btn-bag-next','btn-bag-last',
       'btn-bag-raw','btn-bag-accum','btn-bag-clear','btn-bag-pandar-rot',
       'sel-bag-axis','cb-bag-invert','inp-bag-offset','inp-bag-toff',
       'sl-bag-frame'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.disabled = !on;
      });
    };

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
    document.getElementById('btn-pipe-run').addEventListener('click', () => this._pipeRun());
    document.getElementById('btn-pipe-cancel').addEventListener('click', () => this._pipeCancel());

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
        : 'No bag selected — use Bag Probe above';
    }
    if (cal) {
      cal.textContent = `axis=${p.axis} invert=${p.invert ? 'on' : 'off'} ` +
                        `off=${p.offset_deg}° t=${p.toff_ms}ms`;
    }
  }

  _pipeSetRunning(on) {
    document.getElementById('btn-pipe-run').disabled     = on;
    document.getElementById('pipe-progress').style.display = on ? '' : 'none';
    if (on) document.getElementById('pipe-result').style.display = 'none';
  }

  async _pipeRun() {
    const v = this.viewer;
    const p = this.pipelineParams();
    if (!p.path) {
      v.toast('Select a bag first (Bag Probe → …)');
      return;
    }

    this._pipeSetRunning(true);
    document.getElementById('pipe-stage').textContent = 'Starting…';
    document.getElementById('pipe-log').textContent   = '';
    document.getElementById('pipe-bar-fill').classList.add('indeterminate');

    let json;
    try {
      const res = await fetch('/api/pipeline/halfmerge', {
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

    this._pipeJob = json.job_id;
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
    if (!this._pipeJob) return;

    let s;
    try {
      const res = await fetch(`/api/pipeline/status/${this._pipeJob}`);
      s = await res.json();
    } catch (e) {
      return;   // transient — keep polling
    }

    const STAGE_LABEL = {
      read:   'Reading bag',
      deskew: 'Deskewing clouds',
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

    // Done — pull the merged cloud in through the normal load path
    const r = s.result || {};
    this._pipeStop();

    const box = document.getElementById('pipe-result');
    box.style.display = '';
    box.textContent =
      `A ${r.counts?.[0] ?? '?'} / B ${r.counts?.[1] ?? '?'} clouds · ` +
      `${fmtN(r.n_total ?? 0)} → ${fmtN(r.n_downsampled ?? 0)} pts\n${r.path ?? ''}`;

    if (r.cloud) {
      await v._addCloud(r.cloud.id, r.cloud.name, r.cloud.count);
      v._afterLoad();
      v.toast(`Half-merge complete — ${fmtN(r.n_downsampled ?? 0)} pts`);
    }
  }

  onBagLoaded(nFrames, params) {
    document.getElementById('bag-status').textContent =
      `${nFrames} frames loaded`;
    const sl = document.getElementById('sl-bag-frame');
    sl.max   = nFrames - 1;
    sl.value = 0;
    this.setBagParams(params);
    // The path field is filled programmatically, which fires no input event
    this.syncPipelineParams();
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
    // Close any open popover first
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

    const swatchHtml = CLOUD_HEX.map((hex, i) => {
      const rgb = CLOUD_RGB[i];
      const active = cur==='solid' && curRgb && Math.abs(curRgb[0]-rgb[0])<0.01;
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

    const close = () => { pop.remove(); anchor.classList.remove('pop-open'); };

    pop.querySelector('.cpop-modes').addEventListener('click', e => {
      const btn = e.target.closest('.cpop-btn'); if(!btn) return;
      const mode = btn.dataset.mode;
      if (mode === 'reset') {
        this.viewer.setCloudColorMode(id, null, null);
        close();
      } else if (mode === 'solid') {
        this.viewer.setCloudColorMode(id, 'solid', curRgb);
        // Show swatches
        pop.querySelectorAll('.cpop-btn').forEach(b => b.classList.toggle('active', b.dataset.mode==='solid'));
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

    // Close on outside click
    setTimeout(() => {
      document.addEventListener('click', close, {once:true});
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
  }

  updateCount(id, count) {
    const row = document.querySelector(`.cloud-item[data-id="${id}"]`);
    if (row) row.querySelector('.cloud-count').textContent = fmtN(count);
  }

  clearList() {
    document.getElementById('cloud-list').innerHTML = '';
    this.selId = null;
  }

  refresh() {
    this.clearList();
    const list = document.getElementById('cloud-list');
    if (!this.viewer.clouds.length) {
      list.innerHTML = '<div id="cloud-empty">Drop files or click ⊕ to load</div>';
    } else {
      for (const c of this.viewer.clouds) {
        this.addCloudRow(c.id, c.name, c.count, c.cidx);
      }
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
