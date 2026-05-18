const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

const SacnReceiver = require('./sacn');
const DeviceRegistry = require('./devices');
const LifxAdapter = require('./devices/lifx');
const HueAdapter = require('./devices/hue');
const Patcher = require('./patcher');
const JsonStore = require('./store');
const { MODES } = require('./converter');

const PORT = Number(process.env.PORT) || 3737;
// When running as a pkg single-file binary, __dirname points into the read-only
// snapshot, so writes fail. Drop runtime state next to the executable instead.
const DATA_DIR = process.pkg
  ? path.join(path.dirname(process.execPath), 'data')
  : path.join(__dirname, '..', 'data');

const patchesStore = new JsonStore(path.join(DATA_DIR, 'patches.json'), []);
const hueBridgeStore = new JsonStore(path.join(DATA_DIR, 'hue-bridges.json'), []);

// --- Wire devices ---------------------------------------------------------
const registry = new DeviceRegistry();
const lifx = new LifxAdapter();
registry.register('lifx', lifx);
lifx.start();

const hue = new HueAdapter({
  getBridges: async () => hueBridgeStore.read(),
  saveBridges: async (arr) => hueBridgeStore.write(arr),
});
if (hue.available()) {
  registry.register('hue', hue);
  hue.start().catch((e) => console.error('[hue] start', e.message));
} else {
  console.warn('[hue] node-hue-api not installed; Hue support disabled');
}

// --- sACN + patcher -------------------------------------------------------
const sacn = new SacnReceiver();
const patcher = new Patcher(sacn, registry);
patcher.setPatches(patchesStore.read());

sacn.on('error', (err) => console.error('[sacn]', err.message));
sacn.on('listening', (u) => console.log(`[sacn] listening universe ${u}`));

// --- HTTP API -------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '512kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/state', (req, res) => {
  res.json({
    bulbs: registry.list(),
    patches: patcher.getPatches(),
    modes: serializeModes(),
    universes: sacn.getUniverses(),
    sacn: sacn.getStatus(),
    hue: {
      available: hue.available(),
      bridges: hue.available() ? hue.listBridges() : [],
    },
  });
});

app.get('/api/bulbs', (req, res) => res.json(registry.list()));
app.get('/api/modes', (req, res) => res.json(serializeModes()));

app.get('/api/patches', (req, res) => res.json(patcher.getPatches()));
app.put('/api/patches', (req, res) => {
  if (!Array.isArray(req.body)) return res.status(400).json({ error: 'expected array' });
  patcher.setPatches(req.body);
  patchesStore.write(patcher.getPatches());
  broadcastState();
  res.json(patcher.getPatches());
});

app.post('/api/identify', (req, res) => {
  const { bulbId } = req.body || {};
  if (!bulbId) return res.status(400).json({ error: 'bulbId required' });
  const ok = registry.identify(bulbId);
  res.json({ ok: !!ok });
});

// Hue management
app.get('/api/hue/discover', async (req, res) => {
  if (!hue.available()) return res.status(501).json({ error: 'Hue not available' });
  res.json(await hue.discoverBridges());
});

app.post('/api/hue/pair', async (req, res) => {
  if (!hue.available()) return res.status(501).json({ error: 'Hue not available' });
  const { ip } = req.body || {};
  if (!ip) return res.status(400).json({ error: 'ip required' });
  try {
    const entry = await hue.pairBridge(ip);
    broadcastState();
    res.json(entry);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/events', (req, res) => {
  res.json(patcher.getEventLog(Number(req.query.limit) || 100));
});

app.delete('/api/hue/bridges/:id', async (req, res) => {
  if (!hue.available()) return res.status(501).json({ error: 'Hue not available' });
  await hue.removeBridge(req.params.id);
  broadcastState();
  res.json({ ok: true });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// --- WebSocket broadcast --------------------------------------------------
wss.on('connection', (ws) => {
  send(ws, { type: 'state', state: snapshot() });
});

registry.on('changed', () => broadcastState());
registry.on('adapter-error', (e) => broadcast({ type: 'adapter-error', ...e }));

patcher.onEvent = (event) => broadcast({ type: 'patch-event', event });

function snapshot() {
  return {
    bulbs: registry.list(),
    patches: patcher.getPatches(),
    modes: serializeModes(),
    universes: sacn.getUniverses(),
    sacn: sacn.getStatus(),
    hue: {
      available: hue.available(),
      bridges: hue.available() ? hue.listBridges() : [],
    },
  };
}

function broadcastState() {
  broadcast({ type: 'state', state: snapshot() });
}

function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const ws of wss.clients) {
    if (ws.readyState === 1) ws.send(s);
  }
}

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

// Throttled live-preview ticks: DMX snippets + per-patch HSBK previews
setInterval(() => {
  if (wss.clients.size === 0) return;
  const previews = patcher.getPreviews();
  const dmxByUniverse = {};
  for (const u of sacn.getUniverses()) {
    dmxByUniverse[u] = sacn.getSlots(u, 1, 64); // first 64 slots is enough for the UI
  }
  broadcast({
    type: 'tick',
    previews,
    dmx: dmxByUniverse,
    sacn: sacn.getStatus(),
  });
}, 100);

// Slower broadcast for LIFX send-rate diagnostics (sampleRate consumes the counter,
// so calling it once per second gives us a stable packets-per-second number).
setInterval(() => {
  if (wss.clients.size === 0) return;
  if (lifx && lifx.diagnostics) {
    broadcast({ type: 'lifx-stats', stats: lifx.diagnostics() });
  }
}, 1000);

function serializeModes() {
  return Object.entries(MODES).map(([id, m]) => ({ id, label: m.label, channels: m.channels }));
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use.\n  Run with a different port:  PORT=4000 npm start\n`);
    process.exit(1);
  }
  console.error('[server]', err);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`lifx-dmx listening on http://localhost:${PORT}`);
});

// graceful shutdown
function shutdown() {
  console.log('\nshutting down…');
  try { lifx.stop(); } catch (_) {}
  try { hue.stop(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
