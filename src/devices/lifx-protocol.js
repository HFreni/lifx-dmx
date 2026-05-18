// Minimal LIFX LAN protocol — just enough to discover bulbs and drive color.
//
// Packet header (36 bytes):
//   Frame (8):        size(2), proto+flags(2), source(4)
//   FrameAddr (16):   target(8), reserved(6), res/ack(1), seq(1)
//   ProtocolHdr (12): reserved(8), type(2), reserved(2)
//
// Message types we use:
//   GetService    = 2   (broadcast, no payload)
//   StateService  = 3   (response: service + port)
//   GetLabel      = 23  (no payload)
//   StateLabel    = 25  (response: 32-byte label)
//   SetColor      = 102 (payload: reserved(1), HSBK(8), duration(4))

const dgram = require('dgram');
const EventEmitter = require('events');

const LIFX_PORT = 56700;
const SOURCE_ID = 0x4c490001; // arbitrary "LI" tag, must be non-zero so responses come back to us

const Type = { GetService: 2, StateService: 3, GetLabel: 23, StateLabel: 25, SetColor: 102 };

function buildHeader({ size, type, target, tagged = false, ackRequired = false, resRequired = false, sequence = 0 }) {
  const buf = Buffer.alloc(36);
  buf.writeUInt16LE(size, 0);

  // protocol(1024) | addressable(1<<12) | tagged(0/1<<13) | origin(0)
  let frameFlags = 1024 | (1 << 12);
  if (tagged) frameFlags |= (1 << 13);
  buf.writeUInt16LE(frameFlags, 2);

  buf.writeUInt32LE(SOURCE_ID, 4);

  if (target) {
    const clean = target.replace(/[^0-9a-fA-F]/g, '');
    Buffer.from(clean, 'hex').copy(buf, 8);
  }
  // target bytes 14-15 zero, 16-21 reserved zero
  let flags = 0;
  if (resRequired) flags |= 0x01;
  if (ackRequired) flags |= 0x02;
  buf.writeUInt8(flags, 22);
  buf.writeUInt8(sequence & 0xff, 23);
  // reserved 24-31
  buf.writeUInt16LE(type, 32);
  // reserved 34-35
  return buf;
}

function buildSetColor({ targetMac, hue, saturation, brightness, kelvin, duration = 0, sequence = 0 }) {
  const size = 36 + 13;
  const buf = Buffer.alloc(size);
  buildHeader({ size, type: Type.SetColor, target: targetMac, sequence }).copy(buf);
  buf.writeUInt8(0, 36);
  buf.writeUInt16LE(clamp16(hue), 37);
  buf.writeUInt16LE(clamp16(saturation), 39);
  buf.writeUInt16LE(clamp16(brightness), 41);
  buf.writeUInt16LE(clampKelvin(kelvin), 43);
  buf.writeUInt32LE(Math.max(0, duration | 0), 45);
  return buf;
}

function buildGetService() {
  return buildHeader({ size: 36, type: Type.GetService, tagged: true });
}

function buildGetLabel(targetMac) {
  return buildHeader({ size: 36, type: Type.GetLabel, target: targetMac, resRequired: true });
}

function parseHeader(buf) {
  if (buf.length < 36) return null;
  const size = buf.readUInt16LE(0);
  const targetBytes = buf.slice(8, 14);
  const target = targetBytes.toString('hex');
  const type = buf.readUInt16LE(32);
  const sequence = buf.readUInt8(23);
  return { size, target, type, sequence };
}

function clamp16(v) { v = Math.round(v); return v < 0 ? 0 : v > 65535 ? 65535 : v; }
function clampKelvin(v) { v = Math.round(v); return v < 1500 ? 1500 : v > 9000 ? 9000 : v; }

// --- Sender + Discovery ---------------------------------------------------

class LifxClient extends EventEmitter {
  constructor() {
    super();
    this.bulbs = new Map(); // mac -> { mac, address, label, lastSeen, port }
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.broadcastAddress = '255.255.255.255';
    this.discoveryInterval = 30_000; // 30s — quiet discovery so it doesn't trample live traffic
    this.staleAfterMs = 90_000;
    this._sendCounter = 0;
    this._lastRateSample = Date.now();
    this._rate = 0;
  }

  start() {
    this.socket.on('error', (err) => this.emit('error', err));
    this.socket.on('message', (msg, rinfo) => this._onMessage(msg, rinfo));
    this.socket.bind(0, () => {
      try { this.socket.setBroadcast(true); } catch (e) { this.emit('error', e); }
      this._discover();
      this._timer = setInterval(() => this._discover(), this.discoveryInterval);
    });
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    try { this.socket.close(); } catch (_) {}
  }

  _discover() {
    try {
      this.socket.send(buildGetService(), LIFX_PORT, this.broadcastAddress);
    } catch (e) { this.emit('error', e); }

    // Drop bulbs we haven't heard from in a while
    const cutoff = Date.now() - this.staleAfterMs;
    for (const [mac, info] of this.bulbs) {
      if (info.lastSeen < cutoff) {
        this.bulbs.delete(mac);
        this.emit('bulb-removed', mac);
      }
    }
  }

  _onMessage(buf, rinfo) {
    const hdr = parseHeader(buf);
    if (!hdr) return;
    const mac = hdr.target;

    if (hdr.type === Type.StateService) {
      // payload: service(1) + port(4 LE)
      const service = buf.readUInt8(36);
      const port = buf.readUInt32LE(37);
      if (service !== 1) return; // 1 = UDP
      const existing = this.bulbs.get(mac);
      if (!existing) {
        const info = { mac, address: rinfo.address, port, label: rinfo.address, lastSeen: Date.now() };
        this.bulbs.set(mac, info);
        // ask for the label
        try { this.socket.send(buildGetLabel(mac), info.port, info.address); } catch (e) { this.emit('error', e); }
        this.emit('bulb-added', info);
      } else {
        existing.address = rinfo.address;
        existing.port = port;
        existing.lastSeen = Date.now();
      }
    } else if (hdr.type === Type.StateLabel) {
      // payload: label (32 bytes UTF-8, null-padded)
      const label = buf.slice(36, 68).toString('utf8').replace(/\0+$/, '').trim();
      const info = this.bulbs.get(mac);
      if (info && label && info.label !== label) {
        info.label = label;
        info.lastSeen = Date.now();
        this.emit('bulb-updated', info);
      }
    }
  }

  // Fire-and-forget SetColor.
  setColor(mac, hsbk, durationMs = 0) {
    const info = this.bulbs.get(mac);
    if (!info) return false;
    const pkt = buildSetColor({
      targetMac: mac,
      hue: (hsbk.hue / 360) * 65535,
      saturation: (hsbk.saturation / 100) * 65535,
      brightness: (hsbk.brightness / 100) * 65535,
      kelvin: hsbk.kelvin,
      duration: durationMs,
    });
    this.socket.send(pkt, info.port, info.address, (err) => {
      if (err) this.emit('error', err);
    });
    this._sendCounter++;
    return true;
  }

  list() {
    return Array.from(this.bulbs.values()).map((b) => ({ ...b }));
  }

  // Returns send rate (packets/sec) since last call.
  sampleRate() {
    const now = Date.now();
    const dt = (now - this._lastRateSample) / 1000;
    const rate = dt > 0 ? this._sendCounter / dt : 0;
    this._sendCounter = 0;
    this._lastRateSample = now;
    this._rate = rate;
    return rate;
  }
}

module.exports = { LifxClient, buildSetColor, buildGetService, buildGetLabel, parseHeader, Type, LIFX_PORT };
