// Tiny JSON store. One file per logical store; atomic writes via temp+rename.
const fs = require('fs');
const path = require('path');

class JsonStore {
  constructor(filePath, defaultValue) {
    this.filePath = filePath;
    this.defaultValue = defaultValue;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  read() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      return JSON.parse(raw);
    } catch (e) {
      if (e.code === 'ENOENT') return clone(this.defaultValue);
      console.error(`[store] read ${this.filePath}: ${e.message}`);
      return clone(this.defaultValue);
    }
  }

  write(data) {
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

module.exports = JsonStore;
