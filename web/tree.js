import { CLOUD_HEX, fmtN } from './app.js';

/**
 * Model tree — the viewport overlay listing everything actually on screen.
 *
 * The sidebar's Clouds panel lists loaded *files*; this lists rendered *objects*,
 * which is a different set: a bag probe frame is on screen without being a file,
 * and a Poisson surface is a second object sharing one cloud's slot. Each row
 * carries its own show/hide toggle so you can isolate one part of the scene
 * without touching the panels.
 */
// Row labels and titles are file-derived, so they can carry quotes or angle
// brackets that would break out of the attribute or tag they land in.
const esc = str => String(str).replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

export class ModelTree {
  constructor(viewer) {
    this.viewer = viewer;
    this.el     = document.getElementById('model-tree');
    this.body   = document.getElementById('mt-body');

    document.getElementById('mt-header').addEventListener('click', () => {
      this.el.classList.toggle('collapsed');
    });

    // The tree sits inside #viewport, whose handlers drive the camera — swallow
    // events here so clicking a row never starts a look/orbit drag.
    ['mousedown','mouseup','click','dblclick','wheel','contextmenu'].forEach(ev => {
      this.el.addEventListener(ev, e => e.stopPropagation());
    });

    this.refresh();
  }

  refresh() {
    const v    = this.viewer;
    const rows = [];

    for (const c of v.clouds) {
      rows.push({
        key:     `cloud:${c.id}`,
        label:   c.name,
        count:   c.pts.length / 3,
        color:   CLOUD_HEX[c.cidx % CLOUD_HEX.length],
        on:      c.visible,
        select:  () => v.sidebar._select(c.id),
        toggle:  on => v.setVisible(c.id, on),
        remove:  () => v.removeCloud(c.id),
        rmTitle: `Unload "${c.name}"`,
        selected: v.sidebar?.selId === c.id,
      });

      const m = v.meshes[c.id];
      if (m) {
        rows.push({
          key:    `mesh:${c.id}`,
          label:  'surface mesh',
          count:  m.meshObj.geometry.index ? m.meshObj.geometry.index.count / 3 : 0,
          child:  true,
          on:     m.meshObj.visible,
          toggle: on => { m.meshObj.visible = on; if (!on) m.wireObj.visible = false; },
          remove:  () => v.removeMeshForCloud(c.id),
          rmTitle: 'Remove surface mesh (keeps the cloud)',
        });
      }
    }

    if (v.bagMesh) {
      const frames = v.bagAccum ? ` · accumulated` : '';
      rows.push({
        key:    'bag',
        label:  `bag frame ${v.bagN + 1}/${v.bagTotal}${frames}`,
        count:  v.bagMesh.geometry.attributes.position.count,
        color:  '#8888ff',
        on:     v.bagVisible,
        toggle: on => v.setBagVisible(on),
        remove:  () => v.unloadBag(),
        rmTitle: 'Unload the bag frame',
      });
    }

    this.el.classList.toggle('empty', rows.length === 0);
    if (!rows.length) { this.body.innerHTML = ''; return; }

    document.getElementById('mt-count').textContent =
      `${rows.filter(r => r.on).length}/${rows.length}`;

    this.body.innerHTML = '';
    for (const r of rows) {
      const row = document.createElement('div');
      row.className = 'mt-row' + (r.child ? ' child' : '') +
                      (r.on ? '' : ' off') + (r.selected ? ' selected' : '');
      row.title = `${r.label} — eye shows / hides, × unloads`;
      row.innerHTML =
        `<button class="mt-eye" title="Show / hide">${r.on ? '◉' : '○'}</button>` +
        (r.color ? `<span class="mt-dot" style="background:${r.color}"></span>` : '') +
        `<span class="mt-name">${esc(r.label)}</span>` +
        `<span class="mt-count">${fmtN(Math.round(r.count))}</span>` +
        (r.remove ? `<button class="mt-x" title="${esc(r.rmTitle)}">×</button>` : '');

      row.querySelector('.mt-eye').addEventListener('click', e => {
        e.stopPropagation();
        r.toggle(!r.on);
        this.refresh();
      });

      // The remover runs after the row's own click handler is skipped, so
      // unloading never also selects the row it just deleted.
      row.querySelector('.mt-x')?.addEventListener('click', e => {
        e.stopPropagation();
        r.remove();
        this.refresh();
      });
      if (r.select) row.addEventListener('click', () => r.select());   // refreshes via the sidebar

      this.body.appendChild(row);
    }
  }
}
