'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

function songInfo(value) {
  if (!value || typeof value.id !== 'string' || !/^[\w-]{11}$/.test(value.id)) return null;
  const clean = (v) => typeof v === 'string' ? v.replace(/[\x00-\x1f]/g, '').trim().slice(0, 160) : '';
  return { id: value.id, title: clean(value.title) || 'Canción', artist: clean(value.artist) };
}

const AUDIO_FORMATS = ['mp3', 'm4a', 'opus', 'flac', 'wav'];
function downloadOptions(value) {
  const format = typeof value === 'string' ? value : value?.format;
  const quality = String(typeof value === 'object' ? value?.quality || '1080' : '1080');
  if (![...AUDIO_FORMATS, 'mp4', 'mkv', 'webm'].includes(format) || !['360', '480', '720', '1080', '1440', '2160', 'best'].includes(quality)) throw new Error('Formato o calidad no válidos.');
  return { format, quality };
}
function argumentsFor({ song, format, quality = '1080', workDir, ffmpegDir, runtime }) {
  downloadOptions({ format, quality });
  if (!songInfo(song)) throw new Error('Canción no válida.');
  const args = ['--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-cache-dir',
    '--no-overwrites', '--newline', '--no-colors', '--progress', '--progress-delta', '0.5',
    '--http-chunk-size', '256K', '--concurrent-fragments', '4',
    // YouTube a veces sirve el enlace limitado (~20-70 KB/s) aunque la conexión
    // dé más de 1 MB/s. Por debajo de este ritmo yt-dlp pide un enlace nuevo y
    // continúa la descarga desde donde iba.
    '--throttled-rate', '100K',
    '--socket-timeout', '20', '--retries', '2', '--extractor-retries', '2', '--fragment-retries', '2', '--abort-on-unavailable-fragments',
    '--no-js-runtimes', '--js-runtimes', 'node:' + runtime,
    // bin also contains a Linux ffmpeg: give yt-dlp the exact Windows executable.
    '--ffmpeg-location', path.join(ffmpegDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), '--windows-filenames', '--no-simulate',
    '--match-filters', '!is_live', '-P', workDir, '-o', '%(title).100B [%(id)s].%(ext)s',
    '--progress-template', 'download:DY_PROGRESS:%(progress)j',
    '--progress-template', 'postprocess:DY_POST:%(progress.status)s',
    '--print', 'before_dl:DY_INFO:{"format_id":%(format_id)j,"height":%(height)j,"protocol":%(protocol)j}',
    '--print', 'after_move:DY_FILE:%(filepath)j'];
  const cap = quality === 'best' ? '' : '[height<=' + quality + ']';
  if (AUDIO_FORMATS.includes(format)) args.push('-f', 'bestaudio/best', '-x', '--audio-format', format, '--audio-quality', '0');
  else {
    const filter = format === 'mp4' ? 'bv[ext=mp4]' + cap + '+ba[ext=m4a]/b[ext=mp4]' + cap :
      format === 'webm' ? 'bv[ext=webm]' + cap + '+ba[ext=webm]/b[ext=webm]' + cap : 'bv' + cap + '+ba/b' + cap;
    args.push('-f', filter, '--merge-output-format', format, '--remux-video', format);
    args.push('-S', format === 'mp4' ? 'res,vcodec:h264,acodec:aac' : 'res');
  }
  args.push('--', 'https://www.youtube.com/watch?v=' + song.id);
  return args;
}

function friendlyError(raw) {
  if (/EPERM|EACCES|permission denied|access.*denied/i.test(raw)) return 'Windows bloqueó la ejecución o la escritura del archivo. Revisa los permisos de la aplicación y de la carpeta elegida.';
  if (/ffmpeg not found|ffprobe not found/i.test(raw)) return 'No se pudo ejecutar FFmpeg o FFprobe para preparar el archivo. Revisa las herramientas de la aplicación.';
  if (/sign in|login|cookies|private|members.only|not a bot/i.test(raw)) return 'YouTube requiere acceso adicional para este contenido. Prueba otra canción.';
  if (/unavailable|removed|not available|copyright/i.test(raw)) return 'Este contenido no está disponible para descargar.';
  if (/403|429|too many requests/i.test(raw)) return 'YouTube rechazó la descarga o limitó las solicitudes. Inténtalo más tarde.';
  if (/timed out|resolve|network|connection/i.test(raw)) return 'No se pudo conectar con YouTube. Revisa la conexión e inténtalo de nuevo.';
  if (/format.*not available/i.test(raw)) return 'No hay un formato compatible disponible para esta selección.';
  if (/ENOSPC|No space/i.test(raw)) return 'No queda espacio suficiente en la carpeta de destino.';
  return 'No se pudo completar la descarga. Prueba otra canción o actualiza las herramientas de DescargarY.';
}

class DownloadManager extends EventEmitter {
  constructor({ binDir, runtime = process.execPath, spawnProcess = spawn, logger = () => {} }) {
    super(); this.binDir = binDir; this.runtime = runtime; this.spawnProcess = spawnProcess;
    this.logger = logger; this.startedAt = 0; this.lastLogAt = 0; this.parts = new Map(); this.expectedParts = 1;
    this.child = null; this.workDir = null; this.folder = ''; this.pendingFile = ''; this.cancelled = false;
    this.state = { status: 'idle', song: null, format: 'mp3', percent: null, speed: 0, eta: null, file: '', error: '' };
  }
  active() { return ['starting', 'downloading', 'processing', 'cancelling'].includes(this.state.status); }
  snapshot() { return { ...this.state, song: this.state.song && { ...this.state.song }, folder: this.folder }; }
  log(event, details = {}) { try { this.logger({ event, elapsedMs: this.startedAt ? Date.now() - this.startedAt : 0, ...details }); } catch {} }
  update(patch) {
    const before = this.state.status;
    Object.assign(this.state, patch);
    if (this.startedAt) this.state.elapsed = Math.round((Date.now() - this.startedAt) / 1000);
    if (before !== this.state.status) this.log('phase', { status: this.state.status });
    this.emit('state', this.snapshot());
  }
  select(value) {
    const song = songInfo(value);
    if (!song || this.active()) return false;
    this.update({ song, status: 'idle', percent: null, speed: 0, eta: null, file: '', error: '' }); return true;
  }
  tools() {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const result = ['yt-dlp', 'ffmpeg', 'ffprobe'].map(n => path.join(this.binDir, n + suffix));
    const directoryExe = path.join(this.binDir, 'yt-dlp', 'yt-dlp' + suffix);
    if (fs.existsSync(directoryExe)) result[0] = directoryExe;
    return result;
  }
  async start(options, folder) {
    if (this.active()) throw new Error('Ya hay una descarga en curso.');
    const { format, quality } = downloadOptions(options);
    if (!this.state.song) throw new Error('Elige una canción y un formato.');
    if (!this.tools().every(p => fs.existsSync(p))) throw new Error('Faltan yt-dlp, FFmpeg o FFprobe en la carpeta bin de la aplicación.');
    if (!folder || !fs.statSync(folder).isDirectory()) throw new Error('Elige una carpeta de destino válida.');
    this.folder = path.resolve(folder); this.cancelled = false; this.pendingFile = '';
    this.startedAt = Date.now(); this.lastLogAt = 0; this.parts.clear(); this.expectedParts = 1;
    this.log('start', { videoId: this.state.song.id, format, quality, chunkBytes: 262144 });
    this.workDir = fs.mkdtempSync(path.join(this.folder, '.descargary-'));
    this.update({ status: 'starting', format, quality, percent: null, speed: 0, eta: null, elapsed: 0, downloadedBytes: 0, actualHeight: null, file: '', error: '' });
    const args = argumentsFor({ song: this.state.song, format, quality, workDir: this.workDir, ffmpegDir: this.binDir, runtime: this.runtime });
    let child;
    try {
      child = this.spawnProcess(this.tools()[0], args, { shell: false, windowsHide: true,
        cwd: this.workDir, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PYTHONIOENCODING: 'utf-8' } });
    } catch (error) { this.cleanup(); this.update({ status: 'error', error: friendlyError(error.message) }); return; }
    this.child = child;
    let stderr = '', finished = false;
    const finish = (code, error) => {
      if (finished) return;
      finished = true; this.child = null;
      this.log('exit', { code, cancelled: this.cancelled });
      try {
        if (this.cancelled) this.update({ status: 'cancelled', percent: null, speed: 0, eta: null });
        else if (code === 0 && this.pendingFile) {
          const source = path.resolve(this.pendingFile);
          // Only accept the output inside this exact private working directory.
          if (path.dirname(source) !== this.workDir || path.extname(source).toLowerCase() !== '.' + format ||
              !fs.statSync(source).isFile() || fs.statSync(source).size === 0) throw new Error('Salida inválida.');
          let target = path.join(this.folder, path.basename(source));
          const ext = path.extname(target), base = target.slice(0, -ext.length);
          for (let n = 1; ; n++) {
            try { fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL); break; }
            catch (err) { if (err.code !== 'EEXIST') throw err; target = base + ' (' + n + ')' + ext; }
          }
          this.update({ status: 'complete', percent: 100, speed: 0, eta: 0, file: target });
        } else this.update({ status: 'error', error: friendlyError(error?.message || stderr) });
      } catch (err) { this.update({ status: 'error', error: friendlyError(err.message) }); }
      finally { this.cleanup(); }
    };
    child.on('error', err => finish(null, err));
    child.on('close', code => finish(code));
    readline.createInterface({ input: child.stdout }).on('line', line => this.parseLine(line));
    readline.createInterface({ input: child.stderr }).on('line', line => { stderr = (stderr + '\n' + line).slice(-8000); this.parseLine(line); });
  }
  parseLine(line) {
    if (this.cancelled) return;
    try {
      if (line.startsWith('DY_PROGRESS:')) {
        const p = JSON.parse(line.slice(12));
        const total = Number(p.total_bytes || p.total_bytes_estimate), done = Number(p.downloaded_bytes);
        const fraction = total > 0 && Number.isFinite(done) ? Math.min(1, Math.max(0, done / total)) : null;
        this.parts.set(p.filename || 'media', { fraction, bytes: done || 0 });
        const percent = fraction == null ? null : [...this.parts.values()].reduce((sum, x) => sum + (x.fraction || 0), 0) * 100 / Math.max(this.expectedParts, this.parts.size);
        this.update({ status: 'downloading', percent, downloadedBytes: [...this.parts.values()].reduce((sum, x) => sum + x.bytes, 0),
          speed: Number(p.speed) || 0, eta: Number.isFinite(p.eta) ? p.eta : null });
        if (Date.now() - this.lastLogAt >= 10000 || p.status === 'finished') {
          this.lastLogAt = Date.now(); this.log('transfer', { percent, bytes: this.state.downloadedBytes, bytesPerSecond: this.state.speed, etaSeconds: this.state.eta, part: this.parts.size });
        }
      } else if (line.startsWith('DY_INFO:')) {
        const info = JSON.parse(line.slice(8));
        this.expectedParts = typeof info.format_id === 'string' ? Math.max(1, info.format_id.split('+').length) : 1;
        this.log('selected', { formatId: String(info.format_id).slice(0, 80), height: Number(info.height) || null, protocol: String(info.protocol).slice(0, 40), parts: this.expectedParts });
        this.update({ actualHeight: Number(info.height) || null });
      } else if (line.startsWith('DY_POST:')) this.update({ status: 'processing', percent: null, speed: 0, eta: null });
      else if (line.startsWith('DY_FILE:')) this.pendingFile = JSON.parse(line.slice(8));
      else if (/WARNING:|ERROR:|Retrying|retrying/i.test(line)) {
        // Record diagnostic categories, never raw CDN URLs, cookies or filesystem paths.
        const http = /(?:HTTP Error|HTTP error|HTTP)\s*(\d{3})/i.exec(line);
        this.log('notice', { kind: /throttle/i.test(line) ? 'throttled' : /retry/i.test(line) ? 'retry' : /ERROR:/i.test(line) ? 'error' : 'warning',
          httpStatus: http ? Number(http[1]) : null, message: friendlyError(line) });
      }
    } catch { /* A malformed progress line must never stop the download. */ }
  }
  async cancel() {
    if (!this.active() || !this.child) return;
    this.cancelled = true; this.update({ status: 'cancelling' });
    const child = this.child;
    const closed = new Promise(resolve => child.once('close', resolve));
    if (process.platform === 'win32' && child.pid) {
      const killer = this.spawnProcess(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
      killer.on('close', code => { if (code !== 0 && this.child === child) child.kill(); });
    } else child.kill('SIGTERM');
    await closed;
  }
  cleanup() {
    const work = this.workDir; this.workDir = null;
    if (!work || path.dirname(work) !== this.folder || !path.basename(work).startsWith('.descargary-')) return;
    try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); } catch { /* Do not touch any other folder. */ }
  }
}
module.exports = { DownloadManager, argumentsFor, songInfo, friendlyError, downloadOptions };
