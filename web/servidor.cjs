'use strict';
/* Kinox — MODO NAVEGADOR (sin Electron).
   Sirve la interfaz (ui/) en http://127.0.0.1:8790 y conecta el mismo servicio
   de catálogo/reproducción que usa la app de escritorio.  Solo para probar.
   Requiere Node.js 22.12 o superior:  node web/servidor.cjs                    */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const UI = path.join(ROOT, 'ui');
const PORT = Number(process.env.KINOX_WEB_PORT) || 8790;
const HOST = '127.0.0.1';

const dataDir = process.env.KINOX_DATA_DIR || path.join(ROOT, 'datos-web');
fs.mkdirSync(dataDir, { recursive: true });
process.env.KINOX_DATA_DIR = dataDir;
const ffLocal = path.join(ROOT, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
/* El servicio comprueba ffmpeg con fs.accessSync: necesita una ruta ABSOLUTA,
   así que si solo está en el PATH se resuelve aquí (where/which). */
function findFfmpeg() {
  if (process.env.KINOX_FFMPEG_PATH && fs.existsSync(process.env.KINOX_FFMPEG_PATH)) return process.env.KINOX_FFMPEG_PATH;
  if (fs.existsSync(ffLocal)) return ffLocal;
  try {
    const r = require('node:child_process').spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { windowsHide: true, encoding: 'utf8' });
    const first = r.status === 0 ? String(r.stdout).split(/\r?\n/)[0].trim() : '';
    if (first && fs.existsSync(first)) return first;
  } catch { /* sin ffmpeg */ }
  return '';
}
const ffFound = findFfmpeg();
process.env.KINOX_FFMPEG_PATH = ffFound || ffLocal;
process.env.KINOX_DESKTOP_TRANSCODE = '1';
const ffmpegOk = !!ffFound;

process.on('uncaughtException', (e) => console.error('[web] uncaughtException:', (e && e.stack) || e));
process.on('unhandledRejection', (e) => console.error('[web] unhandledRejection:', (e && e.stack) || e));

const { createService } = require('../desktop/service.cjs');
const service = createService();

/* Acceso por clave (misma lógica que la app de escritorio). */
const acceso = require('../desktop/acceso.cjs');
const estadoAcceso = { ok: false, at: 0, motivo: 'sin-clave' };
let googlePendiente = null;   /* inicio de Google en curso: { verifier, exp } */
const REVISION_MS = Number(process.env.KINOX_CHECK_MS) || 60000;  /* cada cuánto se vuelve a validar la clave */
async function permitido() {
  if (estadoAcceso.ok && Date.now() - estadoAcceso.at < REVISION_MS) return true;
  const r = await acceso.comprobarGuardada(dataDir);
  estadoAcceso.ok = !!r.ok; estadoAcceso.at = Date.now(); estadoAcceso.motivo = r.motivo || '';
  return estadoAcceso.ok;
}

/* Tema Kinox (por defecto). KINOX_WEB_THEME=off lo desactiva. */
const THEME = String(process.env.KINOX_WEB_THEME || 'kinox').toLowerCase() !== 'off';
const RETINT = [
  [/255,\s*138,\s*61/g, '166, 107, 255'],
  [/#ff8a3d/gi, '#a66bff'],
  [/#ffa463/gi, '#c19bff'],
  [/#1a1006|#1a0e05/gi, '#ffffff'],
  [/#0c0d11/gi, '#0a0611'],
  [/rgba\(8,\s*9,\s*1[24],/g, 'rgba(10, 6, 17,'],
  [/rgba\(20,\s*22,\s*27,/g, 'rgba(21, 14, 34,']
];
function retint(css) { return RETINT.reduce((t, r) => t.replace(r[0], r[1]), css); }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.otf': 'font/otf', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.xml': 'text/xml; charset=utf-8', '.map': 'application/json; charset=utf-8'
};

/* Solo se acepta tráfico dirigido a este mismo servidor (evita DNS rebinding). */
function hostOk(req) {
  const h = String(req.headers.host || '').toLowerCase();
  return h === HOST + ':' + PORT || h === 'localhost:' + PORT;
}
function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!hostOk(req)) return send(res, 403, 'Host no permitido');
    const url = new URL(req.url, 'http://' + HOST + ':' + PORT);

    /* ---- acceso por clave ---- */
    if (url.pathname === '/__acceso/info' && req.method === 'GET') {
      return send(res, 200, JSON.stringify({ deviceId: acceso.idEquipo(), mensaje: acceso.MENSAJES[estadoAcceso.motivo] || '', paso: acceso.pasoActual(dataDir) }), 'application/json');
    }
    if (url.pathname === '/__acceso/estado' && req.method === 'GET') {
      return send(res, 200, JSON.stringify({ ok: await permitido() }), 'application/json');
    }
    if (url.pathname === '/__acceso/validar' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + HOST + ':' + PORT && origin !== 'http://localhost:' + PORT) return send(res, 403, 'Origen no permitido');
      let body; try { body = JSON.parse(await readBody(req, 2048)); } catch { return send(res, 400, '{"ok":false,"error":"JSON inválido"}', 'application/json'); }
      const r = await acceso.activar(dataDir, String(body && body.clave || ''));
      if (r.ok) { estadoAcceso.at = 0; }   /* se vuelve a comprobar: falta el paso 2 (cuenta) */
      return send(res, 200, JSON.stringify(r), 'application/json');
    }
    /* ---- registro / inicio de sesión con cuenta (igual que Kinox web) ---- */
    const CUENTA = { '/__acceso/registro': (b) => acceso.registrar(dataDir, b), '/__acceso/login': (b) => acceso.iniciarSesion(dataDir, b), '/__acceso/recuperar': (b) => acceso.recuperar(dataDir, b) };
    if (req.method === 'POST' && CUENTA[url.pathname]) {
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + HOST + ':' + PORT && origin !== 'http://localhost:' + PORT) return send(res, 403, 'Origen no permitido');
      let body; try { body = JSON.parse(await readBody(req, 4096)); } catch { return send(res, 400, '{"ok":false,"error":"JSON inválido"}', 'application/json'); }
      const r = await CUENTA[url.pathname](body || {});
      if (r.ok && (r.entrar || url.pathname === '/__acceso/login')) { estadoAcceso.ok = false; estadoAcceso.at = 0; }   /* se vuelve a comprobar con clave + cuenta */
      return send(res, 200, JSON.stringify(r), 'application/json');
    }
    /* ---- Google (OAuth PKCE de Supabase). Redirect URL a permitir en Supabase: http://127.0.0.1:8790/__acceso/google-cb ---- */
    if (url.pathname === '/__acceso/google' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + HOST + ':' + PORT && origin !== 'http://localhost:' + PORT) return send(res, 403, 'Origen no permitido');
      if (!acceso.leerLocal(dataDir)) return send(res, 200, JSON.stringify({ ok: false, error: 'Primero introduce tu clave de acceso.' }), 'application/json');
      const ini = acceso.googleInicio('http://' + HOST + ':' + PORT + '/__acceso/google-cb');
      googlePendiente = { verifier: ini.verifier, exp: Date.now() + 5 * 60 * 1000 };
      return send(res, 200, JSON.stringify({ ok: true, url: ini.url }), 'application/json');
    }
    if (url.pathname === '/__acceso/google-cb' && req.method === 'GET') {
      const volver = (msg) => { res.writeHead(302, { Location: msg ? '/?gerr=' + encodeURIComponent(msg) : '/', 'Cache-Control': 'no-store' }); res.end(); };
      const pend = googlePendiente; googlePendiente = null;
      const code = url.searchParams.get('code');
      if (!pend || pend.exp < Date.now()) return volver('Se agotó el tiempo. Inténtalo de nuevo.');
      if (!code) return volver(url.searchParams.get('error_description') || 'Cancelaste el inicio de sesión con Google.');
      const r = await acceso.googleIntercambiar(dataDir, code, pend.verifier);
      estadoAcceso.ok = false; estadoAcceso.at = 0;
      return volver(r.ok ? '' : r.error);
    }
    if (url.pathname === '/__acceso/salir' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + HOST + ':' + PORT && origin !== 'http://localhost:' + PORT) return send(res, 403, 'Origen no permitido');
      await acceso.cerrarSesion(dataDir); estadoAcceso.ok = false; estadoAcceso.at = 0;   /* sale de todo: cuenta y clave */
      return send(res, 200, '{"ok":true}', 'application/json');
    }
    if (!(await permitido())) {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return send(res, 200, fs.readFileSync(path.join(ROOT, 'desktop', 'acceso.html')), MIME['.html']);
      }
      return send(res, 403, JSON.stringify({ returnValue: false, errorText: 'Acceso requerido' }), 'application/json');
    }

    if (url.pathname === '/__acceso/cuenta' && req.method === 'GET') {
      const c = acceso.leerCuenta(dataDir);
      return send(res, 200, JSON.stringify({ email: c ? String(c.email || '') : '', nombre: c ? String(c.nombre || '') : '', proveedor: c ? String(c.proveedor || '') : '' }), 'application/json');
    }
    if (url.pathname === '/__acceso/nombre' && req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + HOST + ':' + PORT && origin !== 'http://localhost:' + PORT) return send(res, 403, 'Origen no permitido');
      let body; try { body = JSON.parse(await readBody(req, 1024)); } catch { return send(res, 400, '{"ok":false,"error":"JSON inválido"}', 'application/json'); }
      const r = await acceso.cambiarNombre(dataDir, body && body.nombre);
      if (r.sesion) { estadoAcceso.ok = false; estadoAcceso.at = 0; }
      return send(res, 200, JSON.stringify(r), 'application/json');
    }
    if (req.method === 'POST' && url.pathname === '/api/service') {
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + HOST + ':' + PORT && origin !== 'http://localhost:' + PORT) return send(res, 403, 'Origen no permitido');
      let msg;
      try { msg = JSON.parse(await readBody(req, 131072)); } catch { return send(res, 400, '{"returnValue":false,"errorText":"JSON inválido"}', 'application/json'); }
      let { method, parameters } = msg || {};
      if (typeof method !== 'string' || !service.methods.includes(method)) {
        return send(res, 200, JSON.stringify({ returnValue: false, errorText: 'Operación no permitida' }), 'application/json');
      }
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) || JSON.stringify(parameters).length > 65536) parameters = {};
      const result = await service.call(method, parameters, parameters.background === true ? 180000 : undefined);
      return send(res, 200, JSON.stringify(result), 'application/json');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Método no permitido');

    if (THEME && url.pathname === '/desktop/kinox-theme.css') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'kinox-theme.css')), MIME['.css']);
    }
    if (THEME && url.pathname === '/desktop/modern.css') {
      return send(res, 200, retint(fs.readFileSync(path.join(UI, 'desktop', 'modern.css'), 'utf8')), MIME['.css']);
    }
    if (url.pathname === '/desktop/web-shim.js') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'web-shim.js')), MIME['.js']);
    }

    let rel; try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Ruta inválida'); }
    if (rel === '/') rel = '/index.html';
    const file = path.resolve(UI, '.' + rel);
    if (!file.startsWith(UI + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, 'No encontrado');

    if (path.basename(file) === 'index.html' && path.dirname(file) === UI) {
      let html = fs.readFileSync(file, 'utf8').replace(/<script src="desktop\/bridge\.js"><\/script>/,
        '<script src="desktop/web-shim.js"></script>\n<script src="desktop/bridge.js"></script>');
      /* Si la clave deja de ser válida, la página se recarga y muestra la pantalla de acceso. */
      html = html.replace('</head>', '<script>(function(){var t=setInterval(function(){fetch("/__acceso/estado",{cache:"no-store"}).then(function(r){return r.json()}).then(function(j){if(j&&j.ok===false){clearInterval(t);location.reload();}}).catch(function(){});},20000);})();</script>\n</head>');
      if (THEME) {
        html = html.replace('</head>', '<link rel="preconnect" href="https://fonts.googleapis.com">\n' +
          '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Sora:wght@400;600;800&display=swap">\n' +
          '<meta name="theme-color" content="#0a0611">\n</head>')
          .replace(/(<link rel="stylesheet" href="desktop\/modern\.css">)/, '$1\n<link rel="stylesheet" href="desktop/kinox-theme.css">');
      }
      return send(res, 200, html, MIME['.html']);
    }
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
  } catch (e) {
    console.error('[web] error:', (e && e.stack) || e);
    try { send(res, 500, 'Error interno'); } catch { /* ya respondido */ }
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error('El puerto ' + PORT + ' está ocupado. Cierra la otra copia o usa KINOX_WEB_PORT=8791.');
  else console.error('Error del servidor:', e.message);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log('Kinox (modo navegador) listo: http://' + HOST + ':' + PORT);
  console.log('Datos en: ' + dataDir + '   ffmpeg: ' + process.env.KINOX_FFMPEG_PATH);
  console.log('Registro del relay/ffmpeg: ' + path.join(require('node:os').tmpdir(), 'kinox-desktop-relay.log'));
  if (!ffmpegOk) {
    console.warn('\nAVISO: no encuentro ffmpeg (ni en bin/ ni en el PATH).');
    console.warn('  Sin él NO reproducen los títulos HEVC/H.265 ni el Modo fluido, y no hay selector de audio.');
    console.warn('  Copia ffmpeg.exe y ffprobe.exe a la carpeta bin/ (ver LEEME-RECUPERACION.md) y reinicia.\n');
  }
  console.log('Ctrl+C para salir.');
});
function shutdown() { try { service.close(); } catch { /* sigue */ } process.exit(0); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
