// Patches: array of { id, bulbId, universe, address, mode, enabled }
// On each sACN packet, look up matching patches and route converted HSBK to the device registry.

const { MODES } = require('./converter');

// Brightness threshold below which we consider a frame "dark" for the hold filter.
// 5% catches the [1,1,1,1] heartbeat (≈0.4% bright) and a true 0% blackout, while
// leaving real low-brightness cues (≥5%) untouched.
const DARK_THRESHOLD = 5;

class Patcher {
  constructor(sacn, registry) {
    this.sacn = sacn;
    this.registry = registry;
    this.patches = [];
    this.lastPreview = new Map();    // patchId -> { hsbk, time } — what's on the bulb
    this.lastChannels = new Map();   // patchId -> last channel array
    this.lastLoggedInput = new Map();// patchId -> last logged input HSBK (for log dedup)
    this.holdState = new Map();     // patchId -> { lastBright, holdingSince }
    // Color memory: a console running an intensity effect drops RGB to 0,0,0, which our
    // RGB→HSV conversion has to map to (H=0, S=0, kelvin=default). Without memory the bulb
    // would briefly travel through warm-white-at-0% before reaching the next colored state,
    // and any imperfect "0% brightness" on the LED hardware is visible as a flash. We keep
    // the last bright frame's H/S/K so that during dark frames only brightness changes.
    this.colorMemory = new Map();   // patchId -> { hue, saturation, kelvin }
    this.eventLog = [];             // ring buffer of significant HSBK changes
    this.maxEvents = 500;
    this.onEvent = null;
    sacn.on('dmx', (universe, slots, source) => this._onDmx(universe, slots, source));
  }

  setPatches(patches) {
    this.patches = patches.map(normalize);
    const universes = Array.from(new Set(this.patches.filter((p) => p.enabled !== false).map((p) => p.universe)));
    this.sacn.setUniverses(universes);
  }

  getPatches() {
    return this.patches;
  }

  getPreview(patchId) {
    return this.lastPreview.get(patchId) || null;
  }

  getPreviews() {
    const out = {};
    for (const [id, v] of this.lastPreview) out[id] = v;
    return out;
  }

  _onDmx(universe, slots, source) {
    const now = Date.now();
    for (const p of this.patches) {
      if (p.enabled === false) continue;
      if (p.universe !== universe) continue;
      const mode = MODES[p.mode];
      if (!mode) continue;
      if (p.address < 1 || p.address + mode.channels - 1 > 512) continue;

      const channels = new Array(mode.channels);
      for (let i = 0; i < mode.channels; i++) {
        const idx = p.address - 1 + i;
        channels[i] = idx < slots.length ? slots[idx] : 0;
      }
      const rawHsbk = mode.convert(channels);

      // Color memorization: preserve hue/saturation/kelvin from the last sufficiently-bright
      // frame so an intensity-effect blackout only affects brightness, not the color the bulb
      // is "set" to. When the next bright frame comes back, the stored color is updated.
      let inputHsbk = rawHsbk;
      if (rawHsbk.brightness >= DARK_THRESHOLD) {
        this.colorMemory.set(p.id, {
          hue: rawHsbk.hue,
          saturation: rawHsbk.saturation,
          kelvin: rawHsbk.kelvin,
        });
      } else {
        const mem = this.colorMemory.get(p.id);
        if (mem) {
          inputHsbk = {
            hue: mem.hue,
            saturation: mem.saturation,
            brightness: rawHsbk.brightness,
            kelvin: mem.kelvin,
          };
        }
      }

      // Hold-through-blackout filter
      let appliedHsbk = inputHsbk;
      let suppressed = false;
      if (p.holdMs > 0) {
        const state = this.holdState.get(p.id) || { lastBright: null, holdingSince: null };
        const isDark = inputHsbk.brightness < DARK_THRESHOLD;

        if (!isDark) {
          state.lastBright = inputHsbk;
          state.holdingSince = null;
        } else if (state.lastBright) {
          if (state.holdingSince === null) state.holdingSince = now;
          if (now - state.holdingSince < p.holdMs) {
            appliedHsbk = state.lastBright;
            suppressed = true;
          }
          // else: hold expired, dark frame is real → fall through with inputHsbk
        }
        this.holdState.set(p.id, state);
      }

      this.registry.setColor(p.bulbId, appliedHsbk);
      this.lastChannels.set(p.id, channels);

      // Log on INPUT changes so we can see suppressed/held frames in the inspector even
      // though they aren't applied. Dedup is against the previously logged input.
      const prevInput = this.lastLoggedInput.get(p.id);
      if (!prevInput || hsbkSignificantlyDifferent(prevInput, inputHsbk)) {
        const event = {
          patchId: p.id,
          patchLabel: p.label || p.bulbId,
          time: now,
          channels: [...channels],
          hsbk: { ...inputHsbk },
          applied: { ...appliedHsbk },
          suppressed,
          from: prevInput || null,
          source: source ? { name: source.name, priority: source.priority, cid: source.cid ? source.cid.slice(0, 8) : null } : null,
        };
        this.eventLog.push(event);
        if (this.eventLog.length > this.maxEvents) this.eventLog.shift();
        if (this.onEvent) this.onEvent(event);
        this.lastLoggedInput.set(p.id, { ...inputHsbk });
      }
      this.lastPreview.set(p.id, { hsbk: appliedHsbk, time: now });
    }
  }

  getEventLog(limit = 50) {
    return this.eventLog.slice(-limit);
  }

  getChannels(patchId) {
    return this.lastChannels.get(patchId) || [];
  }
}

function normalize(p) {
  return {
    id: p.id || cryptoRandomId(),
    bulbId: p.bulbId,
    universe: Number(p.universe) || 1,
    address: Number(p.address) || 1,
    mode: p.mode || 'rgb',
    enabled: p.enabled !== false,
    label: p.label || '',
    // Hold-through-blackout: if brightness drops below 5%, hold the previous HSBK for this
    // many ms before applying the dark value. Protects against single-frame blackout glitches
    // (e.g. console heartbeats, parked-default frames). 0 = disabled.
    holdMs: p.holdMs === 0 ? 0 : (Number(p.holdMs) || 250),
  };
}

function cryptoRandomId() {
  return 'p_' + Math.random().toString(36).slice(2, 10);
}

// "Significant" = visible to a human. Below these thresholds the bulb is just wiggling
// and we don't need to clog the event log. Tighter than the LIFX dedupe so we still see
// what's happening on the input side even when we don't actually re-send.
function hsbkSignificantlyDifferent(a, b) {
  return Math.abs(a.hue - b.hue) > 5 ||
         Math.abs(a.saturation - b.saturation) > 3 ||
         Math.abs(a.brightness - b.brightness) > 3 ||
         Math.abs(a.kelvin - b.kelvin) > 200;
}

module.exports = Patcher;
