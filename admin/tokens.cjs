#!/usr/bin/env node
'use strict';
/* Kinox — administración de claves (SOLO PARA TI; no va dentro de la app).

   Uso:
     node admin/tokens.cjs add [--note "Juan"] [--device ABCDE-FGHJK] [--days 30] [--count 5]
     node admin/tokens.cjs list
     node admin/tokens.cjs remove <id | clave>

   MODO WORKER (recomendado, una clave = un solo equipo de verdad):
     set KINOX_ADMIN_URL=https://kinox-acceso.TU-USUARIO.workers.dev
     set KINOX_ADMIN_TOKEN=el-secreto-que-pusiste-en-wrangler
     node admin/tokens.cjs reset <id>     (libera una clave para usarla en otro equipo)

   MODO GITHUB (alternativa sin servidor): edita tokens.json en GitHub con la API. Necesitas un token personal de GitHub
   (fine-grained, permiso "Contents: Read and write" SOLO sobre r1gox/ConfigsTV):

     Windows (cmd):   set GITHUB_TOKEN=github_pat_xxxxx
     PowerShell:      $env:GITHUB_TOKEN="github_pat_xxxxx"

   NUNCA pongas ese token dentro de la app ni lo subas a GitHub.
   Variables opcionales: KINOX_REPO (r1gox/ConfigsTV), KINOX_BRANCH (main),
   KINOX_FILE (tokens.json). Para probar sin GitHub: KINOX_TOKENS_FILE=ruta\local.json */
const fs = require('node:fs');
const crypto = require('node:crypto');
const acceso = require('../desktop/acceso.cjs');

const REPO = process.env.KINOX_REPO || 'r1gox/ConfigsTV';
const BRANCH = process.env.KINOX_BRANCH || 'main';
const FILE = process.env.KINOX_FILE || 'tokens.json';
const LOCAL = process.env.KINOX_TOKENS_FILE || '';
const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const ADMIN_URL = (process.env.KINOX_ADMIN_URL || '').replace(/\/+$/, '');
const ADMIN_TOKEN = process.env.KINOX_ADMIN_TOKEN || '';

function fail(msg) { console.error('Error: ' + msg); process.exit(1); }

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { o[argv[i].slice(2)] = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true; }
    else o._.push(argv[i]);
  }
  return o;
}

/* ---- almacenamiento: GitHub o archivo local ---- */
async function gh(method, body) {
  const url = 'https://api.github.com/repos/' + REPO + '/contents/' + FILE + (method === 'GET' ? '?ref=' + encodeURIComponent(BRANCH) : '');
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'kinox-admin', 'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return res;
}
async function cargar() {
  if (LOCAL) {
    if (!fs.existsSync(LOCAL)) return { data: { version: 1, tokens: [] }, sha: null };
    return { data: JSON.parse(fs.readFileSync(LOCAL, 'utf8')), sha: null };
  }
  if (!GH_TOKEN) fail('Falta la variable GITHUB_TOKEN (ver las instrucciones al inicio de admin/tokens.cjs).');
  const res = await gh('GET');
  if (res.status === 404) return { data: { version: 1, tokens: [] }, sha: null };
  if (!res.ok) fail('GitHub respondió ' + res.status + ': ' + (await res.text()).slice(0, 200));
  const j = await res.json();
  return { data: JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')), sha: j.sha };
}
async function guardar(data, sha, mensaje) {
  if (Array.isArray(data)) data = { version: 1, tokens: data };
  const texto = JSON.stringify(data, null, 2) + '\n';
  if (LOCAL) { fs.writeFileSync(LOCAL, texto); return; }
  const res = await gh('PUT', {
    message: mensaje, branch: BRANCH, sha: sha || undefined,
    content: Buffer.from(texto, 'utf8').toString('base64')
  });
  if (!res.ok) fail('No se pudo guardar en GitHub (' + res.status + '): ' + (await res.text()).slice(0, 200));
}
function lista(data) { return Array.isArray(data) ? data : (data.tokens = data.tokens || []); }


/* ---- modo Worker ---- */
async function worker(method, ruta, cuerpo) {
  if (!ADMIN_TOKEN) fail('Falta KINOX_ADMIN_TOKEN.');
  const res = await fetch(ADMIN_URL + ruta, {
    method, headers: { Authorization: 'Bearer ' + ADMIN_TOKEN, 'Content-Type': 'application/json' },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined
  });
  let j = {}; try { j = await res.json(); } catch { /* sin cuerpo */ }
  if (!res.ok) fail((j && j.error) || ('El Worker respondió ' + res.status));
  return j;
}
function parseOpciones(o) {
  const count = Math.max(1, Math.min(100, parseInt(o.count, 10) || 1));
  const dias = o.days ? parseInt(o.days, 10) : 0;
  if (o.days && !(dias > 0)) fail('--days debe ser un número mayor que 0');
  let device = null;
  if (o.device) {
    device = String(o.device).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (device.length !== 10) fail('El ID de equipo debe tener 10 caracteres (ej. ABCDE-FGHJK).');
    device = device.slice(0, 5) + '-' + device.slice(5);
  }
  return { count, dias, device };
}
async function addWorker(o) {
  const { count, dias, device } = parseOpciones(o);
  const items = [], nuevas = [];
  for (let i = 0; i < count; i++) {
    const clave = acceso.generarClave(), id = crypto.randomBytes(4).toString('hex');
    items.push({ id, h: acceso.hashClave(clave), device, note: typeof o.note === 'string' ? o.note : '',
      expires: dias ? new Date(Date.now() + dias * 86400000).toISOString() : null });
    nuevas.push({ clave, id });
  }
  await worker('POST', '/v1/admin/add', { items });
  console.log('\nClave(s) creada(s). Cópialas ahora: no se pueden volver a ver (solo se guarda su huella).\n');
  for (const n of nuevas) console.log('  ' + n.clave + '   (id ' + n.id + ')');
  console.log('\n' + (device ? 'Fijada de antemano al equipo ' + device + '.' : 'Se ligará al PRIMER equipo que la use; en cualquier otro dará error.') +
    (dias ? ' Vence en ' + dias + ' día(s).' : '') + '\nEl cambio es inmediato.');
}
async function listWorker() {
  const { tokens } = await worker('GET', '/v1/admin/list');
  if (!tokens.length) return console.log('No hay claves.');
  console.log('ID        EQUIPO        CREADA       VENCE        NOTA');
  for (const t of tokens) {
    console.log(String(t.id).padEnd(9) + ' ' + String(t.device || '(sin usar)').padEnd(13) + ' ' +
      String((t.created || '-').slice(0, 10)).padEnd(12) + ' ' + String((t.expires || '-').slice(0, 10)).padEnd(12) + ' ' + (t.note || ''));
  }
  console.log('\nTotal: ' + tokens.length);
}
async function removeWorker(o) {
  const que = o._[1];
  if (!que) fail('Indica el id o la clave a borrar.');
  await worker('POST', '/v1/admin/remove', acceso.claveValidaEnFormato(que) ? { h: acceso.hashClave(que) } : { id: que });
  console.log('Borrada. Deja de funcionar en la próxima comprobación de la app.');
}
async function resetWorker(o) {
  const id = o._[1];
  if (!id) fail('Indica el id. Ej.: node admin/tokens.cjs reset a1b2c3d4');
  await worker('POST', '/v1/admin/reset', { id });
  console.log('Liberada: la próxima persona que la use la ligará a su equipo.');
}

/* ---- comandos (modo GitHub) ---- */
async function add(o) {
  const count = Math.max(1, Math.min(100, parseInt(o.count, 10) || 1));
  const dias = o.days ? parseInt(o.days, 10) : 0;
  if (o.days && !(dias > 0)) fail('--days debe ser un número mayor que 0');
  let device = null;
  if (o.device) {
    device = String(o.device).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (device.length !== 10) fail('El ID de equipo debe tener 10 caracteres (ej. ABCDE-FGHJK).');
    device = device.slice(0, 5) + '-' + device.slice(5);
  }
  const { data, sha } = await cargar();
  const arr = lista(data);
  const nuevas = [];
  for (let i = 0; i < count; i++) {
    const clave = acceso.generarClave();
    arr.push({
      id: crypto.randomBytes(4).toString('hex'), h: acceso.hashClave(clave), device,
      note: typeof o.note === 'string' ? o.note : '', created: new Date().toISOString(),
      expires: dias ? new Date(Date.now() + dias * 86400000).toISOString() : null
    });
    nuevas.push({ clave, id: arr[arr.length - 1].id });
  }
  await guardar(data, sha, 'add ' + count + ' token(s)');
  console.log('\nClave(s) creada(s). Cópialas ahora: no se pueden volver a ver (solo se guarda su huella).\n');
  for (const n of nuevas) console.log('  ' + n.clave + '   (id ' + n.id + ')');
  console.log('\n' + (device ? 'Fijada al equipo ' + device + '.' : 'Sin equipo fijo: sirve en cualquier equipo (se puede compartir).') +
    (dias ? ' Vence en ' + dias + ' día(s).' : '') +
    '\nGitHub puede tardar ~5 minutos en publicar el cambio.');
}
async function list() {
  const { data } = await cargar();
  const arr = lista(data);
  if (!arr.length) return console.log('No hay claves.');
  console.log('ID        EQUIPO        CREADA       VENCE        NOTA');
  for (const t of arr) {
    if (typeof t === 'string') { console.log('(texto)   -             -            -            ' + (t.length === 64 ? 'huella ' + t.slice(0, 8) + '…' : t)); continue; }
    console.log(String(t.id || '-').padEnd(9) + ' ' + String(t.device || '(cualquiera)').padEnd(13) + ' ' +
      String((t.created || '-').slice(0, 10)).padEnd(12) + ' ' + String((t.expires || '-').slice(0, 10)).padEnd(12) + ' ' + (t.note || ''));
  }
  console.log('\nTotal: ' + arr.length);
}
async function remove(o) {
  const que = o._[1];
  if (!que) fail('Indica el id o la clave a borrar. Ej.: node admin/tokens.cjs remove a1b2c3d4');
  const { data, sha } = await cargar();
  const arr = lista(data);
  const h = acceso.claveValidaEnFormato(que) ? acceso.hashClave(que) : null;
  const antes = arr.length;
  const resto = arr.filter((t) => {
    if (typeof t === 'string') return !(h && (t === que || acceso.hashClave(t) === h || t.toLowerCase() === h));
    return !(t.id === que || (h && (t.h === h || (t.key && acceso.hashClave(t.key) === h))));
  });
  if (resto.length === antes) fail('No encontré esa clave/id.');
  if (Array.isArray(data)) await guardar(resto, sha, 'remove token'); else { data.tokens = resto; await guardar(data, sha, 'remove token'); }
  console.log('Borrada. Quedan ' + resto.length + '. La app la rechazará en su próxima comprobación (GitHub puede tardar ~5 min).');
}

(async () => {
  const o = args(process.argv.slice(2));
  const cmd = o._[0];
  if (ADMIN_URL) {
    if (cmd === 'add') return addWorker(o);
    if (cmd === 'list') return listWorker();
    if (cmd === 'remove') return removeWorker(o);
    if (cmd === 'reset') return resetWorker(o);
  } else {
    if (cmd === 'add') return add(o);
    if (cmd === 'list') return list();
    if (cmd === 'remove') return remove(o);
    if (cmd === 'reset') fail('reset solo existe en modo Worker (KINOX_ADMIN_URL).');
  }
  console.log('Uso:\n  node admin/tokens.cjs add [--note "Juan"] [--device ABCDE-FGHJK] [--days 30] [--count 5]\n  node admin/tokens.cjs list\n  node admin/tokens.cjs remove <id | clave>\n  node admin/tokens.cjs reset <id>        (solo modo Worker)');
})().catch((e) => fail(e.message || String(e)));
