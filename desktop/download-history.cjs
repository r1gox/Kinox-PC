'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
class DownloadHistory {
  constructor(file) {
    this.file = file; this.items = [];
    try { const list = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(list)) this.items = list.filter(x => x && typeof x.key === 'string' && typeof x.file === 'string' && path.isAbsolute(x.file) && ['mp3', 'm4a', 'opus', 'flac', 'wav', 'mp4', 'mkv', 'webm'].includes(x.format) && /^[\w-]{11}$/.test(x.song?.id || '')).slice(0, 200); } catch {}
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.items));
    fs.renameSync(this.file + '.tmp', this.file);
  }
  add(state) {
    if (state.status !== 'complete' || !state.file || this.items.some(x => x.file === state.file)) return;
    this.items.unshift({ key: randomUUID(), song: state.song, file: state.file, format: state.format, quality: state.quality, at: Date.now() });
    this.items = this.items.slice(0, 200); this.save();
  }
  async prune() {
    const missing = new Set();
    await Promise.all([...this.items].map(async x => {
      try { if (!(await fs.promises.stat(x.file)).isFile()) missing.add(x.key); }
      catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') missing.add(x.key); }
    }));
    if (missing.size) { this.items = this.items.filter(x => !missing.has(x.key)); this.save(); }
    return this.items;
  }
  remove(key) { this.items = this.items.filter(x => x.key !== key); this.save(); }
}
module.exports = { DownloadHistory };
