// Device registry — fans events out from each vendor adapter and routes
// commands to the right adapter based on bulb id prefix.
const EventEmitter = require('events');

class DeviceRegistry extends EventEmitter {
  constructor() {
    super();
    this.adapters = new Map(); // prefix -> adapter
  }

  register(prefix, adapter) {
    this.adapters.set(prefix, adapter);
    adapter.on('bulb-added', (b) => this.emit('changed', { type: 'added', bulb: b }));
    adapter.on('bulb-updated', (b) => this.emit('changed', { type: 'updated', bulb: b }));
    adapter.on('bulb-removed', (id) => this.emit('changed', { type: 'removed', id }));
    adapter.on('error', (e) => this.emit('adapter-error', { prefix, error: e.message || String(e) }));
  }

  list() {
    const out = [];
    for (const adapter of this.adapters.values()) {
      out.push(...adapter.list());
    }
    out.sort((a, b) => a.label.localeCompare(b.label));
    return out;
  }

  setColor(id, hsbk) {
    const prefix = id.split(':')[0];
    const adapter = this.adapters.get(prefix);
    if (!adapter) return;
    adapter.setColor(id, hsbk);
  }

  identify(id) {
    const prefix = id.split(':')[0];
    const adapter = this.adapters.get(prefix);
    if (!adapter) return false;
    return adapter.identify(id);
  }

  getAdapter(prefix) {
    return this.adapters.get(prefix);
  }
}

module.exports = DeviceRegistry;
