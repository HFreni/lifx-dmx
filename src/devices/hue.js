// Philips Hue adapter: bridge pairing + light discovery via node-hue-api,
// throttled per-light updates via local CLIP API (~10 Hz max — Hue's published rate limit).

const EventEmitter = require('events');

const PREFIX = 'hue';
const TICK_MS = 100; // 10 Hz per light, the Hue local API rate limit

let hueApi;
try { hueApi = require('node-hue-api'); } catch (_) { hueApi = null; }

class HueAdapter extends EventEmitter {
  constructor(configStore) {
    super();
    this.configStore = configStore; // { getBridges(), saveBridges(arr) }
    this.bridges = new Map(); // bridgeId -> { ip, username, api, lights: Map(lightId -> info) }
    this.bulbs = new Map(); // shortId(`${bridgeId}/${lightId}`) -> info
    this.pending = new Map(); // shortId -> hsbk
    this.lastSent = new Map(); // shortId -> hsbk
    this._tickTimer = null;
  }

  available() {
    return !!hueApi;
  }

  async start() {
    if (!hueApi) {
      this.emit('error', new Error('node-hue-api not installed; Hue support disabled'));
      return;
    }
    const saved = await this.configStore.getBridges();
    for (const b of saved) {
      try { await this._connectBridge(b); } catch (e) {
        this.emit('error', new Error(`Hue bridge ${b.ip}: ${e.message}`));
      }
    }
    this._tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  stop() {
    if (this._tickTimer) clearInterval(this._tickTimer);
  }

  async discoverBridges() {
    if (!hueApi) return [];
    const seen = new Map(); // ip -> info
    const collect = (b) => {
      const ip = b.ipaddress || b.internalipaddress;
      if (!ip || seen.has(ip)) return;
      const bridgeid = (b.config && b.config.bridgeid) || (b.model && b.model.serial) || ip;
      seen.set(ip, {
        id: bridgeid,
        ip,
        name: (b.config && b.config.name) || b.name || 'Hue Bridge',
        modelid: (b.config && b.config.modelid) || (b.model && b.model.number),
      });
    };

    // mDNS works on local network without phoning home; preferred.
    try {
      const mdns = await hueApi.discovery.mdnsSearch(5000);
      (mdns || []).forEach(collect);
    } catch (e) { this.emit('error', new Error(`Hue mDNS: ${e.message}`)); }

    // Fall back to Hue's cloud N-UPnP service (requires bridge to have phoned home + internet).
    try {
      const nu = await hueApi.discovery.nupnpSearch();
      (nu || []).forEach(collect);
    } catch (e) { this.emit('error', new Error(`Hue N-UPnP: ${e.message}`)); }

    return Array.from(seen.values());
  }

  async pairBridge(ip) {
    if (!hueApi) throw new Error('node-hue-api not installed');
    const unauth = await hueApi.api.createLocal(ip).connect();
    let created;
    try {
      created = await unauth.users.createUser('lifx-dmx', 'controller');
    } catch (e) {
      const isLink = e && e.getHueErrorType && e.getHueErrorType() === 101;
      if (isLink) throw new Error('Press the link button on the Hue Bridge, then try again within 30 seconds.');
      throw e;
    }
    const username = created.username;
    const auth = await hueApi.api.createLocal(ip).connect(username);
    const cfg = await auth.configuration.getConfiguration();
    const bridgeId = cfg.bridgeid || ip;
    const entry = { id: bridgeId, ip, username, name: cfg.name || 'Hue Bridge' };
    const all = await this.configStore.getBridges();
    const filtered = all.filter((b) => b.id !== bridgeId);
    filtered.push(entry);
    await this.configStore.saveBridges(filtered);
    await this._connectBridge(entry);
    return entry;
  }

  async removeBridge(bridgeId) {
    const all = await this.configStore.getBridges();
    await this.configStore.saveBridges(all.filter((b) => b.id !== bridgeId));
    const b = this.bridges.get(bridgeId);
    if (b) {
      for (const lightId of b.lights.keys()) {
        const shortId = `${bridgeId}/${lightId}`;
        this.bulbs.delete(shortId);
        this.emit('bulb-removed', `${PREFIX}:${shortId}`);
      }
      this.bridges.delete(bridgeId);
    }
  }

  listBridges() {
    return Array.from(this.bridges.values()).map((b) => ({
      id: b.id, ip: b.ip, name: b.name, lightCount: b.lights.size, online: b.online,
    }));
  }

  async _connectBridge(entry) {
    const auth = await hueApi.api.createLocal(entry.ip).connect(entry.username);
    const lights = await auth.lights.getAll();
    const lightMap = new Map();
    const bridge = { ...entry, api: auth, lights: lightMap, online: true };
    this.bridges.set(entry.id, bridge);
    for (const light of lights) {
      const lightId = String(light.id);
      const info = {
        id: `${PREFIX}:${entry.id}/${lightId}`,
        vendor: PREFIX,
        label: `${light.name} (${entry.name})`,
        address: `${entry.ip}#${lightId}`,
        online: !!(light.state && light.state.reachable),
        bridgeId: entry.id,
        lightId,
        capabilities: light.capabilities && light.capabilities.control ? light.capabilities.control : null,
      };
      lightMap.set(lightId, info);
      const shortId = `${entry.id}/${lightId}`;
      this.bulbs.set(shortId, info);
      this.emit('bulb-added', this.publicView(info));
    }
  }

  publicView(info) {
    return {
      id: info.id,
      vendor: info.vendor,
      label: info.label,
      address: info.address,
      online: info.online !== false,
    };
  }

  list() {
    return Array.from(this.bulbs.values()).map((b) => this.publicView(b));
  }

  setColor(id, hsbk) {
    const shortId = id.startsWith(PREFIX + ':') ? id.slice(PREFIX.length + 1) : id;
    if (!this.bulbs.has(shortId)) return;
    this.pending.set(shortId, hsbk);
  }

  async identify(id) {
    const shortId = id.startsWith(PREFIX + ':') ? id.slice(PREFIX.length + 1) : id;
    const info = this.bulbs.get(shortId);
    if (!info) return false;
    const bridge = this.bridges.get(info.bridgeId);
    if (!bridge) return false;
    const { LightState } = hueApi.v3.lightStates;
    const state = new LightState().alertLong();
    try { await bridge.api.lights.setLightState(info.lightId, state); } catch (e) { this.emit('error', e); return false; }
    return true;
  }

  async _tick() {
    if (!hueApi) return;
    const { LightState } = hueApi.v3.lightStates;
    for (const [shortId, hsbk] of this.pending) {
      const info = this.bulbs.get(shortId);
      if (!info) continue;
      const bridge = this.bridges.get(info.bridgeId);
      if (!bridge) continue;
      const last = this.lastSent.get(shortId);
      if (last && hsbkClose(last, hsbk)) continue;
      const state = new LightState();
      const bri = Math.round((hsbk.brightness / 100) * 254);
      if (bri <= 0) {
        state.off();
      } else {
        state.on().bri(Math.max(1, bri)).transitiontime(1); // 100ms transitions
        if (hsbk.saturation > 1) {
          state.hue(Math.round((hsbk.hue / 360) * 65535));
          state.sat(Math.round((hsbk.saturation / 100) * 254));
        } else {
          // Use color temperature when desaturated and bulb supports it
          const mireds = Math.round(1e6 / Math.max(1500, Math.min(9000, hsbk.kelvin)));
          state.ct(Math.max(153, Math.min(500, mireds)));
        }
      }
      try {
        bridge.api.lights.setLightState(info.lightId, state).catch((e) => this.emit('error', e));
      } catch (e) {
        this.emit('error', e);
      }
      this.lastSent.set(shortId, { ...hsbk });
    }
  }
}

function hsbkClose(a, b) {
  return Math.abs(a.hue - b.hue) < 1 &&
         Math.abs(a.saturation - b.saturation) < 0.5 &&
         Math.abs(a.brightness - b.brightness) < 0.5 &&
         Math.abs(a.kelvin - b.kelvin) < 50;
}

module.exports = HueAdapter;
