// LIFX adapter — pure raw UDP, no lifx-lan-client. Discovery, labels and SetColor
// all go through the same socket so we have full control over what hits the bulb.
const EventEmitter = require('events');
const { LifxClient } = require('./lifx-protocol');

const PREFIX = 'lifx';
const TICK_MS = 100;       // 10 Hz per bulb — well under LIFX's 20Hz max, leaves headroom
const FADE_MS = TICK_MS * 3; // 300ms interpolation > tick interval, so the bulb is always smoothly fading

class LifxAdapter extends EventEmitter {
  constructor() {
    super();
    this.client = new LifxClient();
    this.bulbs = new Map();   // mac -> { id, label, address, online, mac }
    this.pending = new Map(); // mac -> hsbk
    this.lastSent = new Map();// mac -> hsbk
    this._tickTimer = null;
    this._lastSendCount = 0;
  }

  start() {
    this.client.on('error', (err) => this.emit('error', err));
    this.client.on('bulb-added', (b) => this._onAdded(b));
    this.client.on('bulb-updated', (b) => this._onUpdated(b));
    this.client.on('bulb-removed', (mac) => {
      this.bulbs.delete(mac);
      this.pending.delete(mac);
      this.lastSent.delete(mac);
      this.emit('bulb-removed', `${PREFIX}:${mac}`);
    });
    this.client.start();
    this._tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  stop() {
    if (this._tickTimer) clearInterval(this._tickTimer);
    this.client.stop();
  }

  _onAdded(b) {
    const info = {
      id: `${PREFIX}:${b.mac}`,
      mac: b.mac,
      vendor: PREFIX,
      label: b.label || b.address,
      address: b.address,
      online: true,
    };
    this.bulbs.set(b.mac, info);
    this.emit('bulb-added', this.publicView(info));
  }

  _onUpdated(b) {
    const info = this.bulbs.get(b.mac);
    if (!info) return;
    if (b.label) info.label = b.label;
    if (b.address) info.address = b.address;
    this.emit('bulb-updated', this.publicView(info));
  }

  publicView(info) {
    return { id: info.id, vendor: info.vendor, label: info.label, address: info.address, online: info.online !== false };
  }

  list() {
    return Array.from(this.bulbs.values()).map((b) => this.publicView(b));
  }

  setColor(id, hsbk) {
    const mac = id.startsWith(PREFIX + ':') ? id.slice(PREFIX.length + 1) : id;
    if (!this.bulbs.has(mac)) return;
    this.pending.set(mac, hsbk);
  }

  identify(id) {
    const mac = id.startsWith(PREFIX + ':') ? id.slice(PREFIX.length + 1) : id;
    if (!this.bulbs.has(mac)) return false;
    let count = 0;
    const flash = (on) => {
      this.client.setColor(mac,
        on ? { hue: 0, saturation: 0, brightness: 100, kelvin: 6500 }
           : { hue: 0, saturation: 0, brightness: 5,   kelvin: 3500 },
        0);
    };
    const seq = () => {
      flash(count % 2 === 0);
      count++;
      if (count < 6) setTimeout(seq, 200);
      else {
        const last = this.lastSent.get(mac);
        if (last) this.client.setColor(mac, last, FADE_MS);
      }
    };
    seq();
    return true;
  }

  _tick() {
    for (const [mac, hsbk] of this.pending) {
      const last = this.lastSent.get(mac);
      if (last && hsbkClose(last, hsbk)) continue;
      this.client.setColor(mac, hsbk, FADE_MS);
      this.lastSent.set(mac, { ...hsbk });
    }
  }

  // Diagnostics surface for the UI: show what's actually being shipped.
  diagnostics() {
    const rate = this.client.sampleRate();
    return {
      rate: Math.round(rate * 10) / 10,
      bulbCount: this.bulbs.size,
      pendingCount: this.pending.size,
    };
  }
}

function hsbkClose(a, b) {
  return Math.abs(a.hue - b.hue) < 0.5 &&
         Math.abs(a.saturation - b.saturation) < 0.3 &&
         Math.abs(a.brightness - b.brightness) < 0.3 &&
         Math.abs(a.kelvin - b.kelvin) < 25;
}

module.exports = LifxAdapter;
