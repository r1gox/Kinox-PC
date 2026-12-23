'use strict';
/* Kinox — control de acceso por clave.

   La lista de claves vive en un JSON público de GitHub (TOKENS_URL). Ese archivo
   guarda solo HUELLAS (sha256) de las claves, así que aunque cualquiera lo abra
   no puede sacar claves utilizables de ahí.

   Formato de tokens.json:
   {
     "version": 1,
     "tokens": [
       { "id": "a1b2c3d4", "h": "<sha256>", "device": "ABCDE-FGHJK" | null,
         "note": "Juan", "created": "2026-11-17T00:00:00.000Z", "expires": null }
     ]
   }
   Por comodidad también se aceptan entradas simples: "AAAA-BBBB-CCCC"
   (clave en texto plano) o una huella de 64 caracteres hexadecimales.

   "device" fija la clave a UN equipo (el ID que muestra la pantalla de acceso).
   Sin "device" la clave funciona en cualquier equipo (no se puede impedir que se
   comparta, porque un archivo estático no sabe quién la usó antes).            */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOKENS_URL = process.env.KINOX_TOKENS_URL ||
  'https://raw.githubusercontent.com/r1gox/ConfigsTV/refs/heads/main/tokens.json';
/* Si apiUrl está definido (desktop/acceso-config.json o KINOX_API_URL) se usa el Worker
   de Cloudflare: una clave queda ligada al PRIMER equipo que la usa. Si está vacío se usa
   tokens.json de GitHub. */
function apiUrl() {
  let u = process.env.KINOX_API_URL || '';
  if (!u) { try { u = JSON.parse(fs.readFileSync(path.join(__dirname, 'acceso-config.json'), 'utf8')).apiUrl || ''; } catch { /* sin config */ } }
  return String(u).trim().replace(/\/+$/, '');
}
const GRACIA_MS = 30 * 60 * 1000;            /* si el servidor no responde: se tolera 30 min desde la última comprobación correcta */
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; /* sin 0/O/1/I */
const LARGO_CLAVE = 12;
const ARCHIVO_LOCAL = 'kinox-acceso.json';
const ARCHIVO_CUENTA = 'kinox-cuenta.json';   /* sesión de la cuenta (paso 2), aparte de la clave (paso 1) */

/* ---------- claves ---------- */
function normalizarClave(texto) {
  let k = String(texto || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (k.length === LARGO_CLAVE + 3 && k.startsWith('KNX')) k = k.slice(3); /* tolera "KNX-" si la pegan con prefijo */
  return k;
}
function formatoClave(k) { return k.match(/.{1,4}/g).join('-'); }
function hashClave(clave) {
  return crypto.createHash('sha256').update('kinox|' + normalizarClave(clave)).digest('hex');
}
function generarClave() {
  let k = '';
  const bytes = crypto.randomBytes(LARGO_CLAVE);
  for (let i = 0; i < LARGO_CLAVE; i++) k += ALFABETO[bytes[i] % ALFABETO.length];
  return formatoClave(k);
}
function claveValidaEnFormato(texto) {
  const k = normalizarClave(texto);
  return k.length === LARGO_CLAVE && [...k].every((c) => ALFABETO.includes(c));
}

/* ---------- ID del equipo ---------- */
function leerIdMaquina() {
  const { execFileSync } = require('node:child_process');
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { windowsHide: true, encoding: 'utf8', timeout: 5000 });
      const m = /MachineGuid\s+REG_SZ\s+([^\s]+)/i.exec(out);
      if (m) return m[1];
    } else if (process.platform === 'linux') {
      for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) return v; } catch { /* siguiente */ }
      }
    } else if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000 });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      if (m) return m[1];
    }
  } catch { /* se usa el respaldo */ }
  const macs = Object.values(os.networkInterfaces()).flat().filter((n) => n && !n.internal && n.mac && n.mac !== '00:00:00:00:00:00').map((n) => n.mac).sort();
  const cpu = (os.cpus()[0] || {}).model || '';
  return [os.hostname(), os.userInfo().username, cpu, macs[0] || ''].join('|');
}
let idCache = '';
function idEquipo() {
  if (idCache) return idCache;
  const h = crypto.createHash('sha256').update('kinox-dev|' + leerIdMaquina()).digest();
  let c = '';
  for (let i = 0; i < 10; i++) c += ALFABETO[h[i] % ALFABETO.length];
  idCache = c.slice(0, 5) + '-' + c.slice(5);
  return idCache;
}
function normalizarId(t) { return String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

/* ---------- lista remota ---------- */
async function descargarLista() {
  const url = TOKENS_URL + (TOKENS_URL.includes('?') ? '&' : '?') + 't=' + Date.now();
  const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = JSON.parse(await res.text());
  return parsearLista(data);
}
function parsearLista(data) {
  const arr = Array.isArray(data) ? data : (data && Array.isArray(data.tokens) ? data.tokens : null);
  if (!arr) throw new Error('Formato de tokens.json no válido');
  const out = [];
  for (const e of arr) {
    if (typeof e === 'string') {
      const s = e.trim();
      if (/^[a-f0-9]{64}$/i.test(s)) out.push({ h: s.toLowerCase(), device: null, expires: null });
      else if (s) out.push({ h: hashClave(s), device: null, expires: null });
    } else if (e && typeof e === 'object') {
      let h = '';
      if (typeof e.h === 'string' && /^[a-f0-9]{64}$/i.test(e.h)) h = e.h.toLowerCase();
      else if (typeof e.key === 'string' && e.key.trim()) h = hashClave(e.key);
      if (!h) continue;
      out.push({ h, id: e.id, device: e.device ? normalizarId(e.device) : null, expires: e.expires || null, note: e.note });
    }
  }
  return out;
}
/* Pregunta al servidor si la huella sirve en este equipo. Lanza si no hay conexión. */
async function verificar(h, dev) {
  const api = apiUrl();
  if (api) {
    const res = await fetch(api + '/v1/claim', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ h, device: dev }), signal: AbortSignal.timeout(10000)
    });
    if (res.status >= 500) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    return j && j.ok ? { ok: true } : { ok: false, motivo: (j && j.motivo) || 'revocada' };
  }
  return evaluar(await descargarLista(), h, dev);
}
function iguales(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
/* Devuelve { ok } o { ok:false, motivo } */
function evaluar(lista, hash, dev) {
  const e = lista.find((t) => iguales(t.h, hash));
  if (!e) return { ok: false, motivo: 'revocada' };
  if (e.expires) {
    const t = Date.parse(e.expires);
    if (Number.isFinite(t) && Date.now() > t) return { ok: false, motivo: 'expirada' };
  }
  if (e.device && e.device !== normalizarId(dev)) return { ok: false, motivo: 'otro-equipo' };
  return { ok: true };
}

/* ---------- activación local ---------- */
function rutaLocal(dir) { return path.join(dir, ARCHIVO_LOCAL); }
function leerLocal(dir) {
  try { const o = JSON.parse(fs.readFileSync(rutaLocal(dir), 'utf8')); return o && o.h ? o : null; } catch { return null; }
}
function guardarLocal(dir, obj) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(rutaLocal(dir), JSON.stringify(obj));
}
function borrarLocal(dir) { try { fs.unlinkSync(rutaLocal(dir)); } catch { /* no existía */ } }
function rutaCuenta(dir) { return path.join(dir, ARCHIVO_CUENTA); }
function leerCuenta(dir) {
  try { const o = JSON.parse(fs.readFileSync(rutaCuenta(dir), 'utf8')); return o && o.rt ? o : null; } catch { return null; }
}
function guardarCuentaArchivo(dir, obj) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(rutaCuenta(dir), JSON.stringify(obj)); }
function borrarCuenta(dir) { try { fs.unlinkSync(rutaCuenta(dir)); } catch { /* no existía */ } }
/* En qué paso está la persona: 'clave' (paso 1), 'cuenta' (paso 2) o 'listo'. Solo lee archivos locales. */
function pasoActual(dir) { return !leerLocal(dir) ? 'clave' : !leerCuenta(dir) ? 'cuenta' : 'listo'; }

const MENSAJES = {
  'sin-clave': '',
  'revocada': 'Tu clave ya no está activa. Introduce una clave nueva.',
  'expirada': 'Tu clave ha vencido. Introduce una clave nueva.',
  'otro-equipo': 'Esta clave ya fue usada en otro equipo.',
  'sin-conexion': 'No se pudo comprobar tu clave. Conéctate a internet para continuar.',
  'sesion': 'Tu sesión ya no es válida. Inicia sesión de nuevo.',
  'sin-cuenta': ''
};

/* Paso 1: comprueba la clave guardada. { ok, motivo?, offline? } */
async function comprobarClave(dir) {
  const local = leerLocal(dir);
  if (!local) return { ok: false, motivo: 'sin-clave' };
  const dev = idEquipo();
  if (normalizarId(local.device) !== normalizarId(dev)) { borrarLocal(dir); return { ok: false, motivo: 'sin-clave' }; }
    let r;
  try { r = await verificar(local.h, dev); }
  catch {
    if (Date.now() - (Number(local.lastOk) || 0) < GRACIA_MS) return { ok: true, offline: true };
    return { ok: false, motivo: 'sin-conexion' };
  }
  if (r.ok) { local.lastOk = Date.now(); try { guardarLocal(dir, local); } catch { /* solo lectura */ } return { ok: true }; }
  borrarLocal(dir);
  return r;
}

/* ---------- cuentas (registro e inicio de sesión, igual que Kinox web) ----------
   Usa el mismo proyecto de Supabase que Kinox web, así que una cuenta creada allí sirve aquí
   y al revés. La "anon key" es pública por diseño (la seguridad la da la base de datos).
   Se puede cambiar con KINOX_SUPABASE_URL / KINOX_SUPABASE_KEY o con "supabaseUrl" y
   "supabaseAnonKey" en desktop/acceso-config.json. La contraseña nunca se guarda: solo el
   token de sesión (refresh token) en kinox-acceso.json.                                      */
const SUPABASE_URL_DEFECTO = 'https://fsgdbrzawkufpgxybpgj.supabase.co';
const SUPABASE_KEY_DEFECTO = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZzZ2Ricnphd2t1ZnBneHlicGdqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM0MDUxNzcsImV4cCI6MjEwODk4MTE3N30.u9qlRlQl2oX9iNvb7aFiZnDKLHvXnqR7b9H6WP3Ss1I';
const REVALIDAR_CUENTA_MS = 30 * 60 * 1000;       /* se renueva la sesión cada 30 min con la app abierta */
const GRACIA_CUENTA_MS = 12 * 60 * 60 * 1000;     /* sin internet se tolera hasta 12 h desde la última comprobación */

function configSupabase() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(path.join(__dirname, 'acceso-config.json'), 'utf8')) || {}; } catch { /* sin config */ }
  const url = String(process.env.KINOX_SUPABASE_URL || c.supabaseUrl || SUPABASE_URL_DEFECTO).trim().replace(/\/+$/, '');
  const key = String(process.env.KINOX_SUPABASE_KEY || c.supabaseAnonKey || SUPABASE_KEY_DEFECTO).trim();
  return { url, key };
}
async function authSb(ruta, cuerpo) {
  const { url, key } = configSupabase();
  const res = await fetch(url + '/auth/v1' + ruta, {
    method: 'POST', headers: { 'Content-Type': 'application/json', apikey: key, Authorization: 'Bearer ' + key },
    body: JSON.stringify(cuerpo), signal: AbortSignal.timeout(12000)
  });
  let j = null; try { j = await res.json(); } catch { /* sin cuerpo */ }
  return { status: res.status, j: j || {} };
}
function emailValido(t) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(t == null ? '' : t).trim()); }
function errorCuenta(r) {
  const j = r.j || {};
  const m = String(j.error_code || '') + ' ' + String(j.msg || j.message || j.error_description || j.error || '');
  if (/invalid.?login|invalid_credentials|invalid.?grant/i.test(m)) return 'Correo o contraseña incorrectos.';
  if (/already.?registered|already.?been.?registered|user_already_exists/i.test(m)) return 'Ese correo ya tiene una cuenta. Inicia sesión.';
  if (/not.?confirmed/i.test(m)) return 'Confirma tu correo antes de iniciar sesión (revisa también spam).';
  if (r.status === 429 || /rate.?limit|too many/i.test(m)) return 'Demasiados intentos. Espera unos minutos.';
  if (/weak_password|password/i.test(m) && /(weak|short|least|should)/i.test(m)) return 'La contraseña es muy débil. Usa al menos 8 caracteres.';
  if (/signup.?disabled|not allowed/i.test(m)) return 'El registro de cuentas está desactivado por ahora.';
  if (/invalid.*email|email.*invalid|validation_failed/i.test(m)) return 'Escribe un correo válido, por ejemplo nombre@correo.com.';
  return 'No se pudo completar la operación (' + r.status + '). Inténtalo de nuevo.';
}
function guardarCuenta(dir, j, emailFallback) {
  const u = j.user || {};
  const md = u.user_metadata || {};
  guardarCuentaArchivo(dir, {
    rt: j.refresh_token, email: u.email || emailFallback || '',
    nombre: md.display_name ? String(md.display_name).trim().slice(0, 16) : String(md.full_name || md.name || '').trim().split(/\s+/)[0].slice(0, 16),
    proveedor: String((u.app_metadata && u.app_metadata.provider) || '').slice(0, 20),
    device: idEquipo(), activatedAt: Date.now(), lastOk: Date.now()
  });
}

/* Entrada a la app: hacen falta las dos cosas, clave válida (paso 1) y sesión de cuenta (paso 2).
   La clave la reparte quien administra Kinox; por eso crear un usuario solo es posible con clave. */
async function comprobarGuardada(dir) {
  const k = await comprobarClave(dir);
  if (!k.ok) return k;
  const c = leerCuenta(dir);
  if (!c) return { ok: false, motivo: 'sin-cuenta' };
  const r = await comprobarCuenta(dir, c);
  return r.ok ? { ok: true, offline: !!(k.offline || r.offline) } : r;
}

/* Frena la fuerza bruta de las cuentas: 8 fallos seguidos => 2 minutos de espera. */
const intentosCuenta = { fallos: 0, hasta: 0 };
function limiteCuenta() {
  const ahora = Date.now();
  return ahora < intentosCuenta.hasta ? 'Demasiados intentos. Espera ' + Math.ceil((intentosCuenta.hasta - ahora) / 1000) + ' s.' : '';
}
function falloCuenta(error) {
  intentosCuenta.fallos += 1;
  if (intentosCuenta.fallos >= 8) { intentosCuenta.hasta = Date.now() + 120000; intentosCuenta.fallos = 0; }
  return { ok: false, error };
}

/* Crear usuario. Devuelve { ok, entrar } si ya quedó dentro, { ok, confirmar } si hay que confirmar el correo. */
async function registrar(dir, datos) {
  if (!leerLocal(dir)) return { ok: false, error: 'Primero introduce tu clave de acceso.' };
  const espera = limiteCuenta(); if (espera) return { ok: false, error: espera };
  const email = String((datos && datos.email) || '').trim();
  const password = String((datos && datos.password) || '');
  const nombre = String((datos && datos.nombre) || '').trim().slice(0, 16);
  if (!emailValido(email)) return { ok: false, error: 'Escribe un correo válido, por ejemplo nombre@correo.com.' };
  if (password.length < 8) return { ok: false, error: 'Usa al menos 8 caracteres en la contraseña.' };
  if (password.length > 72) return { ok: false, error: 'La contraseña es demasiado larga (máximo 72 caracteres).' };
  let r;
  try { r = await authSb('/signup', { email, password, data: nombre ? { display_name: nombre } : {} }); }
  catch { return { ok: false, error: 'Sin conexión con el servidor. Inténtalo de nuevo.' }; }
  if (r.status >= 400) return falloCuenta(errorCuenta(r));
  const usuario = r.j.user || (r.j.id ? r.j : null);
  if (usuario && Array.isArray(usuario.identities) && usuario.identities.length === 0) {
    return { ok: false, error: 'Ese correo ya tiene una cuenta. Inicia sesión.' };
  }
  intentosCuenta.fallos = 0;
  if (r.j.refresh_token) {
    try { guardarCuenta(dir, r.j, email); } catch { return { ok: false, error: 'No se pudo guardar la sesión en esta carpeta (¿solo lectura?).' }; }
    return { ok: true, entrar: true };
  }
  return { ok: true, confirmar: true };
}

async function iniciarSesion(dir, datos) {
  if (!leerLocal(dir)) return { ok: false, error: 'Primero introduce tu clave de acceso.' };
  const espera = limiteCuenta(); if (espera) return { ok: false, error: espera };
  const email = String((datos && datos.email) || '').trim();
  const password = String((datos && datos.password) || '');
  if (!emailValido(email)) return { ok: false, error: 'Escribe un correo válido, por ejemplo nombre@correo.com.' };
  if (!password) return { ok: false, error: 'Escribe tu contraseña.' };
  let r;
  try { r = await authSb('/token?grant_type=password', { email, password }); }
  catch { return { ok: false, error: 'Sin conexión con el servidor. Inténtalo de nuevo.' }; }
  if (r.status >= 400 || !r.j.refresh_token) return falloCuenta(errorCuenta(r));
  intentosCuenta.fallos = 0;
  try { guardarCuenta(dir, r.j, email); } catch { return { ok: false, error: 'No se pudo guardar la sesión en esta carpeta (¿solo lectura?).' }; }
  return { ok: true };
}

async function recuperar(dir, datos) {
  if (!leerLocal(dir)) return { ok: false, error: 'Primero introduce tu clave de acceso.' };
  const espera = limiteCuenta(); if (espera) return { ok: false, error: espera };
  const email = String((datos && datos.email) || '').trim();
  if (!emailValido(email)) return { ok: false, error: 'Escribe un correo válido, por ejemplo nombre@correo.com.' };
  try { await authSb('/recover', { email }); }
  catch { return { ok: false, error: 'Sin conexión con el servidor. Inténtalo de nuevo.' }; }
  return { ok: true };   /* siempre igual, exista o no el correo */
}


/* ---------- iniciar sesión / crear cuenta con Google (OAuth de Supabase, flujo PKCE) ----------
   Requisitos en Supabase (los mismos de Kinox web): proveedor Google activado y, en
   Authentication → URL Configuration → Redirect URLs, añadir:
       http://127.0.0.1:8791/cb                 (app de escritorio)
       http://127.0.0.1:8790/__acceso/google-cb  (versión navegador)
   Google no permite iniciar sesión dentro de ventanas embebidas, por eso en el escritorio se
   abre el navegador del sistema y el retorno llega a un servidor local de un solo uso.       */
const GOOGLE_PUERTO = Number(process.env.KINOX_GOOGLE_PORT) || 8791;
const GOOGLE_ESPERA_MS = 3 * 60 * 1000;
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function googleInicio(redirectTo) {
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const { url } = configSupabase();
  const q = new URLSearchParams({ provider: 'google', redirect_to: redirectTo, code_challenge: challenge, code_challenge_method: 's256', prompt: 'select_account' });
  return { verifier, url: url + '/auth/v1/authorize?' + q.toString() };
}
function errorGoogle(codigo, desc) {
  const t = String(codigo || '') + ' ' + String(desc || '');
  if (/access_denied/i.test(t)) return 'Cancelaste el inicio de sesión con Google.';
  if (/provider is not enabled|unsupported provider/i.test(t)) return 'El inicio de sesión con Google aún no está activado en Supabase.';
  return 'No se pudo iniciar sesión con Google' + (desc ? ': ' + String(desc).slice(0, 120) : '.');
}
/* Cambia el código que devuelve Google por la sesión y la guarda. */
async function googleIntercambiar(dir, code, verifier) {
  if (!leerLocal(dir)) return { ok: false, error: 'Primero introduce tu clave de acceso.' };
  let r;
  try { r = await authSb('/token?grant_type=pkce', { auth_code: String(code || ''), code_verifier: String(verifier || '') }); }
  catch { return { ok: false, error: 'Sin conexión con el servidor. Inténtalo de nuevo.' }; }
  if (r.status >= 400 || !r.j.refresh_token) return { ok: false, error: errorGoogle(r.j.error_code || r.j.error, r.j.msg || r.j.error_description) };
  try { guardarCuenta(dir, r.j, ''); } catch { return { ok: false, error: 'No se pudo guardar la sesión en esta carpeta (¿solo lectura?).' }; }
  return { ok: true };
}
/* Escritorio: abre el navegador y espera el retorno en 127.0.0.1:8791. */
let googleEspera = null;
function googleCancelar() { if (googleEspera) { googleEspera.cancelar(); } }
function googleEscritorio(dir, abrirExterno) {
  if (!leerLocal(dir)) return Promise.resolve({ ok: false, error: 'Primero introduce tu clave de acceso.' });
  if (googleEspera) googleCancelar();
  const http = require('node:http');
  const redirectTo = 'http://127.0.0.1:' + GOOGLE_PUERTO + '/cb';
  const ini = googleInicio(redirectTo);
  return new Promise((resolve) => {
    let fin = false, timer = null;
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/cb') { res.writeHead(404); res.end(); return; }
      const pagina = (titulo, texto) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset="utf-8"><title>Kinox</title><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#0a0611;color:#fff;font:16px system-ui"><div style="text-align:center"><h1>' + titulo + '</h1><p style="color:#a79ebd">' + texto + '</p></div>');
      };
      if (fin) { pagina('Kinox', 'Esta ventana ya no es necesaria.'); return; }
      const err = u.searchParams.get('error');
      const code = u.searchParams.get('code');
      if (err || !code) { pagina('No se pudo entrar', 'Vuelve a Kinox e inténtalo de nuevo.'); terminar({ ok: false, error: errorGoogle(u.searchParams.get('error_code') || err, u.searchParams.get('error_description')) }); return; }
      const r = await googleIntercambiar(dir, code, ini.verifier);
      pagina(r.ok ? '¡Listo!' : 'No se pudo entrar', r.ok ? 'Ya puedes cerrar esta pestaña y volver a Kinox.' : 'Vuelve a Kinox e inténtalo de nuevo.');
      terminar(r);
    });
    function terminar(r) {
      if (fin) return; fin = true; clearTimeout(timer); googleEspera = null;
      try { srv.close(); } catch { /* ya cerrado */ }   /* libera el puerto ya; las conexiones abiertas se cortan enseguida */
      setTimeout(() => { try { srv.closeAllConnections && srv.closeAllConnections(); } catch { /* cerrado */ } }, 400);
      resolve(r);
    }
    googleEspera = { cancelar: () => terminar({ ok: false, error: 'Cancelaste el inicio de sesión con Google.' }) };
    srv.on('error', () => terminar({ ok: false, error: 'No se pudo abrir el puerto ' + GOOGLE_PUERTO + ' para recibir la respuesta de Google (¿otra app lo usa?).' }));
    srv.listen(GOOGLE_PUERTO, '127.0.0.1', () => {
      timer = setTimeout(() => terminar({ ok: false, error: 'Se agotó el tiempo. Revisa que http://127.0.0.1:' + GOOGLE_PUERTO + '/cb esté en las Redirect URLs de Supabase e inténtalo de nuevo.' }), GOOGLE_ESPERA_MS);
      try { Promise.resolve(abrirExterno(ini.url)).catch(() => terminar({ ok: false, error: 'No se pudo abrir el navegador.' })); }
      catch { terminar({ ok: false, error: 'No se pudo abrir el navegador.' }); }
    });
  });
}

/* ---------- nombre de usuario editable (se guarda en Supabase: user_metadata.display_name) ---------- */
async function cambiarNombre(dir, nombre) {
  const c = leerCuenta(dir);
  if (!c) return { ok: false, error: 'No hay una sesión activa.' };
  const n = String(nombre == null ? '' : nombre).replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ').slice(0, 16).trim();
  if (n.length < 2) return { ok: false, error: 'Usa al menos 2 caracteres.' };
  const { url, key } = configSupabase();
  try {
    const r1 = await authSb('/token?grant_type=refresh_token', { refresh_token: c.rt });
    if (r1.status >= 400 || !r1.j.access_token) {
      if (r1.status >= 400 && r1.status < 500 && r1.status !== 429) { borrarCuenta(dir); return { ok: false, error: MENSAJES.sesion, sesion: true }; }
      return { ok: false, error: 'No se pudo guardar el nombre. Inténtalo de nuevo.' };
    }
    c.rt = r1.j.refresh_token || c.rt; c.lastOk = Date.now();
    guardarCuentaArchivo(dir, c);
    const res = await fetch(url + '/auth/v1/user', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', apikey: key, Authorization: 'Bearer ' + r1.j.access_token },
      body: JSON.stringify({ data: { display_name: n } }), signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) return { ok: false, error: 'No se pudo guardar el nombre (' + res.status + ').' };
    c.nombre = n; guardarCuentaArchivo(dir, c);
    return { ok: true, nombre: n };
  } catch { return { ok: false, error: 'Sin conexión con el servidor. Inténtalo de nuevo.' }; }
}

/* ---------- cerrar sesión: sale de TODO (cuenta + clave) y revoca la sesión en Supabase ---------- */
async function cerrarSesion(dir) {
  const c = leerCuenta(dir);
  if (c) {
    try {
      const r = await authSb('/token?grant_type=refresh_token', { refresh_token: c.rt });
      if (r.status < 400 && r.j.access_token) {
        const { url, key } = configSupabase();
        await fetch(url + '/auth/v1/logout?scope=local', { method: 'POST', headers: { apikey: key, Authorization: 'Bearer ' + r.j.access_token }, signal: AbortSignal.timeout(8000) });
      }
    } catch { /* sin conexión: igual se borra lo local */ }
  }
  borrarCuenta(dir);
  borrarLocal(dir);   /* la clave también: al volver a abrir se pide la clave (paso 1) y luego la cuenta (paso 2) */
  return { ok: true };
}

/* Renueva la sesión guardada. Un error definitivo (sesión cerrada o cuenta borrada) la anula. */
let renovando = null;
async function comprobarCuenta(dir, local) {
  if (Date.now() - (Number(local.lastOk) || 0) < REVALIDAR_CUENTA_MS) return { ok: true };
  if (!renovando) {
    renovando = (async () => {
      let r;
      try { r = await authSb('/token?grant_type=refresh_token', { refresh_token: local.rt }); }
      catch { r = null; }
      if (r && r.status < 400 && r.j.refresh_token) {
        local.rt = r.j.refresh_token; local.lastOk = Date.now();
        try { guardarCuentaArchivo(dir, local); } catch { /* solo lectura */ }
        return { ok: true };
      }
      if (r && r.status >= 400 && r.status < 500 && r.status !== 429) { borrarCuenta(dir); return { ok: false, motivo: 'sesion' }; }
      if (Date.now() - (Number(local.lastOk) || 0) < GRACIA_CUENTA_MS) return { ok: true, offline: true };
      return { ok: false, motivo: 'sin-conexion' };
    })().finally(() => { renovando = null; });
  }
  return renovando;
}

/* Frena la fuerza bruta: 6 fallos seguidos => 2 minutos de espera. */
const intentos = { fallos: 0, hasta: 0 };

/* Valida una clave escrita por la persona y, si sirve, la deja activada. */
async function activar(dir, texto) {
  const ahora = Date.now();
  if (ahora < intentos.hasta) {
    return { ok: false, error: 'Demasiados intentos. Espera ' + Math.ceil((intentos.hasta - ahora) / 1000) + ' s.' };
  }
  const fallo = (error) => {
    intentos.fallos += 1;
    if (intentos.fallos >= 6) { intentos.hasta = Date.now() + 120000; intentos.fallos = 0; }
    return { ok: false, error };
  };
  if (!claveValidaEnFormato(texto)) return fallo('La clave no tiene el formato correcto (XXXX-XXXX-XXXX).');
  const dev = idEquipo();
  const h = hashClave(texto);
  let r;
  try { r = await verificar(h, dev); }
  catch { return { ok: false, error: 'No se pudo comprobar la clave. Revisa tu conexión a internet.' }; }
  if (!r.ok) {
    return fallo(r.motivo === 'otro-equipo' ? 'Esta clave ya fue usada en otro equipo.'
      : r.motivo === 'expirada' ? 'Esta clave ha vencido.' : 'Clave no válida.');
  }
  intentos.fallos = 0;
  try { guardarLocal(dir, { h, device: dev, activatedAt: Date.now(), lastOk: Date.now() }); }
  catch { return { ok: false, error: 'No se pudo guardar la activación en esta carpeta (¿solo lectura?).' }; }
  return { ok: true };
}

/* Re-comprueba la clave cada "cadaMs" mientras la app está abierta. Si deja de ser válida
   (borrada, vencida, liberada para otro equipo...) llama a alBloquear(motivo) una sola vez. */
function vigilar(dir, cadaMs, alBloquear) {
  let activo = true;
  const t = setInterval(async () => {
    if (!activo) return;
    let r;
    try { r = await comprobarGuardada(dir); } catch { return; }
    if (!r.ok) { activo = false; clearInterval(t); try { alBloquear(r.motivo); } catch { /* ya cerrando */ } }
  }, cadaMs);
  if (t.unref) t.unref();
  return () => { activo = false; clearInterval(t); };
}

module.exports = {
  TOKENS_URL, MENSAJES, normalizarClave, formatoClave, hashClave, generarClave, claveValidaEnFormato,
  idEquipo, parsearLista, evaluar, comprobarGuardada, vigilar, activar, descargarLista, leerLocal, borrarLocal, leerCuenta,
  registrar, iniciarSesion, recuperar, emailValido, pasoActual, borrarCuenta, comprobarClave,
  googleInicio, googleIntercambiar, googleEscritorio, googleCancelar, cambiarNombre, cerrarSesion
};
