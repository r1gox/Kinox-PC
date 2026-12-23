'use strict';
// Controller for the panel in the isolated YouMusic preload. No external window.
const path = require('node:path');
const fs = require('node:fs');
const { DownloadManager, songInfo } = require('./download-manager.cjs');
const { DownloadHistory } = require('./download-history.cjs');
function createDownloads({ app, ipcMain, dialog, shell, parent, music }) {
  const logFile = path.join(app.getPath('userData'), 'descargary.log');
  const manager = new DownloadManager({ binDir: process.env.KINOX_BIN_DIR || path.join(app.getAppPath(), 'bin'), logger: entry => {
    const line = '[descargary] ' + JSON.stringify({ at: new Date().toISOString(), ...entry });
    console.log(line);
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1048576) fs.renameSync(logFile, logFile + '.previous');
      fs.appendFileSync(logFile, line + '\n');
    } catch {}
  } });
  const history = new DownloadHistory(path.join(app.getPath('userData'), 'descargary-history.json'));
  let choosing = false, notice = '', folder = app.getPath('downloads');
  const valid = event => {
    const view = music();
    if (!view || event.sender !== view.webContents || event.senderFrame !== view.webContents.mainFrame) return false;
    try { return new URL(event.senderFrame.url).origin === 'https://music.youtube.com'; } catch { return false; }
  };
  function state() {
    return { ...manager.snapshot(), folder, notice,
      history: history.items.map(({ file, ...item }) => ({ ...item, name: path.basename(file) })),
      available: manager.tools().every(p => fs.existsSync(p)) };
  }
  function send(channel = 'descargary:state', extra = {}) {
    const wc = music()?.webContents;
    if (wc && !wc.isDestroyed()) wc.send(channel, { ...state(), ...extra });
  }
  manager.on('state', s => {
    try { history.add(s); } catch { notice = 'El archivo se guardó, pero no se pudo actualizar el historial.'; }
    send();
  });
  async function open(song) {
    if (song) notice = manager.select(song) ? '' : 'Hay una descarga en curso. Puedes cancelarla o esperar a que termine.';
    await history.prune().catch(() => {});
    send('descargary:open', { compose: !!song && !manager.active(), toggle: !song });
    return true;
  }
  ipcMain.on('desktop:music-download', (event, value) => {
    const song = songInfo(value);
    if (valid(event) && song) return open(song);
  });
  ipcMain.handle('descargary:action', async (event, action, value) => {
    if (!valid(event)) return { error: 'Operación no permitida.' };
    try {
      if (action === 'state') { await history.prune(); return state(); }
      if (action === 'folder' && !manager.active() && !choosing) {
        choosing = true;
        try {
          const result = await dialog.showOpenDialog(parent(), { title: 'Guardar descarga en…', defaultPath: folder, properties: ['openDirectory', 'createDirectory'] });
          if (!result.canceled && result.filePaths[0]) folder = result.filePaths[0];
        } finally { choosing = false; }
      }
      if (action === 'start' && !choosing) { notice = ''; await manager.start(value, folder); }
      if (action === 'cancel') await manager.cancel();
      if (action === 'remove' && typeof value === 'string') history.remove(value);
      if (action === 'reveal' || action === 'play') {
        await history.prune();
        const entry = history.items.find(x => x.key === value);
        if (entry) {
          if (action === 'reveal') shell.showItemInFolder(entry.file);
          else { const error = await shell.openPath(entry.file); if (error) throw new Error('No se pudo abrir el archivo. Usa «Ver carpeta».'); }
        }
      }
      send(); return state();
    } catch (err) { return { error: err.message }; }
  });
  return { open, active: () => manager.active(), close: () => manager.cancel() };
}
module.exports = { createDownloads };
