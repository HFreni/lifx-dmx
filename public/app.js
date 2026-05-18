// Single-page UI for lifx-dmx. Vanilla JS, no build.
const state = {
  bulbs: [],
  patches: [],
  modes: [],
  universes: [],
  sacn: {},
  hue: { available: false, bridges: [] },
  previews: {},
  dmx: {},
  dirty: false,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// ---- Network -----------------------------------------------------------
async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`${res.status}: ${txt}`);
  }
  return res.json();
}

let ws;
function connectWs() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => setWsStatus('connected', 'good');
  ws.onclose = () => { setWsStatus('disconnected', 'bad'); setTimeout(connectWs, 2000); };
  ws.onerror = () => setWsStatus('error', 'bad');
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'state') {
      Object.assign(state, msg.state);
      renderAll();
    } else if (msg.type === 'tick') {
      state.previews = msg.previews || {};
      state.dmx = msg.dmx || {};
      state.sacn = msg.sacn || {};
      renderTick();
    } else if (msg.type === 'patch-event') {
      pushEvent(msg.event);
    } else if (msg.type === 'lifx-stats') {
      const s = msg.stats || {};
      const el = $('#lifx-rate');
      el.textContent = `${s.rate || 0} pkt/s · ${s.pendingCount || 0} live`;
      el.className = 'pill ' + (s.rate > 25 ? 'pill-warn' : s.rate > 0 ? 'pill-good' : 'pill-idle');
    } else if (msg.type === 'adapter-error') {
      console.warn('adapter-error', msg);
    }
  };
}

function setWsStatus(text, kind) {
  const el = $('#ws-status');
  el.textContent = text;
  el.className = `pill pill-${kind}`;
}

// ---- Patch table -------------------------------------------------------
function renderPatches() {
  const root = $('#patch-rows');
  if (!state.patches.length) {
    root.innerHTML = `<div class="empty-state">No patches yet. Click <strong>+ Add patch</strong> to get started.</div>`;
    return;
  }
  root.innerHTML = '';
  for (const patch of state.patches) {
    root.appendChild(renderPatchRow(patch));
  }
}

function renderPatchRow(patch) {
  const row = document.createElement('div');
  row.className = 'patch-row';
  row.dataset.id = patch.id;

  // Enabled
  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabled.checked = patch.enabled !== false;
  enabled.addEventListener('change', () => { patch.enabled = enabled.checked; markDirty(); });
  row.appendChild(enabled);

  // Bulb selector
  const bulbSel = document.createElement('select');
  bulbSel.innerHTML = '<option value="">— select —</option>' +
    state.bulbs.map((b) => `<option value="${b.id}" ${b.id === patch.bulbId ? 'selected' : ''}>${b.label} [${b.vendor}]</option>`).join('');
  if (patch.bulbId && !state.bulbs.find((b) => b.id === patch.bulbId)) {
    const opt = document.createElement('option');
    opt.value = patch.bulbId;
    opt.textContent = `${patch.bulbId} (offline)`;
    opt.selected = true;
    bulbSel.appendChild(opt);
  }
  bulbSel.addEventListener('change', () => { patch.bulbId = bulbSel.value; markDirty(); });
  row.appendChild(bulbSel);

  // Universe
  const uni = document.createElement('input');
  uni.type = 'number'; uni.min = 1; uni.max = 63999; uni.value = patch.universe;
  uni.addEventListener('change', () => { patch.universe = Math.max(1, Math.min(63999, Number(uni.value) || 1)); markDirty(); });
  row.appendChild(uni);

  // Address
  const addr = document.createElement('input');
  addr.type = 'number'; addr.min = 1; addr.max = 512; addr.value = patch.address;
  addr.addEventListener('change', () => { patch.address = Math.max(1, Math.min(512, Number(addr.value) || 1)); markDirty(); });
  row.appendChild(addr);

  // Mode
  const mode = document.createElement('select');
  mode.innerHTML = state.modes.map((m) => `<option value="${m.id}" ${m.id === patch.mode ? 'selected' : ''}>${m.label}</option>`).join('');
  mode.addEventListener('change', () => { patch.mode = mode.value; markDirty(); });
  row.appendChild(mode);

  // Preview swatch
  const sw = document.createElement('div');
  sw.className = 'swatch';
  sw.id = `swatch-${patch.id}`;
  row.appendChild(sw);

  // Label
  const label = document.createElement('input');
  label.type = 'text'; label.value = patch.label || ''; label.placeholder = 'optional';
  label.addEventListener('change', () => { patch.label = label.value; markDirty(); });
  row.appendChild(label);

  // Hold-through-blackout (ms)
  const hold = document.createElement('input');
  hold.type = 'number'; hold.min = 0; hold.max = 5000; hold.step = 50;
  hold.value = patch.holdMs ?? 250;
  hold.title = 'Hold-through-blackout: ignore brightness drops to <5% for this many ms. 0 = disabled.';
  hold.addEventListener('change', () => { patch.holdMs = Math.max(0, Math.min(5000, Number(hold.value) || 0)); markDirty(); });
  row.appendChild(hold);

  // Actions
  const actions = document.createElement('div');
  actions.style.display = 'flex'; actions.style.gap = '4px';
  const idBtn = document.createElement('button');
  idBtn.className = 'small';
  idBtn.textContent = 'ID';
  idBtn.title = 'Identify (flash bulb)';
  idBtn.addEventListener('click', () => identify(patch.bulbId));
  const delBtn = document.createElement('button');
  delBtn.className = 'small danger';
  delBtn.textContent = '✕';
  delBtn.addEventListener('click', () => removePatch(patch.id));
  actions.appendChild(idBtn);
  actions.appendChild(delBtn);
  row.appendChild(actions);

  return row;
}

function addPatch() {
  const id = 'p_' + Math.random().toString(36).slice(2, 10);
  state.patches.push({
    id, bulbId: state.bulbs[0]?.id || '', universe: 1, address: nextFreeAddress(1),
    mode: 'rgb', enabled: true, label: '', holdMs: 250,
  });
  markDirty();
  renderPatches();
}

function nextFreeAddress(universe) {
  // dumb heuristic: highest used + biggest channel mode size, or 1
  const used = state.patches.filter((p) => p.universe === universe).map((p) => {
    const m = state.modes.find((mm) => mm.id === p.mode);
    return p.address + (m ? m.channels : 1) - 1;
  });
  if (!used.length) return 1;
  return Math.min(512, Math.max(...used) + 1);
}

function removePatch(id) {
  state.patches = state.patches.filter((p) => p.id !== id);
  markDirty();
  renderPatches();
}

function markDirty() {
  state.dirty = true;
  const btn = $('#btn-save-patches');
  btn.textContent = 'Save *';
}

async function savePatches() {
  const saved = await fetchJson('/api/patches', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state.patches),
  });
  state.patches = saved;
  state.dirty = false;
  $('#btn-save-patches').textContent = 'Save';
  renderPatches();
}

async function identify(bulbId) {
  if (!bulbId) return;
  await fetchJson('/api/identify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bulbId }),
  });
}

// ---- Bulbs list --------------------------------------------------------
function renderBulbs() {
  const root = $('#bulbs-list');
  if (!state.bulbs.length) {
    root.innerHTML = `<div class="empty-state">No bulbs found yet. LIFX bulbs are auto-discovered. Pair a Hue bridge below to add Hue lights.</div>`;
  } else {
    root.innerHTML = '';
    for (const b of state.bulbs) {
      const row = document.createElement('div');
      row.className = 'bulb-row';
      row.innerHTML = `
        <span class="dot ${b.online ? '' : 'off'}"></span>
        <span><span class="label">${escapeHtml(b.label)}</span><span class="addr">${escapeHtml(b.id)}</span></span>
        <span class="vendor ${b.vendor}">${b.vendor}</span>
        <button class="small">Identify</button>
      `;
      row.querySelector('button').addEventListener('click', () => identify(b.id));
      root.appendChild(row);
    }
  }
  $('#bulb-count').textContent = `${state.bulbs.length} bulb${state.bulbs.length === 1 ? '' : 's'}`;
}

// ---- Universes / sACN status ------------------------------------------
function renderUniverses() {
  const root = $('#universe-list');
  if (!state.universes.length) {
    root.innerHTML = `<div class="empty-state">No universes — add a patch to begin listening.</div>`;
    return;
  }
  root.innerHTML = '';
  for (const u of state.universes) {
    const status = state.sacn[u] || {};
    const active = status.active;
    const sources = status.sources || [];
    const winner = status.winner;
    const sourceText = sources.length
      ? sources.map((s) => `${s.name || '?'}@p${s.priority}${s.name === winner ? '★' : ''}`).join(', ')
      : '—';
    const row = document.createElement('div');
    row.className = 'universe-row';
    row.innerHTML = `
      <span>U${u} <span class="pill pill-${active ? 'good' : 'idle'}">${active ? 'active' : 'idle'}</span> <span class="source">${status.packetCount || 0} pkt</span></span>
      <span class="source" title="${escapeHtml(sourceText)}">src: ${escapeHtml(sourceText)}</span>
    `;
    root.appendChild(row);
  }

  // Aggregate top-bar status
  const anyActive = state.universes.some((u) => state.sacn[u] && state.sacn[u].active);
  const pill = $('#sacn-status');
  if (!state.universes.length) { pill.textContent = 'sACN idle'; pill.className = 'pill pill-idle'; }
  else if (anyActive) { pill.textContent = 'sACN live'; pill.className = 'pill pill-good'; }
  else { pill.textContent = 'sACN waiting'; pill.className = 'pill pill-warn'; }
}

// ---- Hue bridges -------------------------------------------------------
function renderHue() {
  const root = $('#hue-bridges');
  if (!state.hue.available) {
    root.innerHTML = `<div class="empty-state">node-hue-api not installed. Run <code>npm install</code> to enable Hue support.</div>`;
    return;
  }
  if (!state.hue.bridges.length) {
    root.innerHTML = `<div class="empty-state">No bridges paired. Click <strong>Discover</strong> or pair manually below.</div>`;
    return;
  }
  root.innerHTML = '';
  for (const b of state.hue.bridges) {
    const row = document.createElement('div');
    row.className = 'bridge-row';
    row.innerHTML = `
      <div>
        <div class="name">${escapeHtml(b.name)}</div>
        <div class="ip">${escapeHtml(b.ip)} · ${b.lightCount} lights</div>
      </div>
      <button class="small danger">Remove</button>
    `;
    row.querySelector('button').addEventListener('click', () => removeBridge(b.id));
    root.appendChild(row);
  }
}

async function discoverHue() {
  const msg = $('#hue-pair-msg');
  const root = $('#hue-discovered');
  msg.textContent = 'Discovering…';
  msg.className = 'msg';
  root.innerHTML = '';
  try {
    const found = await fetchJson('/api/hue/discover');
    const pairedIps = new Set(state.hue.bridges.map((b) => b.ip));
    const fresh = found.filter((b) => !pairedIps.has(b.ip));
    if (!found.length) {
      msg.textContent = 'No bridges found on the local network.';
      return;
    }
    if (!fresh.length) {
      msg.textContent = `${found.length} bridge(s) found, all already paired.`;
      msg.className = 'msg success';
      return;
    }
    msg.innerHTML = `Found ${fresh.length} unpaired bridge(s). <strong>Press the round link button on the bridge, then click Pair within 30 seconds.</strong>`;
    for (const b of fresh) {
      const row = document.createElement('div');
      row.className = 'bridge-row';
      row.innerHTML = `
        <div>
          <div class="name">${escapeHtml(b.name)}</div>
          <div class="ip">${escapeHtml(b.ip)} · ${escapeHtml(b.id)}</div>
        </div>
        <button class="primary small">Pair</button>
      `;
      row.querySelector('button').addEventListener('click', () => pairHueIp(b.ip, row));
      root.appendChild(row);
    }
  } catch (e) {
    msg.textContent = e.message;
    msg.className = 'msg error';
  }
}

async function pairHueIp(ip, row) {
  const msg = $('#hue-pair-msg');
  msg.textContent = `Pairing with ${ip}…`;
  msg.className = 'msg';
  if (row) row.querySelector('button').textContent = 'Pairing…';
  try {
    const entry = await fetchJson('/api/hue/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip }),
    });
    msg.textContent = `Paired with ${entry.name} (${entry.ip}). Lights will appear shortly.`;
    msg.className = 'msg success';
    if (row) row.remove();
  } catch (e) {
    msg.textContent = e.message;
    msg.className = 'msg error';
    if (row) row.querySelector('button').textContent = 'Retry';
  }
}

async function pairHue() {
  const ip = $('#hue-ip').value.trim();
  if (!ip) return;
  await pairHueIp(ip, null);
  $('#hue-ip').value = '';
}

async function removeBridge(id) {
  if (!confirm('Remove bridge? Existing patches for its lights will stop working.')) return;
  await fetchJson('/api/hue/bridges/' + encodeURIComponent(id), { method: 'DELETE' });
}

// ---- DMX monitor -------------------------------------------------------
function renderDmxMonitor() {
  const root = $('#dmx-monitor');
  const universes = Object.keys(state.dmx).map(Number).sort((a, b) => a - b);
  if (!universes.length) {
    root.innerHTML = `<div class="empty-state">No DMX traffic yet.</div>`;
    return;
  }
  // Reuse blocks where possible
  root.innerHTML = '';
  for (const u of universes) {
    const slots = state.dmx[u] || [];
    const block = document.createElement('div');
    block.className = 'dmx-uni-block';
    const bars = slots.map((v, i) => {
      const pct = (v / 255) * 100;
      return `<div class="dmx-bar" style="opacity:${0.25 + 0.75 * (v/255)}"><span class="v">${i+1}</span></div>`;
    }).join('');
    block.innerHTML = `<div class="head">Universe ${u} · ${slots.length} slots shown</div><div class="dmx-bars">${bars}</div>`;
    root.appendChild(block);
  }
}

// ---- Tick (live previews) ---------------------------------------------
function renderTick() {
  for (const patch of state.patches) {
    const prev = state.previews[patch.id];
    const swatch = document.getElementById(`swatch-${patch.id}`);
    if (!swatch) continue;
    if (!prev) {
      swatch.style.background = '#000';
      swatch.classList.add('stale');
    } else {
      swatch.style.background = hsbkToCss(prev.hsbk);
      swatch.classList.toggle('stale', Date.now() - prev.time > 1000);
    }
  }
  renderUniverses();
  if (document.querySelector('details[open] #dmx-monitor')) renderDmxMonitor();
}

function hsbkToCss(hsbk) {
  const h = hsbk.hue;
  const s = hsbk.saturation;
  const b = hsbk.brightness;
  // Approximate: blend HSL with kelvin tint when desaturated
  if (s < 5) {
    // pure white-ish: derive RGB from kelvin
    const k = hsbk.kelvin;
    const { r, g, b: bl } = kelvinToRgb(k);
    const m = b / 100;
    return `rgb(${Math.round(r*m)}, ${Math.round(g*m)}, ${Math.round(bl*m)})`;
  }
  return `hsl(${h.toFixed(1)}, ${s.toFixed(0)}%, ${(b/2).toFixed(0)}%)`;
}

function kelvinToRgb(kelvin) {
  // simple Tanner Helland approximation
  const t = kelvin / 100;
  let r, g, b;
  if (t <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(t) - 161.1195681661;
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    b = 255;
  }
  return {
    r: Math.max(0, Math.min(255, r)),
    g: Math.max(0, Math.min(255, g)),
    b: Math.max(0, Math.min(255, b)),
  };
}

// ---- Event log ---------------------------------------------------------
const eventLog = [];
function pushEvent(ev) {
  eventLog.unshift(ev);
  if (eventLog.length > 100) eventLog.pop();
  renderEventLog();
}

function renderEventLog() {
  const root = $('#event-log');
  if (!root) return;
  if (!eventLog.length) {
    root.innerHTML = '<div class="empty-state">No HSBK changes yet. Move a fader on your console.</div>';
    return;
  }
  root.innerHTML = eventLog.map((ev) => {
    const t = new Date(ev.time);
    const ts = `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}.${String(t.getMilliseconds()).padStart(3,'0')}`;
    const css = hsbkToCss(ev.hsbk);
    const ch = ev.channels.map((v) => v.toString().padStart(3, ' ')).join(' ');
    const hsbkStr = `H${ev.hsbk.hue.toFixed(0).padStart(3)} S${ev.hsbk.saturation.toFixed(0).padStart(3)} B${ev.hsbk.brightness.toFixed(1).padStart(5)} K${ev.hsbk.kelvin.toFixed(0)}`;
    const src = ev.source ? `${escapeHtml(ev.source.name)}@p${ev.source.priority} ${ev.source.cid || ''}` : '—';
    const suppressed = ev.suppressed ? '<span style="color:var(--warn);margin-left:6px;">held</span>' : '';
    return `<div class="event-row" style="${ev.suppressed ? 'opacity:0.55;' : ''}">
      <span class="t">${ts}</span>
      <span class="sw" style="background:${hsbkToCss(ev.applied || ev.hsbk)}"></span>
      <span class="label">${escapeHtml(ev.patchLabel || '')}${suppressed}<br><span style="color:var(--fg-dim);font-size:10px">${src}</span></span>
      <span class="ch">[${ch}]</span>
      <span class="hsbk">${hsbkStr}</span>
    </div>`;
  }).join('');
}

function pad(n) { return String(n).padStart(2, '0'); }

// ---- Misc --------------------------------------------------------------
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderAll() {
  renderPatches();
  renderBulbs();
  renderUniverses();
  renderHue();
}

// ---- Boot --------------------------------------------------------------
async function boot() {
  $('#btn-add-patch').addEventListener('click', addPatch);
  $('#btn-save-patches').addEventListener('click', savePatches);
  $('#btn-refresh-bulbs').addEventListener('click', async () => {
    state.bulbs = await fetchJson('/api/bulbs');
    renderBulbs();
    renderPatches();
  });
  $('#btn-discover-hue').addEventListener('click', discoverHue);
  $('#btn-pair-hue').addEventListener('click', pairHue);

  try {
    Object.assign(state, await fetchJson('/api/state'));
    renderAll();
    const existing = await fetchJson('/api/events?limit=100');
    for (const ev of existing) eventLog.unshift(ev);
    eventLog.length = Math.min(eventLog.length, 100);
    renderEventLog();
  } catch (e) {
    console.error(e);
  }
  connectWs();
}

boot();
