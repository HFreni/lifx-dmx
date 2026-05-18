const { Receiver } = require('sacn');
const EventEmitter = require('events');

// sACN priority handling: when multiple sources send to the same universe, the
// highest-priority source wins. Zero-priority is "idle" / not-controlling.
// Reference: ANSI E1.31-2018 §6.2.3 (Priority).
const PRIORITY_TIMEOUT_MS = 2500; // drop a source if we haven't heard from it
const SOURCE_LOSS_TIMEOUT_MS = 5000; // mark universe stale

// E1.31 framing options byte (offset 112): bit 7 = Preview_Data,
// bit 6 = Stream_Terminated, bit 5 = Force_Synchronization.
const OPT_PREVIEW = 1 << 7;
const OPT_TERMINATED = 1 << 6;

class SacnReceiver extends EventEmitter {
  constructor() {
    super();
    this.receiver = null;           // sacn.Receiver — one socket for all universes
    this.universes = new Set();     // currently subscribed
    this.slots = new Map();         // universe -> Buffer(512) — sticky overlay
    this.universeState = new Map(); // universe -> { sources, winnerKey, lastPacket, packetCount }
  }

  setUniverses(universeNumbers) {
    const wanted = new Set(
      universeNumbers.filter((u) => Number.isFinite(u) && u >= 1 && u <= 63999)
    );

    // First-time setup: create the receiver with the wanted universes in one shot.
    if (!this.receiver) {
      if (wanted.size === 0) return;
      this._createReceiver(Array.from(wanted));
      for (const u of wanted) this._initUniverse(u);
      this.universes = wanted;
      for (const u of wanted) this.emit('listening', u);
      return;
    }

    // Diff against current subscriptions.
    for (const u of this.universes) {
      if (!wanted.has(u)) {
        try { this.receiver.removeUniverse(u); } catch (_) {}
        this.slots.delete(u);
        this.universeState.delete(u);
      }
    }
    for (const u of wanted) {
      if (this.universes.has(u)) continue;
      try {
        this.receiver.addUniverse(u);
        this._initUniverse(u);
        this.emit('listening', u);
      } catch (err) {
        this.emit('error', err);
      }
    }
    this.universes = wanted;
  }

  _createReceiver(universes) {
    const r = new Receiver({ universes, reuseAddr: true });
    r.on('packet', (packet) => this._onPacket(packet));
    r.on('error', (err) => this.emit('error', err));
    // PacketCorruption / PacketOutOfOrder are expected on noisy networks; surface only at debug
    // volume. We swallow them rather than spamming the user-facing error channel.
    r.on('PacketCorruption', () => {});
    r.on('PacketOutOfOrder', () => {});
    this.receiver = r;
  }

  _initUniverse(u) {
    // Pre-allocate a sticky 512-byte buffer so short/partial packets only update the
    // slots they cover instead of zeroing the rest.
    this.slots.set(u, Buffer.alloc(512));
    this.universeState.set(u, { sources: new Map(), winnerKey: null, lastPacket: 0, packetCount: 0 });
  }

  _onPacket(packet) {
    const universe = packet.universe;
    if (!this.slots.has(universe)) return;

    const sourceName = String(packet.sourceName || 'unknown').replace(/\0+$/, '').trim() || 'unknown';
    const cid = packet.cid && packet.cid.toString ? packet.cid.toString('hex') : null;
    const priority = typeof packet.priority === 'number' ? packet.priority : 100;
    const sourceKey = cid || sourceName || 'unknown';

    const opts = packet.options || 0;
    if (opts & OPT_PREVIEW) return;

    // Per ANSI E1.31 §6.2.3: priority 0 means the source is inactive and packets shall not
    // be processed. Some consoles emit priority-0 frames as keep-alive/sync filler — those
    // would otherwise win our tie-breaker and dump zeros into the sticky buffer.
    if (priority <= 0) return;

    const state = this.universeState.get(universe);
    const now = Date.now();
    const prev = state.sources.get(sourceKey);
    const src = prev || { name: sourceName, priority: 0, lastPacket: 0, firstSeen: now };
    src.name = sourceName;
    src.priority = priority;
    src.lastPacket = now;
    state.sources.set(sourceKey, src);

    if (opts & OPT_TERMINATED) {
      state.sources.delete(sourceKey);
      if (state.winnerKey === sourceKey) state.winnerKey = null;
      return;
    }

    for (const [k, s] of state.sources) {
      if (now - s.lastPacket > PRIORITY_TIMEOUT_MS) {
        state.sources.delete(k);
        if (state.winnerKey === k) state.winnerKey = null;
      }
    }

    // Sticky winner: highest priority; on ties, the source we heard from FIRST keeps the
    // floor. Without this, ties cause winners to flap every packet and the sticky buffer
    // alternates between sources — visible to the user as flicker. The current winner only
    // loses its slot if (a) another source arrives at strictly higher priority, or (b) the
    // current winner is expired/terminated above.
    const currentWinner = state.winnerKey ? state.sources.get(state.winnerKey) : null;
    if (!currentWinner || src.priority > currentWinner.priority) {
      if (state.winnerKey !== sourceKey) {
        state.winnerKey = sourceKey;
        this.emit('source-change', universe, sourceName, priority);
      }
    }
    if (state.winnerKey !== sourceKey) return;

    const data = packet.payloadAsBuffer;
    if (!data || data.length === 0) return;

    const sticky = this.slots.get(universe);
    const len = Math.min(data.length, sticky.length);
    for (let i = 0; i < len; i++) sticky[i] = data[i];

    state.lastPacket = now;
    state.packetCount++;
    state.lastSource = { name: sourceName, priority, cid: sourceKey };
    this.emit('dmx', universe, sticky, state.lastSource);
  }

  getUniverses() {
    return Array.from(this.universes);
  }

  getSlots(universe, start, count) {
    const buf = this.slots.get(universe);
    const result = new Array(count).fill(0);
    if (!buf) return result;
    for (let i = 0; i < count; i++) {
      const idx = start - 1 + i;
      if (idx >= 0 && idx < buf.length) result[i] = buf[idx];
    }
    return result;
  }

  getStatus() {
    const status = {};
    const now = Date.now();
    for (const u of this.universes) {
      const s = this.universeState.get(u) || { sources: new Map(), lastPacket: 0, packetCount: 0 };
      const sources = Array.from(s.sources.values()).map((src) => ({
        name: src.name,
        priority: src.priority,
        ageMs: now - src.lastPacket,
      }));
      status[u] = {
        active: now - s.lastPacket < SOURCE_LOSS_TIMEOUT_MS && s.lastPacket !== 0,
        lastPacket: s.lastPacket,
        sources,
        winner: s.winnerKey ? (s.sources.get(s.winnerKey) || {}).name : null,
        packetCount: s.packetCount,
      };
    }
    return status;
  }
}

module.exports = SacnReceiver;
