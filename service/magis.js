/*
 * Magis portal client for the Kinox webOS port.
 *
 * PROVENANCE
 * ----------
 * Protocol recovered statically from Kinox.apk (4.34.4):
 *   - body crypto: fc/b.java (DESede/ECB/PKCS5) + dc/a.java (base64)
 *   - portal key : AndroidManifest meta-data PORTAL_KEY, decrypted with
 *                  jb/b.java + fc/b.java using the literal in k2/b.java
 *   - endpoints  : classes2.dex strings (/api/portalCore/...)
 *   - constants  : build config (portalCode masnew, apkVer header 43404)
 * Updated 2026-11-12 from NF 6.5.8 native initialization and authorized
 * network diagnostics: runtime key, application identity, version and host.
 * Fresh activation, catalog (270 items) and detail verified from Windows.
 *
 * Supports device activation and explicit account login. Credentials are used
 * only for the requested login; passwords and sessions are not persisted.
 *
 * ES5/CommonJS on purpose: webOS 4 ships an old Node.js inside its services.
 */
'use strict';

var crypto = require('crypto');
var https = require('https');
var http = require('http');
var url = require('url');
var dnsx = require('./dnsx');
var rangerCodec = require('./ranger-protocol').create(liveDigestHex);
var rangerSlb = require('./ranger-slb');
var nfAccountProtocol = require('./nf-protocol');
var timing = require('./timing');

/* --------------------------------------------------------------- constants */
// NF 6.5.8: native initialization -> d5.a.j -> s7.a legacy decoder.
// Both directions verified against a fresh device activation and catalog.
// Clave 3DES validada contra la implementación XuperTV que funciona en Roku.
var KEY_HEX = 'db5ddfdb869cff5e1beffe1cd37fdadb4f7fdfcdde69dd5b';
var HOSTS = [
  'oujlkyh.ykdgmofwi.com',
  'ftmrmy.jdfey0cd.com',
  'fuxok.nguvmqhpk.com',
  'eajmnp.hcgv1dt8.com',
  'mptec.dhkrxuzcy.com',
  'hinumz.a878kkoyc.com',
  'krdwvd.swcaw7qx.com',
  'osuhk.m3x8o50te.com',
  'oogoy.f30c96w8.com'
];
var PORTAL_CODE = 'masnew';
var APP_ID = 'com.android.msandroid';
var APK_VERSION = '49920';
var SPKG_VER = '2024-12-06 10:43:45_33_13_';
var APK_VER_HEADER = '49920';
var USER_AGENT = 'okhttp/3.12.12';
var CONTENT_TYPE = 'application/json;charset=utf-8';
var SNTOKEN_SALT = 'ntFT65w6itH!lHCPw7D=@qnsFC5adD28';
var CLIENT_META_SALT = '213f24ac-14b7-4c03-a209-383ead1b014f';
var FIXED_MAC = '02:00:00:00:00:00';
var FIXED_RESERVE1 = '583442714b345572434a4d5769637461545a735936413d3d'; // generado por dispositivo, como en el cliente Roku
var FIXED_DRM_ID = '0iSGEyv2EqiS/nqI/I3hqdu12irw5Q3/uqrWvRFx9bM='; // generado por dispositivo, como en el cliente Roku
var UA_CDN = 'Ranger/4.9.4-17294ac0';
var RANGER_COMMUNICATION_KEY = '6cf2589b-d21e-4fbf-8bf2-d346364b4a42';
/* Identidades Ranger para SLB/CDN. El error Auth.InvalidParameter.App (401)
 * indica que el header App no coincide con el que el token de auth espera.
 * Se prueba primero la identidad del portal (misma que startPlayVOD) y luego
 * variantes conocidas del cliente Magis/NF. */
var RANGER_IDENTITIES = (function () {
  var list = [
    { app: APP_ID, version: APK_VERSION, userAgent: UA_CDN },
    { app: 'com.android.msandroid', version: '43404', userAgent: 'Ranger/4.9.4-17294ac0' },
    { app: 'com.msandroid.mobile', version: '60291', userAgent: 'Ranger/4.9.5-ebebe425' },
    { app: 'com.android.msandroid', version: '60291', userAgent: 'Ranger/4.9.5-ebebe425' },
    { app: 'com.msandroid.mobile', version: '43404', userAgent: 'Ranger/4.9.4-17294ac0' },
    { app: 'com.android.msandroid', version: APK_VERSION, userAgent: UA_CDN },
    { app: 'com.msandroid.mobile', version: APK_VERSION, userAgent: UA_CDN }
  ];
  var out = [];
  var seen = {};
  for (var i = 0; i < list.length; i++) {
    var key = list[i].app + '|' + list[i].version + '|' + list[i].userAgent;
    if (seen[key]) { continue; }
    seen[key] = true;
    out.push(list[i]);
  }
  return out;
})();

/* Si la URL de auth del CDN trae app=/apk=/package=, esa identidad tiene prioridad. */
function identityFromAuthUrl(authUrl) {
  var a = trim(authUrl);
  if (!a) { return null; }
  var q = a.indexOf('?') >= 0 ? a.slice(a.indexOf('?') + 1) : a;
  var parts = q.split('&');
  var found = {};
  for (var i = 0; i < parts.length; i++) {
    var kv = parts[i].split('=');
    var k = decodeURIComponent(trim(kv[0] || '')).toLowerCase();
    var v = decodeURIComponent(trim(kv[1] || ''));
    if (!k || !v) { continue; }
    if (k === 'app' || k === 'apk' || k === 'package' || k === 'appid' || k === 'app_id') {
      found.app = v;
    }
    if (k === 'appver' || k === 'app_ver' || k === 'version' || k === 'apkver' || k === 'apk_ver') {
      found.version = v;
    }
  }
  if (!found.app) { return null; }
  return {
    app: found.app,
    version: found.version || APK_VERSION,
    userAgent: UA_CDN
  };
}

var RATE_MS = 450;          // portal pacing (observed safe value)
var REQUEST_TIMEOUT = 20000;
var TREE_TTL = 10 * 60 * 1000;
var SEARCH_TTL = 3 * 60 * 1000;
var SLB_TTL = 5 * 60 * 1000;

var ROOT_CODES = {
  featured: 'masnew_featured',
  movies: 'masnew_movies',
  series: 'masnew_series',
  anime: 'masnew_anime',
  kids: 'masnew_kids',
  free: 'masnew_free'
};

var ROOT_CATEGORY = {
  featured: 'destacado',
  movies: 'pelicula',
  series: 'serie',
  anime: 'anime',
  kids: 'infantil',
  free: 'gratis'
};

var DEVICE_FIXED = {
  loginType: '2', appLanguage: 'en', hardwareInfo: 'ranchu',
  model: 'sdk_gphone64_arm64', product: 'sdk_gphone64_arm64', cpu: 'arm64-v8a',
  B29: '', reserve1: FIXED_RESERVE1, deviceToken: '', drmId: FIXED_DRM_ID, sdkVer: 33
};
var activeDeviceIds = null;
function createDeviceIds() {
  return { drmId: FIXED_DRM_ID, reserve1: FIXED_RESERVE1 };
}

var FINGERPRINT_FIXED = {
  board: 'goldfish_arm64', brand: 'google', cpuAbi: 'arm64-v8a', device: 'emu64a',
  diskInfo: '8GB', display: 'sdk_gphone64_arm64',
  fingerprint: 'google/sdk_gphone64_arm64/emu64a:14/UE1A.230829.036/11228894:user/release-keys',
  hardware: 'ranchu', host: 'abfarm', manufacturer: 'Google', ramSize: '4GB',
  romSize: '8GB', tags: 'release-keys', verId: ''
};

/* ------------------------------------------------------------------ crypto */
function bufFrom(value, enc) {
  return Buffer.from ? Buffer.from(value, enc) : new Buffer(value, enc);
}
function bufAlloc(size) {
  if (Buffer.alloc) { return Buffer.alloc(size); }
  var b = new Buffer(size);
  b.fill(0);
  return b;
}

var EMPTY_IV = bufFrom('', 'binary');

function encryptBody(plain) {
  var c = crypto.createCipheriv('des-ede3', bufFrom(KEY_HEX, 'hex'), EMPTY_IV);
  var raw = Buffer.concat([c.update(bufFrom(plain, 'utf8')), c.final()]);
  return bufFrom(raw.toString('base64'), 'ascii').toString('hex');
}

function decryptBlob(wire) {
  var b64 = bufFrom(wire, 'hex').toString('ascii');
  var d = crypto.createDecipheriv('des-ede3', bufFrom(KEY_HEX, 'hex'), EMPTY_IV);
  return Buffer.concat([d.update(bufFrom(b64, 'base64')), d.final()]).toString('utf8');
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

/* ----------------------------------------------------------------- helpers */
function text(value) {
  if (value === null || value === undefined) { return ''; }
  return String(value);
}

function trim(value) {
  return text(value).replace(/^\s+|\s+$/g, '');
}

function imageOf(asset, type) {
  var list = asset && asset.posterList;
  if (!list || !list.length) { return ''; }
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].fileType === type && trim(list[i].fileUrl) !== '') {
      return trim(list[i].fileUrl);
    }
  }
  return '';
}

function genresOf(asset) {
  var raw = text(asset && asset.tags);
  if (!raw) { return []; }
  var parts = raw.split(',');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var g = trim(parts[i]);
    if (g) { out.push(g); }
  }
  return out;
}

/* ----------------------------------------------------------------- session */
var session = { sn: '', userId: '', userToken: '', snToken: '', portalCode: '', ready: false, busy: false };
var sessionWaiters = null;
var accountLoginBusy = false;

var accountLabel = '';
var accountRemembered = false;
var accountListener = null;

function notifyAccount() {
  if (!accountListener) { return; }
  try { accountListener(); } catch (_) { /* storing is best effort */ }
}
function setAccountListener(fn) { accountListener = typeof fn === 'function' ? fn : null; }
function setAccountRemembered(on) { accountRemembered = !!on; }

function clearPortalCaches() {
  treeCache = {}; searchCache = {}; itemCache = {}; slbCache = null; audioCache = {};
  liveResolveCache = {}; liveChannelCache = {}; liveCategoriesCache = null;
  liveGeneration++; liveRejectedAt = {};
}

function accountSnapshot() {
  if (!session.ready || !session.accountAuthenticated || !session.userId || !session.userToken) { return null; }
  return {
    v: 1, userId: session.userId, userToken: session.userToken, portalCode: session.portalCode || '',
    sn: session.sn || '', snToken: session.snToken || '', label: accountLabel
  };
}

function restoreAccount(saved) {
  if (!saved || saved.v !== 1 || typeof saved.userId !== 'string' || typeof saved.userToken !== 'string') { return false; }
  if (!trim(saved.userId) || !trim(saved.userToken)) { return false; }
  if (session.ready || sessionWaiters || accountLoginBusy) { return false; }
  session.userId = trim(saved.userId); session.userToken = trim(saved.userToken);
  session.portalCode = trim(saved.portalCode);
  session.sn = trim(saved.sn); session.snToken = trim(saved.snToken);
  session.ready = true; session.accountAuthenticated = true; session.requiresAccountLogin = false;
  accountLabel = text(saved.label).slice(0, 120);
  timing.log('cuenta: sesión restaurada del equipo (sin volver a iniciar sesión)');
  return true;
}

function accountStatus() {
  var authenticated = !!(session.ready && session.accountAuthenticated);
  return {
    authenticated: authenticated,
    account: authenticated ? accountLabel : '',
    expired: !!session.requiresAccountLogin,
    remembered: authenticated && accountRemembered,
    canRemember: accountRemembered
  };
}

function logoutAccount(done) {
  if (accountLoginBusy) { return done(new Error('Hay un inicio de sesión en curso')); }
  session.ready = false; session.accountAuthenticated = false; session.requiresAccountLogin = false;
  session.userId = ''; session.userToken = ''; session.portalCode = ''; session.snToken = '';
  accountLabel = '';
  clearPortalCaches();
  timing.log('cuenta: sesión cerrada desde Mi cuenta; se usará una sesión anónima');
  notifyAccount();
  done(null, { authenticated: false });
}

function loginAccount(credentials, done) {
  if (accountLoginBusy) return done(new Error('Ya hay un inicio de sesión en curso'));
  var bean;
  try { bean = nfAccountProtocol.createLoginBean(credentials, FIXED_MAC); }
  catch (error) { return done(error); }
  var label = bean.userName;
  accountLoginBusy = true;
  function begin() {
    call('v8/login', bean, { baseFields: false }, function (error, user) {
      bean.password = ''; bean.userName = '';
      accountLoginBusy = false;
      if (error) return done(error);
      if (!user || !user.userId || !user.userToken) return done(new Error('El servidor no devolvió una sesión de cuenta'));
      session.userId = trim(user.userId); session.userToken = trim(user.userToken);
      session.portalCode = trim(user.portalCodeList && user.portalCodeList[0] && user.portalCodeList[0].portalCode);
      session.ready = true; session.accountAuthenticated = true; session.requiresAccountLogin = false;
      accountLabel = label;
      clearPortalCaches();
      timing.log('cuenta: sesión iniciada');
      notifyAccount();
      done(null, { authenticated: true });
    });
  }
  if (sessionWaiters) sessionWaiters.push(function () { begin(); });
  else begin();
}

var queues = { play: [], normal: [], background: [] };
var lastCallAt = 0;
var playActive = 0;
var playHoldUntil = 0;
var holdTimer = null;
var PLAY_HOLD_MS = 4000;

function queuedCount() {
  return queues.play.length + queues.normal.length + queues.background.length;
}

function backgroundHeld() {
  return playActive > 0 || Date.now() < playHoldUntil;
}

function enqueue(fn, priority, isStale, onDrop) {
  var name = queues[priority] ? priority : 'normal';
  queues[name].push({ run: fn, stale: isStale, drop: onDrop });
  drain();
}

function nextItem() {
  var order = ['play', 'normal', 'background'];
  for (var o = 0; o < order.length; o++) {
    var q = queues[order[o]];
    if (order[o] === 'background' && backgroundHeld()) { continue; }
    while (q.length) {
      var item = q.shift();
      if (item.stale && item.stale()) {
        if (item.drop) { setTimeout(item.drop, 0); }
        continue;
      }
      return item;
    }
  }
  return null;
}

function hasRunnable() {
  return queues.play.length > 0 || queues.normal.length > 0 ||
    (queues.background.length > 0 && !backgroundHeld());
}

function scheduleHoldEnd() {
  if (holdTimer || !queues.background.length || playActive > 0) { return; }
  var wait = playHoldUntil - Date.now();
  if (wait <= 0) { return; }
  holdTimer = setTimeout(function () { holdTimer = null; drain(); }, wait + 5);
}

function drain() {
  if (session.busy) { return; }
  if (!hasRunnable()) { scheduleHoldEnd(); return; }
  var wait = lastCallAt + RATE_MS - Date.now();
  if (wait > 0) {
    session.busy = true;
    setTimeout(function () { session.busy = false; drain(); }, wait);
    return;
  }
  var item = nextItem();
  if (!item) { scheduleHoldEnd(); return; }
  session.busy = true;
  lastCallAt = Date.now();
  item.run(function () {
    session.busy = false;
    drain();
  });
}

var playGeneration = { vod: 0, live: 0 };
function beginPlayback(kind) {
  playGeneration[kind] = (playGeneration[kind] || 0) + 1;
  playActive++;
  var ticket = { kind: kind, gen: playGeneration[kind], ended: false };
  ticket.opts = { priority: 'play', play: ticket };
  return ticket;
}
function endPlayback(ticket) {
  if (!ticket || ticket.ended) { return; }
  ticket.ended = true;
  playActive = Math.max(0, playActive - 1);
  playHoldUntil = Math.max(playHoldUntil, Date.now() + PLAY_HOLD_MS);
  drain();
}
function ticketStale(ticket) {
  return !!ticket && ticket.gen !== playGeneration[ticket.kind];
}
function supersededError() {
  var err = new Error('Reproducción reemplazada por otra más reciente');
  err.superseded = true;
  return err;
}

function deviceDict() {
  var d = {};
  for (var k in DEVICE_FIXED) {
    if (Object.prototype.hasOwnProperty.call(DEVICE_FIXED, k)) { d[k] = DEVICE_FIXED[k]; }
  }
  d.apkVersion = APK_VERSION;
  d.sysVersion = SPKG_VER;
  d.appId = APP_ID;
  d.sn = session.sn;
  if (activeDeviceIds) { d.reserve1 = activeDeviceIds.reserve1; d.drmId = activeDeviceIds.drmId; }
  return d;
}

function randomUuidV4() {
  var b = crypto.randomBytes(16), hex = [], idx;
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  for (idx = 0; idx < 16; idx++) { hex.push((b[idx] < 16 ? '0' : '') + b[idx].toString(16)); }
  return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-' +
    hex.slice(6, 8).join('') + '-' + hex.slice(8, 10).join('') + '-' + hex.slice(10, 16).join('');
}

function post(path, body, done) {
  var origDone = done;
  var settled = false;
  done = function (err, result) {
    if (settled) { return; }
    settled = true;
    clearTimeout(deadline);
    origDone(err, result, { server: attempt + 1 });
  };
  var deadline = setTimeout(function () {
    done(new Error(path + ': el portal no respondió dentro de 25 segundos'));
  }, 25000);
  var payload;
  try {
    payload = encryptBody(JSON.stringify(body));
  } catch (encErr) {
    return done(new Error(path + ': error cifrando cuerpo: ' + encErr.message));
  }
  var host = HOSTS[0];
  var attempt = 0;

  function nextHost(err) {
    if (settled) { return; }
    attempt++;
    if (attempt < HOSTS.length) {
      host = HOSTS[attempt];
      setup();
      return;
    }
    done(err);
  }

  function setup() {
    if (settled) { return; }
    var traceId = randomUuidV4();
    var clientMeta = crypto.createHash('md5').update(traceId + CLIENT_META_SALT).digest('hex');
    var baseOptions = {
      hostname: host,
      servername: host,
      rejectUnauthorized: true,
      path: '/api/portalCore/' + path,
      method: 'POST',
      headers: {
        apk: APP_ID,
        apkVer: APK_VER_HEADER,
        spkgVer: SPKG_VER,
        'X-Request-Trace': traceId,
        'X-Client-Meta': clientMeta,
        'User-Agent': USER_AGENT,
        'Content-Type': CONTENT_TYPE,
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    dnsx.prepare(baseOptions, function (prepErr, options) {
      if (settled) { return; }
      if (prepErr) { return nextHost(prepErr); }

      var req = https.request(options, function (res) {
        var chunks = [];
        if (res.statusCode === 429) {
          res.resume();
          return done(rateLimitError(path));
        }
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var raw = Buffer.concat(chunks).toString('utf8');
          var answer;
          try {
            answer = JSON.parse(raw);
          } catch (e) {
            return done(new Error(path + ': respuesta no JSON (' + res.statusCode + ')'));
          }
          var code = answer.returnCode === undefined || answer.returnCode === null ? '' : String(answer.returnCode);
          if (code !== '' && code !== '0') {
            var portalMsg = text(answer.errorMessage);
            var err = portalError(path, code, portalMsg);
            return done(err);
          }
          if (typeof answer.data === 'string' && answer.data !== '') {
            var plain;
            try {
              plain = decryptBlob(answer.data);
            } catch (e2) {
              return done(new Error(path + ': no se pudo descifrar la respuesta (' + e2.message + ')'));
            }
            try {
              return done(null, JSON.parse(plain));
            } catch (e3) {
              return done(new Error(path + ': respuesta descifrada no JSON'));
            }
          }
          done(null, answer.data !== undefined && answer.data !== null ? answer.data : answer);
        });
      });

      req.setTimeout(REQUEST_TIMEOUT, function () {
        req.abort();
      });
      req.on('timeout', function () {
        req.abort();
      });
      req.on('error', function (e) { nextHost(e); });
      req.write(payload);
      req.end();
    });
  }

  setup();
}

var REGION_BLOCK_TEXT = 'El servicio no está disponible en tu región (bloqueo por país). ' +
  'Prueba con una VPN de Latinoamérica, por ejemplo Perú o México.';
var REGION_BLOCK_RETRY_MS = 5 * 60 * 1000;
var regionBlockedUntil = 0;
function isRegionBlock(code, message) {
  return code === 'portal100024' || /黑名单|区域/.test(message || '');
}
function regionBlockError(detail) {
  var err = new Error(REGION_BLOCK_TEXT);
  err.regionBlocked = true;
  err.portalDetail = detail;
  return err;
}

function portalError(path, code, message) {
  var detail = path + ' -> ' + code + ' ' + message;
  var err;
  if (code === 'portal200001') {
    err = new Error('El servidor ha dejado de aceptar la versión de aplicación enviada por Desktop (' +
      code + ', ' + path + '). No se pudo iniciar la sesión del dispositivo.');
    err.versionRejected = true;
  } else {
    err = isRegionBlock(code, message) ? regionBlockError(detail) : new Error(detail);
  }
  err.portalCode = code;
  err.portalDetail = detail;
  err.portalRoute = path;
  return err;
}

function rateLimitError(path) {
  var err = new Error('El servidor limita temporalmente las solicitudes (HTTP 429, ' +
    path + '). Esta respuesta no permite verificar la cuenta. Espera antes de volver a intentar.');
  err.httpStatus = 429;
  err.portalRoute = path;
  return err;
}

function call(path, bean, opts, done) {
  if (typeof opts === 'function') { done = opts; opts = {}; }
  opts = opts || {};
  var tQueued = Date.now();
  var queuedBehind = queuedCount() + (session.busy ? 1 : 0);
  var ticket = opts.play || null;
  var staleCheck = ticket ? function () { return ticketStale(ticket); } : null;
  var onDrop = function () {
    timing.log('portal ' + path + ' | descartada sin enviar: el usuario ya pidió otra reproducción');
    done(supersededError());
  };
  enqueue(function (release) {
    var tStart = Date.now();
    var body = {};
    var k;
    if (opts.baseFields !== false) {
      body.portalCode = session.portalCode || PORTAL_CODE;
      body.userId = session.userId;
      body.userToken = session.userToken;
    }
    var dev = deviceDict();
    for (k in dev) {
      if (Object.prototype.hasOwnProperty.call(dev, k)) { body[k] = dev[k]; }
    }
    for (k in bean) {
      if (Object.prototype.hasOwnProperty.call(bean, k)) { body[k] = bean[k]; }
    }
    post(path, body, function (err, data, meta) {
      release();
      timing.log('portal ' + path + ' | cola=' + (tStart - tQueued) + 'ms (detrás de ' + queuedBehind +
        ') | red=' + (Date.now() - tStart) + 'ms | servidor=#' + ((meta && meta.server) || '?') +
        ' → ' + (err ? 'ERROR: ' + timing.safeError(err) : 'ok'));
      if (opts.baseFields !== false && err && err.portalCode === 'aaa100028' && !opts._sessionRetried) {
        if (session.accountAuthenticated || session.requiresAccountLogin) {
          session.ready = false; session.accountAuthenticated = false; session.requiresAccountLogin = true;
          session.userId = ''; session.userToken = ''; slbCache = null;
          liveResolveCache = {};
          accountLabel = '';
          timing.log('cuenta: el servidor rechazó la sesión de cuenta (' + path + ', aaa100028); hay que volver a iniciar sesión');
          notifyAccount();
          return done(new Error('Tu sesión de cuenta venció. Inicia sesión en Ajustes → Mi cuenta.'));
        }
        console.log('[magis] sesión no iniciada (' + (err.portalCode || err.message) + '). Renovando sesión limpia...');
        session.ready = false;
        session.userId = '';
        session.userToken = '';
        session.snToken = '';
        return ensureSession(function (errSess) {
          if (errSess) { return done(err); }
          opts._sessionRetried = true;
          call(path, bean, opts, done);
        });
      }
      done(err, data);
    });
  }, opts.priority, staleCheck, onDrop);
}

function ensureSession(done) {
  if (session.requiresAccountLogin) return done(new Error('Inicia sesión en Ajustes → Mi cuenta.'));
  if (session.ready && session.userId && session.userToken) { return done(null, session); }
  if (regionBlockedUntil > Date.now()) { return done(regionBlockError('bloqueo de región recordado')); }
  if (sessionWaiters) { sessionWaiters.push(done); return; }
  sessionWaiters = [done];
  session.ready = false;
  var tSession = Date.now();
  timing.log('sesión: no había sesión lista, iniciando activación/renovación');
  var finished = false;
  var timer = setTimeout(function () {
    finish(new Error('La activación del dispositivo no respondió dentro de 25 segundos'));
  }, 25000);
  function finish(err) {
    if (finished) { return; }
    finished = true;
    clearTimeout(timer);
    timing.log('sesión: terminada en ' + (Date.now() - tSession) + 'ms → ' + (err ? 'ERROR: ' + timing.safeError(err) : 'ok'));
    var waiting = sessionWaiters;
    sessionWaiters = null;
    if (err && err.regionBlocked) {
      regionBlockedUntil = Date.now() + REGION_BLOCK_RETRY_MS;
      console.log('[magis] ' + (err.portalDetail || err.message));
    }
    if (err) {
      session.ready = false;
      session.userId = '';
      session.userToken = '';
      session.portalCode = '';
      session.accountAuthenticated = false;
      session.snToken = '';
    }
    for (var i = 0; i < waiting.length; i++) { waiting[i](err, err ? undefined : session); }
  }
  activeDeviceIds = createDeviceIds();
  var fp = {};
  var k;
  for (k in FINGERPRINT_FIXED) {
    if (Object.prototype.hasOwnProperty.call(FINGERPRINT_FIXED, k)) { fp[k] = FINGERPRINT_FIXED[k]; }
  }
  var deviceSeed = randomHex(16);
  fp.androidId = deviceSeed.slice(0, 16);
  fp.host = 'bc' + deviceSeed.slice(16, 24);
  fp.build = randomHex(4).slice(0, 7).replace(/[a-f]/g, '1');
  fp.cpuId = '';
  fp.serialNumber = 'unknown';
  fp.etheMac = FIXED_MAC;
  fp.gatewayMac = FIXED_MAC;
  fp.wifiMac = FIXED_MAC;

  call('v3/snToken', fp, { baseFields: false }, function (err, mint) {
    if (finished) { return; }
    if (err) { return finish(err); }
    var snToken = trim(mint && mint.snToken);
    if (!snToken) { return finish(new Error('el portal no devolvió snToken')); }
    var sn = mint && trim(mint.sn);
    if (!sn) {
      sn = crypto.createHash('md5').update(snToken + SNTOKEN_SALT).digest('hex');
    }
    session.snToken = snToken;
    session.sn = String(sn).toLowerCase();

    call('v8/active', {
      snToken: snToken, authVersion: '', authCode: '', preCode: '', macAddr: FIXED_MAC,
      reserve1: activeDeviceIds.reserve1, drmId: activeDeviceIds.drmId, openNum: 0, channel: 'default', matadata: '', signdata: ''
    }, { baseFields: false }, function (err2, active) {
      if (finished) { return; }
      if (err2) { return finish(err2); }
      session.userId = trim(active && active.userId);
      session.userToken = trim(active && active.userToken);
      var assignedPortals = active && active.portalCodeList;
      session.portalCode = assignedPortals && assignedPortals.length
        ? trim(assignedPortals[0] && assignedPortals[0].portalCode) : '';
      if (!session.userId || !session.userToken) { return finish(new Error('el portal no activó el dispositivo')); }
      session.ready = true;
      session.accountAuthenticated = false;
      slbCache = null;
      finish(null);
    });
  });
}

/* ------------------------------------------------------------ normalizers */
function itemFromAsset(asset, category, kind) {
  if (!asset || trim(asset.contentId) === '') { return null; }
  var type = trim(asset.programType) || 'movie';
  var isSeries = type === 'teleplay' || type === 'series' || (asset.volumnCount && parseInt(asset.volumnCount, 10) > 1);
  return {
    id: trim(asset.contentId),
    title: text(asset.name || asset.title),
    category: category || '',
    kind: kind || (isSeries ? 'serie' : 'película'),
    score: asset.score === undefined || asset.score === null || asset.score === '' ? '—' : text(asset.score),
    year: trim(asset.releaseTime || asset.releaseDate) ? trim(asset.releaseTime || asset.releaseDate).slice(0, 4) : '—',
    duration: text(asset.duration),
    genres: genresOf(asset),
    director: text(asset.director),
    actors: text(asset.actorDisplay || asset.actors),
    synopsis: text(asset.description || asset.synopsis),
    poster: imageOf(asset, 'icon') || imageOf(asset, 'poster'),
    landscape: imageOf(asset, 'poster') || imageOf(asset, 'stage'),
    backdrop: imageOf(asset, 'stage') || imageOf(asset, 'poster'),
    type: isSeries ? 'teleplay' : type,
    alias: text(asset.alias),
    country: trim(asset.originalCountry || asset.country),
    releaseDate: trim(asset.releaseTime || asset.releaseDate),
    tagline: trim(asset.viewPoint || asset.tagline),
    volumeCount: asset.volumnCount === undefined || asset.volumnCount === null ? (parseInt(asset.volumeCount, 10) || 0) : parseInt(asset.volumnCount, 10) || 0,
    updateCount: asset.updateCount === undefined || asset.updateCount === null ? 0 : parseInt(asset.updateCount, 10) || 0,
    moreAudio: asset.moreAudio !== undefined ? asset.moreAudio : 0,
    moreSubtitle: asset.moreSubtitle !== undefined ? asset.moreSubtitle : 0,
    row: '',
    shelveTime: trim(asset.shelveTime),
    streamUrl: '',
    portal: true
  };
}

/* ------------------------------------------------------------------- cache */
var treeCache = {};
var itemCache = {};
var searchCache = {};
var slbCache = null;

function remember(item) {
  if (item && item.id) { itemCache[item.id] = item; }
}

function itemsFromTree(tree, rootKey) {
  var rows = tree && tree.recommendList;
  var out = [];
  var category = ROOT_CATEGORY[rootKey] || '';
  if (!rows || !rows.length) { return out; }
  for (var r = 0; r < rows.length; r++) {
    var row = rows[r];
    var assets = row && row.assetList;
    if (!assets || !assets.length) { continue; }
    for (var a = 0; a < assets.length; a++) {
      var item = itemFromAsset(assets[a], category, null);
      if (!item) { continue; }
      item.row = text(row.name);
      if (rootKey === 'free' && /free\.kids/i.test(item.row) && item.category.indexOf('infantil') === -1) {
        item.category += ',infantil';
      }
      out.push(item);
      remember(item);
    }
  }
  return out;
}

/* -------------------------------------------------------------- public API */
function home(rootKey, done) {
  rootKey = ROOT_CODES[rootKey] ? rootKey : 'movies';
  var cached = treeCache[rootKey];
  if (cached && Date.now() - cached.at < TREE_TTL) {
    return done(null, { root: rootKey, items: cached.items, cached: true });
  }
  ensureSession(function (err) {
    if (err) { return done(err); }
    call('getNextColumns', {
      columnCode: ROOT_CODES[rootKey], pageNum: 1, pageSize: 60, version: ''
    }, function (err2, tree) {
      if (err2) { return done(err2); }
      var items = itemsFromTree(tree, rootKey);
      treeCache[rootKey] = { at: Date.now(), items: items };
      done(null, { root: rootKey, items: items, cached: false });
    });
  });
}

function search(value, opts, done) {
  if (typeof opts === 'function') { done = opts; opts = {}; }
  opts = opts || {};
  var pageNum = Math.max(1, parseInt(opts.pageNum, 10) || 1);
  var pageSize = Math.max(1, Math.min(100, parseInt(opts.pageSize, 10) || 20));
  var q = trim(value);
  if (!q) { return done(null, { items: [], total: 0 }); }
  var key = q.toLowerCase() + '|' + pageNum + '|' + pageSize;
  var cached = searchCache[key];
  if (cached && Date.now() - cached.at < SEARCH_TTL) {
    return done(null, { items: cached.items, total: cached.total, pageNum: pageNum, pageSize: pageSize, cached: true });
  }
  ensureSession(function (err) {
    if (err) { return done(err); }
    call('v3/searchByName', {
      value: q, type: '0', columnId: '', filter: '', pageNum: pageNum, pageSize: pageSize
    }, function (err2, answer) {
      if (err2) { return done(err2); }
      var groups = answer && answer.searchItemList;
      var out = [];
      var seen = {};
      if (groups && groups.length) {
        for (var g = 0; g < groups.length; g++) {
          var list = groups[g] && groups[g].itemList;
          if (!list || !list.length) { continue; }
          for (var i = 0; i < list.length; i++) {
            var item = itemFromAsset(list[i], '', null);
            if (!item || seen[item.id]) { continue; }
            seen[item.id] = true;
            out.push(item);
            remember(item);
          }
        }
      }
      var total = (answer && parseInt(answer.totalSize, 10)) || out.length;
      searchCache[key] = { at: Date.now(), items: out, total: total };
      done(null, { items: out, total: total, pageNum: pageNum, pageSize: pageSize, cached: false });
    });
  });
}

function detail(contentId, done, opts) {
  var id = trim(contentId);
  if (!id) { return done(new Error('falta contentId')); }
  opts = opts || {};
  ensureSession(function (err) {
    if (err) { return done(err); }
    call('v4/getItemData', {
      contentId: id, type: '0', sortType: '0', language: 'en', macAddr: FIXED_MAC
    }, function (err2, answer) {
      var cached = itemCache[id] || null;
      if (err2) {
        if (err2.portalCode === 'portal100006' && cached) {
          return done(null, { item: cached, episodes: [], seasons: [] });
        }
        if (err2.portalCode === 'portal100006') {
          var minimal = { item: { id: id, title: trim(opts.title), portal: true }, episodes: [], seasons: [] };
          var name = trim(opts.title);
          if (!name) { return done(null, minimal); }
          return search(name, { pageSize: 50 }, function () {
            var found = itemCache[id];
            done(null, found ? { item: found, episodes: [], seasons: [] } : minimal);
          });
        }
        return done(err2);
      }
      var data = answer && answer.assetData;
      if (!data) {
        return cached ? done(null, { item: cached, episodes: [], seasons: [] })
                      : done(new Error('el portal no devolvió datos del título'));
      }
      var item = itemFromAsset(data, cached ? cached.category : '', null);
      if (cached) {
        item.row = cached.row;
        item.category = cached.category;
      }
      remember(item);

      var episodes = [];
      var list = data.simpleProgramList;
      if (list && list.length) {
        for (var i = 0; i < list.length; i++) {
          var e = list[i];
          if (!e) { continue; }
          episodes.push({
            id: trim(e.contentId),
            title: text(e.name),
            name: text(e.name),
            number: e.seriesNumber === undefined || e.seriesNumber === null ? i + 1 : e.seriesNumber,
            duration: text(e.duration),
            quality: text(e.quality),
            picture: text(e.picture || e.pic || e.image || e.cover || e.posterUrl || e.poster),
            description: text(e.description || e.desc || e.synopsis || e.shortDescription || e.introduce)
          });
        }
      }
      var seasons = [];
      var sl = data.sameSeasonSeriesList;
      if (sl && sl.length) {
        for (var s = 0; s < sl.length; s++) {
          if (sl[s] && trim(sl[s].contentId)) {
            seasons.push({ id: trim(sl[s].contentId), number: sl[s].seasonNumber });
          }
        }
      }
      done(null, { item: item, episodes: episodes, seasons: seasons });
    });
  });
}

/* ------------------------------------------------------------------- play */
function slbBean() {
  var reserve = (activeDeviceIds && activeDeviceIds.reserve1) || FIXED_RESERVE1;
  return {
    hasPay: '0', userIdentity: '1', type: 'merge', appVer: APK_VERSION, lang: 'es',
    encMediaSupported: 1, liveCodeList: ['masnew_live'], appParams: '',
    reserve1: reserve, pipFlag: '0'
  };
}

function isCfl(urlStr) {
  var q = urlStr.slice(urlStr.lastIndexOf('?') + 1).split('&');
  for (var i = 0; i < q.length; i++) {
    if (trim(q[i]) === 'sign_type=cfl') { return true; }
  }
  return false;
}

function withScheme(addr, preferHttp) {
  var clean = trim(addr).replace(/\/+$/, '');
  if (/^https?:\/\//i.test(clean)) {
    return preferHttp
      ? clean.replace(/^https:\/\//i, 'http://')
      : clean.replace(/^http:\/\//i, 'https://');
  }
  return (preferHttp ? 'http://' : 'https://') + clean;
}

function pickVodAuthUrl(urls) {
  var list = urls || [];
  var fallback = '';
  for (var i = 0; i < list.length; i++) {
    var entry = list[i];
    var u = trim(entry && entry.url);
    if (!u) { continue; }
    if (!fallback) { fallback = u; }
    var isFree = trim(entry && entry.tag) === 'free' || u.indexOf('tag=free') !== -1;
    if ((isCfl(u) || trim(entry && entry.sign_type) === 'cfl') && isFree) {
      return u;
    }
  }
  for (var j = 0; j < list.length; j++) {
    var entry2 = list[j];
    var u2 = trim(entry2 && entry2.url);
    if (u2 && (trim(entry2 && entry2.tag) === 'free' || u2.indexOf('tag=free') !== -1)) {
      return u2;
    }
  }
  return fallback;
}

/* Todas las auth VOD candidatas (cfl+free primero, luego free, luego el resto). */
function collectVodAuthUrls(urls) {
  var list = urls || [];
  var out = [];
  var seen = {};
  function push(u) {
    u = trim(u);
    if (!u || seen[u]) { return; }
    seen[u] = true;
    out.push(u);
  }
  var i, entry, u, isFree, isC;
  for (i = 0; i < list.length; i++) {
    entry = list[i];
    u = trim(entry && entry.url);
    isFree = trim(entry && entry.tag) === 'free' || u.indexOf('tag=free') !== -1;
    isC = isCfl(u) || trim(entry && entry.sign_type) === 'cfl';
    if (u && isC && isFree) { push(u); }
  }
  for (i = 0; i < list.length; i++) {
    entry = list[i];
    u = trim(entry && entry.url);
    isFree = trim(entry && entry.tag) === 'free' || u.indexOf('tag=free') !== -1;
    if (u && isFree) { push(u); }
  }
  for (i = 0; i < list.length; i++) {
    push(list[i] && list[i].url);
  }
  return out;
}

function vodCdns(slb) {
  /* Igual que Xuper: priorizar CDN VOD CFL marcado como free. Cada CDN
     conserva su propio Content-Auth porque no todos los hosts comparten firma. */
  var out = [];
  var list = (slb && slb.cdn_list) || [];
  function addCdn(cdn, auth) {
    var bases = [];
    function addBase(addr) {
      var b = withScheme(addr, false);
      if (b && /^https:\/\//i.test(b) && bases.indexOf(b) === -1) { bases.push(b); }
    }
    addBase(cdn.main_addr);
    addBase(cdn.spared_addr);
    if (bases.length && auth) {
      out.push({ bases: bases, auth: auth, mainAddr: trim(cdn.main_addr) });
    }
  }
  /* Primera pasada: exactamente la prioridad de Xuper (CFL + free). */
  for (var i = 0; i < list.length; i++) {
    var cdn = list[i];
    if (!cdn || trim(cdn.tag) !== 'vod') { continue; }
    var urls = cdn.url_list || [];
    for (var j = 0; j < urls.length; j++) {
      var item = urls[j];
      var auth = trim(item && item.url);
      var free = trim(item && item.tag) === 'free' || auth.indexOf('tag=free') !== -1;
      if (auth && free && (isCfl(auth) || trim(item && item.sign_type) === 'cfl')) {
        addCdn(cdn, auth);
        break;
      }
    }
  }
  if (out.length) { return out; }
  /* Fallback: CDN VOD gratuito aunque no publique CFL. */
  for (var k = 0; k < list.length; k++) {
    var other = list[k];
    if (!other || trim(other.tag) !== 'vod') { continue; }
    var otherUrls = other.url_list || [];
    for (var n = 0; n < otherUrls.length; n++) {
      var candidate = trim(otherUrls[n] && otherUrls[n].url);
      var isFree = trim(otherUrls[n] && otherUrls[n].tag) === 'free' || candidate.indexOf('tag=free') !== -1;
      if (candidate && isFree) { addCdn(other, candidate); break; }
    }
  }
  return out;
}

function getSlb(done, opts) {
  if (slbCache && Date.now() < slbCache.at + SLB_TTL) { return done(null, slbCache.slb); }
  firstCall([
    { path: 'v15/getSlbInfo', bean: slbBean(), opts: opts },
    { path: 'v14/getSlbInfo', bean: slbBean(), opts: opts }
  ], function (err, slb) {
    if (err) { return done(err); }
    if (!vodCdns(slb).length) { return done(new Error('el portal no expuso CDN de vod libre')); }
    slbCache = { at: Date.now(), slb: slb };
    done(null, slb);
  });
}

function vodSlbCdns(slb) {
  var list = (slb && slb.cdn_list) || [];
  var type1 = list.filter(function (cdn) {
    return cdn && cdn.tag === 'vod' && String(cdn.cdn_type) === '1' && trim(cdn.main_addr) &&
      !!pickVodAuthUrl(cdn.url_list);
  });
  if (type1.length) { return type1; }
  /* Algunos despliegues solo publican CDN VOD sin cdn_type=1; igual se intenta SLB. */
  return list.filter(function (cdn) {
    return cdn && cdn.tag === 'vod' && trim(cdn.main_addr) && !!pickVodAuthUrl(cdn.url_list);
  });
}

/* Content-Auth del vivo usa path+query, no la URL absoluta. El header con
 * https://host/... provoca 403 en varios CDN CacheFly de VOD. */
function normalizeContentAuth(auth) {
  var a = trim(auth);
  if (!a) { return ''; }
  if (/^https?:\/\//i.test(a)) {
    try {
      var p = url.parse(a);
      return (p.pathname || '/') + (p.search || '');
    } catch (e) { return a; }
  }
  return a;
}

/* Licencias de una pista: el portal a veces usa license / licenseCode / file. */
function licensesOfTrack(track) {
  var out = [];
  var seen = {};
  function push(v) {
    v = trim(v);
    if (!v || seen[v]) { return; }
    seen[v] = true;
    out.push(v);
  }
  var list = (track && track.licenseList) || [];
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item) { continue; }
    if (typeof item === 'string') { push(item); continue; }
    push(item.license);
    push(item.licenseCode);
    push(item.licenseKey);
    push(item.code);
    push(item.file && item.file.license);
  }
  push(track && track.license);
  push(track && track.licenseCode);
  return out;
}

function mediaCodesOfTrack(track, catalogId) {
  var out = [];
  var seen = {};
  function push(v) {
    v = trim(v);
    if (!v || seen[v]) { return; }
    seen[v] = true;
    out.push(v);
  }
  push(track && track.contentId);
  push(track && track.mediaCode);
  push(track && track.media_code);
  push(track && track.movieId);
  push(track && track.fileId);
  push(catalogId);
  return out;
}

/* Sondea el CDN con Range bytes=0-0: evita devolver un enlace que ya responde 403. */
function probeCdnUrl(mediaUrl, headers, done) {
  var parsed;
  try { parsed = url.parse(mediaUrl); } catch (e) { return done(e); }
  if (!parsed || !parsed.hostname) { return done(new Error('URL CDN inválida')); }
  var secure = parsed.protocol === 'https:';
  var mod = secure ? https : http;
  var reqHeaders = {};
  var k;
  for (k in headers || {}) {
    if (Object.prototype.hasOwnProperty.call(headers, k)) { reqHeaders[k] = headers[k]; }
  }
  reqHeaders.Range = 'bytes=0-0';
  reqHeaders.Host = parsed.host;
  var opts = {
    hostname: parsed.hostname,
    port: parsed.port || (secure ? 443 : 80),
    path: parsed.path,
    method: 'GET',
    headers: reqHeaders,
    rejectUnauthorized: true,
    servername: parsed.hostname
  };
  var settled = false;
  function finish(err, ok) {
    if (settled) { return; }
    settled = true;
    done(err || null, ok);
  }
  dnsx.prepare(opts, function (prepErr, prepared) {
    if (prepErr) { return finish(prepErr); }
    var req = mod.request(prepared || opts, function (res) {
      res.resume();
      var code = res.statusCode || 0;
      if (code === 200 || code === 206) { return finish(null, true); }
      var err = new Error('CDN respondió HTTP ' + code);
      err.httpStatus = code;
      finish(err);
    });
    req.setTimeout(8000, function () { try { req.abort(); } catch (e1) {} });
    req.on('error', function (e) { finish(e); });
    req.on('timeout', function () { try { req.abort(); } catch (e2) {} finish(new Error('timeout CDN')); });
    req.end();
  });
}

/* Extrae URLs reproducibles de un play_info SLB (el esquema real varía). */
function extractSlbServers(info) {
  var out = [];
  var seen = {};
  function pushUrl(u, format) {
    u = trim(u);
    if (!u) { return; }
    /* SLB a veces devuelve host/path sin esquema. */
    if (!/^https?:\/\//i.test(u) && /^[\w.-]+\.[a-z]{2,}\//i.test(u)) {
      u = 'http://' + u;
    }
    if (!/^https?:\/\//i.test(u)) { return; }
    if (seen[u]) { return; }
    seen[u] = true;
    out.push({ media_url: u, media_format: format || '' });
  }
  function fromObj(obj, format) {
    if (!obj) { return; }
    if (typeof obj === 'string') { return pushUrl(obj, format); }
    pushUrl(obj.media_url, format || obj.media_format || obj.format);
    pushUrl(obj.mediaUrl, format || obj.media_format || obj.format);
    pushUrl(obj.url, format || obj.media_format || obj.format);
    pushUrl(obj.play_url, format || obj.media_format || obj.format);
    pushUrl(obj.playUrl, format || obj.media_format || obj.format);
    pushUrl(obj.stream_url, format || obj.media_format || obj.format);
    pushUrl(obj.streamUrl, format || obj.media_format || obj.format);
    pushUrl(obj.address, format || obj.media_format || obj.format);
    pushUrl(obj.path, format || obj.media_format || obj.format);
    pushUrl(obj.file_url, format || obj.media_format || obj.format);
    pushUrl(obj.fileUrl, format || obj.media_format || obj.format);
  }
  if (!info || typeof info !== 'object') { return out; }
  var fmt = trim(info.media_format || info.format || info.videoFormat);
  fromObj(info, fmt);
  var lists = [
    info.servers, info.server_list, info.serverList, info.cdn_list, info.cdnList,
    info.url_list, info.urlList, info.play_list, info.playList, info.media_list, info.mediaList
  ];
  for (var L = 0; L < lists.length; L++) {
    var list = lists[L];
    if (!list || !list.length) { continue; }
    for (var s = 0; s < list.length; s++) { fromObj(list[s], fmt); }
  }
  return out;
}

function playInfosOf(result) {
  if (!result) { return []; }
  if (Array.isArray(result)) { return result; }
  if (Array.isArray(result.play_infos)) { return result.play_infos; }
  if (Array.isArray(result.playInfos)) { return result.playInfos; }
  if (Array.isArray(result.data)) { return result.data; }
  if (result.data && Array.isArray(result.data.play_infos)) { return result.data.play_infos; }
  if (result.data && Array.isArray(result.data.playInfos)) { return result.data.playInfos; }
  return [];
}

function summarizePlayInfos(result) {
  var infos = playInfosOf(result);
  var topKeys = [];
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    for (var tk in result) {
      if (Object.prototype.hasOwnProperty.call(result, tk)) { topKeys.push(tk); }
    }
  }
  var parts = [];
  if (topKeys.length) { parts.push('top=' + topKeys.join(',')); }
  for (var i = 0; i < infos.length && i < 4; i++) {
    var info = infos[i] || {};
    var keys = [];
    for (var k in info) {
      if (Object.prototype.hasOwnProperty.call(info, k)) { keys.push(k); }
    }
    var servers = extractSlbServers(info);
    var sample = '';
    if (info.servers && info.servers[0]) {
      try { sample = JSON.stringify(info.servers[0]).slice(0, 180); } catch (e1) { sample = String(info.servers[0]).slice(0, 80); }
    } else if (servers[0]) {
      sample = servers[0].media_url.slice(0, 120);
    } else {
      try { sample = JSON.stringify(info).slice(0, 220); } catch (e2) { sample = ''; }
    }
    parts.push('#' + i + '{code=' + trim(info.media_code || info.mediaCode || '') +
      ' keys=' + keys.join(',') +
      ' urls=' + servers.length +
      (sample ? ' sample=' + sample : '') + '}');
  }
  return 'play_infos=' + infos.length + (parts.length ? ' ' + parts.join(' ') : '');
}

function pickSlbPlayInfo(result, selected, catalogId) {
  var infos = playInfosOf(result);
  if (!infos.length) { return null; }
  var codes = mediaCodesOfTrack(selected, catalogId).map(function (c) { return c.toLowerCase(); });
  var i, info, servers, code;
  for (i = 0; i < infos.length; i++) {
    info = infos[i];
    code = trim(info && (info.media_code || info.mediaCode)).toLowerCase();
    if (code && codes.indexOf(code) === -1) { continue; }
    servers = extractSlbServers(info);
    if (servers.length) { return { info: info, servers: servers }; }
  }
  for (i = 0; i < infos.length; i++) {
    info = infos[i];
    servers = extractSlbServers(info);
    if (servers.length) { return { info: info, servers: servers }; }
  }
  return null;
}

function identitiesForAuth(authUrl) {
  var list = [];
  var seen = {};
  function push(id) {
    if (!id || !id.app) { return; }
    var key = id.app + '|' + id.version + '|' + id.userAgent;
    if (seen[key]) { return; }
    seen[key] = true;
    list.push(id);
  }
  push(identityFromAuthUrl(authUrl));
  for (var i = 0; i < RANGER_IDENTITIES.length; i++) { push(RANGER_IDENTITIES[i]); }
  return list;
}

function lookupVodSlb(slb, tracks, selected, done, catalogId) {
  var cdns = vodSlbCdns(slb);
  var jobs = [];
  var c, a, id, authList, ids;
  for (c = 0; c < cdns.length; c++) {
    authList = collectVodAuthUrls(cdns[c].url_list);
    if (!authList.length) { authList = [pickVodAuthUrl(cdns[c].url_list)]; }
    for (a = 0; a < authList.length && a < 3; a++) {
      ids = identitiesForAuth(authList[a]);
      for (id = 0; id < ids.length; id++) {
        jobs.push({ cdn: cdns[c], auth: authList[a], identity: ids[id] });
      }
    }
  }
  var index = 0;
  var rejectedApps = {};
  function next(lastError) {
    if (index >= jobs.length) {
      return done(lastError || new Error('SLB no devolvió servidores de vídeo'));
    }
    var job = jobs[index++];
    var appKey = job.identity.app + '|' + job.identity.version;
    if (rejectedApps[appKey]) { return next(lastError); }
    var batch = [selected].concat(tracks.filter(function (track) { return track !== selected; })).slice(0, 8);
    var entries = [];
    var seenEntry = {};
    for (var t = 0; t < batch.length; t++) {
      var track = batch[t];
      var codes = mediaCodesOfTrack(track, catalogId);
      var lics = licensesOfTrack(track);
      if (!lics.length || !codes.length) { continue; }
      for (var li = 0; li < Math.min(lics.length, 2); li++) {
        for (var mi = 0; mi < Math.min(codes.length, 2); mi++) {
          var key = lics[li] + '|' + codes[mi];
          if (seenEntry[key]) { continue; }
          seenEntry[key] = true;
          /* Incluir app en el cuerpo: algunos SLB lo validan junto al header App. */
          entries.push({
            auth: job.auth,
            license: lics[li],
            media_code: codes[mi],
            app: job.identity.app
          });
        }
      }
    }
    if (!entries.length) { return next(lastError || new Error('sin licencia/media_code para SLB')); }
    entries = entries.slice(0, 8);
    rangerSlb.lookup({
      address: job.cdn.main_addr,
      codec: rangerCodec,
      communicationKey: RANGER_COMMUNICATION_KEY,
      entries: entries,
      app: job.identity.app,
      version: job.identity.version,
      userAgent: job.identity.userAgent
    }, function (error, result) {
      if (error) {
        if (error.httpStatus === 429) { return done(error); }
        return next(error);
      }
      var picked = pickSlbPlayInfo(result, selected, catalogId);
      if (!picked) {
        var summary = summarizePlayInfos(result);
        var infos = playInfosOf(result);
        var appRejected = false;
        for (var pi = 0; pi < infos.length; pi++) {
          var code = trim(infos[pi] && infos[pi].code);
          if (code === 'Auth.InvalidParameter.App' || (infos[pi] && infos[pi].status_code === 401)) {
            appRejected = true;
          }
        }
        if (appRejected) {
          rejectedApps[appKey] = true;
          timing.log('slbV11 App rechazada | ' + appKey + ' | ' + summary);
        } else {
          timing.log('slbV11 detalle | App=' + appKey + ' | ' + summary);
        }
        return next(new Error('SLB no autorizó la pista (' + summary + ')'));
      }
      var fmt = trim(picked.info.media_format || picked.info.format ||
        (picked.servers[0] && picked.servers[0].media_format) || '');
      done(null, {
        url: picked.servers[0].media_url,
        backupUrls: picked.servers.slice(1).map(function (server) { return server.media_url; }),
        format: fmt,
        identity: job.identity
      });
    });
  }
  next(null);
}

/* Construye y valida un stream VOD por path directo /vod/{id}_media.{ext}. */
function resolveDirectVod(slb, track, license, meta, done) {
  var cdns = vodCdns(slb);
  if (!cdns.length) { return done(new Error('el portal no expuso CDN de vod libre')); }
  var ext = trim(track.videoFormat).toLowerCase() === 'ts' ? 'ts' : 'mp4';
  var mediaIds = mediaCodesOfTrack(track, meta && meta.catalogId);
  if (!mediaIds.length) { mediaIds = [trim(track.contentId)]; }
  var licenses = licensesOfTrack(track);
  if (license) { licenses = [license].concat(licenses.filter(function (l) { return l !== license; })); }
  if (!licenses.length) { return done(new Error('sin licencia para CDN directo')); }
  var pathTemplates = [
    function (id, e) { return '/vod/' + id + '_media.' + e; },
    function (id, e) { return '/vod/' + id + '.' + e; },
    function (id, e) { return '/vod/' + id + '_media.ts'; },
    function (id, e) { return '/vod/' + id + '_media.mp4'; }
  ];
  var candidates = [];
  var c, b, a, id, mid, lic, p, base, auth, identity, headers, mediaUrl, pathStr;
  for (c = 0; c < cdns.length; c++) {
    for (b = 0; b < cdns[c].bases.length; b++) {
      base = cdns[c].bases[b];
      for (mid = 0; mid < mediaIds.length && mid < 2; mid++) {
        for (p = 0; p < pathTemplates.length; p++) {
          pathStr = pathTemplates[p](mediaIds[mid], ext);
          mediaUrl = base + pathStr;
          for (a = 0; a < (cdns[c].auths ? Math.min(cdns[c].auths.length, 2) : 1); a++) {
            auth = normalizeContentAuth((cdns[c].auths && cdns[c].auths[a]) || cdns[c].auth);
            for (lic = 0; lic < Math.min(licenses.length, 2); lic++) {
              for (id = 0; id < RANGER_IDENTITIES.length; id++) {
                identity = RANGER_IDENTITIES[id];
                headers = {
                  'Content-Auth': auth,
                  'Content-License': licenses[lic],
                  'User-Agent': identity.userAgent,
                  App: identity.app,
                  'App-Version': identity.version
                };
                /* También probar auth en forma URL completa por si el CDN lo exige. */
                candidates.push({ url: mediaUrl, headers: headers, base: base, identity: identity });
                if (auth !== trim((cdns[c].auths && cdns[c].auths[a]) || cdns[c].auth)) {
                  var headersFull = {
                    'Content-Auth': trim((cdns[c].auths && cdns[c].auths[a]) || cdns[c].auth),
                    'Content-License': licenses[lic],
                    'User-Agent': identity.userAgent,
                    App: identity.app,
                    'App-Version': identity.version
                  };
                  candidates.push({ url: mediaUrl, headers: headersFull, base: base, identity: identity });
                }
              }
            }
          }
        }
      }
    }
  }
  var seen = {};
  var unique = [];
  for (c = 0; c < candidates.length; c++) {
    var key = candidates[c].url + '|' + candidates[c].headers.App + '|' +
      candidates[c].headers['Content-Auth'] + '|' + candidates[c].headers['Content-License'];
    if (seen[key]) { continue; }
    seen[key] = true;
    unique.push(candidates[c]);
    if (unique.length >= 16) { break; }
  }
  var index = 0;
  function next(lastError) {
    if (index >= unique.length) {
      return done(lastError || new Error('CDN rechazó todos los enlaces directos de VOD (HTTP 403/401)'));
    }
    var cand = unique[index++];
    probeCdnUrl(cand.url, cand.headers, function (err, ok) {
      if (err || !ok) {
        return next(err || new Error('CDN no aceptó el enlace'));
      }
      var backupUrls = [];
      for (var i = 0; i < unique.length; i++) {
        if (unique[i].url !== cand.url && backupUrls.indexOf(unique[i].url) === -1) {
          backupUrls.push(unique[i].url);
        }
      }
      done(null, {
        url: cand.url,
        backupUrls: backupUrls.slice(0, 4),
        mime: /\.ts$/i.test(cand.url) ? 'video/mp2t' : 'video/mp4',
        codec: trim(track.encodeFormat).toUpperCase(),
        quality: trim(track.quality),
        duration: meta.duration,
        selectedTrack: meta.selectedTrack,
        availableTracks: meta.availableTracks,
        trackIndex: meta.trackIndex,
        audio: trim(track.audioInfo),
        headers: cand.headers,
        subtitles: meta.subtitles,
        name: meta.name
      });
    });
  }
  next(null);
}

function fieldNumber(value) {
  var match = text(value).match(/(\d+(?:\.\d+)?)/);
  return match ? parseFloat(match[1]) : 0;
}

function trackHeight(track) {
  var direct = fieldNumber(track && (track.videoHeight || track.height || track.pixelHeight));
  if (direct) { return direct; }
  var label = text(track && (track.resolution || track.videoResolution || track.quality)).toLowerCase();
  var byDimensions = label.match(/\d{3,4}\s*[x×]\s*(\d{3,4})/);
  if (byDimensions) { return parseInt(byDimensions[1], 10); }
  var byLines = label.match(/(\d{3,4})\s*[pi]\b/);
  if (byLines) { return parseInt(byLines[1], 10); }
  if (/\b(4k|uhd|2160)\b/.test(label)) { return 2160; }
  if (/\b1440\b/.test(label)) { return 1440; }
  if (/\b1080\b|\bfhd\b/.test(label)) { return 1080; }
  if (/\b720\b|\bhd\b/.test(label)) { return 720; }
  if (/\b480\b|\bsd\b/.test(label)) { return 480; }
  return 0;
}

function trackBitrateKbps(track) {
  var raw = track && (track.videoBitrate || track.videoBitRate || track.bitrate || track.bitRate || track.rate || '');
  var value = fieldNumber(raw);
  var label = text(raw).toLowerCase();
  if (/mbps|m\b/.test(label)) { return value * 1000; }
  return value > 10000 ? value / 1000 : value;
}

function trackFrameRate(track) {
  return fieldNumber(track && (track.frameRate || track.fps || track.videoFps));
}

function trackSummary(track) {
  return {
    codec: trim(track && track.encodeFormat).toUpperCase(),
    format: trim(track && track.videoFormat).toLowerCase(),
    quality: trim(track && track.quality),
    height: trackHeight(track),
    bitrateKbps: trackBitrateKbps(track),
    frameRate: trackFrameRate(track)
  };
}

var durationSeconds = require('./media-duration').seconds;

function mediaScore(track) {
  var rawEnc = trim(track && track.encodeFormat).toLowerCase().replace(/[^a-z0-9]/g, '');
  var fmt = trim(track && track.videoFormat).toLowerCase();
  var isH264 = (rawEnc.indexOf('h264') !== -1 || rawEnc.indexOf('avc') !== -1);
  var isHevc = (rawEnc.indexOf('h265') !== -1 || rawEnc.indexOf('hevc') !== -1);
  var isMp4 = (fmt === 'mp4');
  var summary = trackSummary(track);

  var score = 0;
  if (isH264) {
    score += 0;
  } else if (isHevc) {
    score += 80;
  } else {
    score += 160;
  }
  if (/av1|vp9|10bit|hdr/.test(rawEnc)) { score += 500; }
  if (!isMp4) { score += 2000; }
  if (process.env.KINOX_PREFER_TS === '1' && fmt === 'ts') { score -= 5000; }
  if (summary.height > 1080) { score += 500 + summary.height; }
  if (summary.frameRate > 30) { score += 300 + summary.frameRate; }
  if (summary.bitrateKbps > 9000) { score += 250; }
  else if (summary.bitrateKbps > 6500) { score += 80; }
  return score;
}

function collectTracks(episode) {
  var tracks = [];
  var totals = (episode && episode.totalMovieList) || [];
  for (var t = 0; t < totals.length; t++) {
    var movies = (totals[t] && totals[t].movieList) || [];
    for (var m = 0; m < movies.length; m++) {
      if (movies[m] && trim(movies[m].contentId)) { tracks.push(movies[m]); }
    }
  }
  tracks.sort(function (a, b) { return mediaScore(a) - mediaScore(b); });
  return tracks;
}

function subtitleList(episode) {
  var out = [];
  var subs = (episode && episode.subtitleList) || [];
  for (var s = 0; s < subs.length && out.length < 30; s++) {
    var file = subs[s] && subs[s].file && subs[s].file[0];
    if (!file || !trim(file.url)) { continue; }
    out.push({
      lang: trim(subs[s].language),
      url: trim(file.url),
      format: trim(file.fileType) || 'srt'
    });
  }
  return out;
}

function loadPlay(contentId, seriesId, done, opts) {
  var id = trim(contentId);
  if (!id) { return done(new Error('falta contentId')); }
  ensureSession(function (err) {
    if (err) { return done(err); }
    call('v10/startPlayVOD', {
      contentId: id,
      seriesContentId: trim(seriesId),
      startTime: 0, type: '1', columnId: 0, authType: ''
    }, opts || {}, function (err2, play) {
      if (err2) { return done(err2); }
      var episode = play && play.episodeList && play.episodeList[0];
      if (!episode) { return done(new Error('el portal no devolvió pistas de vídeo')); }
      var tracks = collectTracks(episode);
      if (!tracks.length) { return done(new Error('el portal no devolvió pistas de vídeo')); }
      done(null, { play: play, episode: episode, tracks: tracks });
    });
  });
}

function mediaInfo(contentId, seriesId, done) {
  loadPlay(contentId, seriesId, function (err, info) {
    if (err) { return done(err); }
    var track = info.tracks[0];
    done(null, {
      name: text(info.play && info.play.name),
      audio: trim(track.audioInfo),
      subtitles: subtitleList(info.episode),
      tracks: info.tracks.map(trackSummary),
      selected: trackSummary(track),
      duration: durationSeconds(track.duration || info.episode.duration || (info.play && info.play.duration))
    });
  });
}

var audioCache = {};
function langList(values) {
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var code = trim(values[i]).toLowerCase();
    if (code && out.indexOf(code) === -1) { out.push(code); }
  }
  return out.join(',');
}
function audioInfo(contentId, opts, done) {
  if (typeof opts === 'function') { done = opts; opts = {}; }
  opts = opts || {};
  var id = trim(contentId);
  if (!id) { return done(new Error('falta contentId')); }
  if (audioCache[id] !== undefined) { return done(null, audioCache[id]); }
  var background = { priority: 'background' };
  function fromPlay(onFail) {
    loadPlay(id, '', function (err3, info) {
      if (err3) { return onFail ? onFail() : done(err3); }
      var langs = { audio: trim(info.tracks[0] && info.tracks[0].audioInfo),
        subs: langList(subtitleList(info.episode).map(function (s) { return s.lang; })) };
      audioCache[id] = langs;
      done(null, langs);
    }, background);
  }
  ensureSession(function (err) {
    if (err) { return done(err); }
    if (opts.movie) { return fromPlay(fromItemData); }
    fromItemData();
  });
  function fromItemData() {
    call('v4/getItemData', {
      contentId: id, type: '0', sortType: '0', language: 'en', macAddr: FIXED_MAC
    }, background, function (err2, answer) {
      var asset = !err2 && answer && answer.assetData;
      var fromItem = asset && trim(asset.audioInfo);
      if (fromItem) {
        var langs = { audio: fromItem, subs: langList(String(asset.subsInfo || '').split(',')) };
        audioCache[id] = langs;
        return done(null, langs);
      }
      if (opts.movie) { return done(err2 || new Error('sin datos de idioma')); }
      fromPlay();
    });
  }
}

function resolve(contentId, seriesId, options, done) {
  if (typeof options === 'function') { done = options; options = {}; }
  options = options || {};
  var tr = timing.trace('película/serie', 'contenido=' + trim(contentId));
  var ticket = beginPlayback('vod');
  var resolveDone = done;
  done = function (err, stream) {
    endPlayback(ticket);
    tr.end(err ? (err.superseded ? 'descartada (el usuario pidió otra reproducción)' : 'ERROR: ' + timing.safeError(err)) : 'ok');
    resolveDone(err, stream);
  };
  loadPlay(contentId, seriesId, function (err, info) {
    tr.mark('sesión+startPlayVOD');
    if (err) { return done(err); }
    var play = info.play;
    var episode = info.episode;
    var tracks = info.tracks;
    var index = parseInt(options.trackIndex, 10);
    if (!(index >= 0 && index < tracks.length)) { index = 0; }
    var preferHeight = parseInt(options.preferHeight, 10) || 0;
    if (preferHeight > 0 && !(parseInt(options.trackIndex, 10) > 0)) {
      var best = -1, bestHeight = 0;
      for (var q = 0; q < tracks.length; q++) {
        var h = trackHeight(tracks[q]);
        if (h === preferHeight) { best = q; break; }
        if (h && h < preferHeight && h > bestHeight) { best = q; bestHeight = h; }
      }
      if (best >= 0) { index = best; }
    }
    var track = tracks[index];
    var availableTracks = [];
    for (var a = 0; a < tracks.length; a++) {
      availableTracks.push(trackSummary(tracks[a]));
    }
    var licenseList = licensesOfTrack(track);
    var license = licenseList[0] || '';
    var picked = trackSummary(track);
    tr.mark('pista', 'elegida #' + index + ' de ' + tracks.length + ': ' + (picked.format || '?') + ' ' + (picked.codec || '?') + ' ' +
      (picked.quality || '?') + ' | disponibles: ' + availableTracks.map(function (t) { return (t.format || '?') + '/' + (t.codec || '?') + '/' + (t.quality || '?'); }).join(', ') +
      ' | licencias=' + licenseList.length + ' | mediaIds=' + mediaCodesOfTrack(track, contentId).join(','));
    if (!license) { return done(new Error('el portal no devolvió licencia de reproducción')); }

    var streamMeta = {
      catalogId: trim(contentId),
      duration: durationSeconds(track.duration || episode.duration || (play && play.duration)),
      selectedTrack: trackSummary(track),
      availableTracks: availableTracks,
      trackIndex: index,
      subtitles: subtitleList(episode),
      name: text(play && play.name)
    };

    var slbWasCached = !!(slbCache && Date.now() < slbCache.at + SLB_TTL);
    if (ticketStale(ticket)) { return done(supersededError()); }
    getSlb(function (err3, slb) {
      tr.mark('slbPortal', slbWasCached ? 'caché' : 'consulta nueva');
      if (err3) { return done(err3); }
      resolveXuperDirectVod(slb, track, license, streamMeta, function (directErr, stream) {
        if (directErr) {
          tr.mark('cdnDirectoXuper', 'falló: ' + timing.safeError(directErr));
          return done(directErr);
        }
        tr.mark('cdnDirectoXuper', 'OK | App=' + APP_ID + '/' + APK_VERSION +
          ' | CDN HTTPS principal + ' + stream.backupUrls.length + ' respaldo(s)');
        done(null, stream);
      });
    }, ticket.opts);
  }, ticket.opts);
}

/* VOD directo compatible con el flujo usado por Xuper.
 * startPlayVOD entrega la licencia y getSlbInfo entrega la lista CDN.
 * Se evita /slb/v11/vod cuando el servicio responde Auth.InvalidParameter.App.
 * La identidad se mantiene en la de esta compilación Kinox: APP_ID/APK_VERSION.
 */
function resolveXuperDirectVod(slb, track, license, meta, done) {
  var cdns = vodCdns(slb);
  if (!cdns.length) { return done(new Error('el portal no expuso CDN de vod libre')); }
  var cdn = cdns[0];
  var mediaId = trim(track && track.contentId);
  if (!mediaId) { return done(new Error('la pista no contiene contentId para CDN directo')); }
  var ext = trim(track && track.videoFormat).toLowerCase() === 'ts' ? 'ts' : 'mp4';
  var mediaPath = '/vod/' + encodeURIComponent(mediaId) + '_media.' + ext;
  function cdnHeaders(authValue) {
    return {
      'Content-Auth': trim(authValue),
      'Content-License': license,
      'User-Agent': UA_CDN,
      App: APP_ID,
      'App-Version': APK_VERSION
    };
  }
  var primaryBase = trim((cdn.bases || [])[0]).replace(/\/+$/, '');
  if (!/^https:\/\//i.test(primaryBase)) { return done(new Error('el CDN VOD no entregó una dirección HTTPS')); }
  var auth = trim(cdn.auth);
  if (!auth) { return done(new Error('el CDN VOD no entregó Content-Auth')); }
  var headers = cdnHeaders(auth);
  var backups = [];
  for (var ci = 0; ci < cdns.length; ci++) {
    var candidateCdn = cdns[ci];
    var candidateAuth = trim(candidateCdn.auth);
    var candidateBases = candidateCdn.bases || [];
    if (!candidateAuth) { continue; }
    for (var bi = 0; bi < candidateBases.length; bi++) {
      var candidate = trim(candidateBases[bi]).replace(/\/+$/, '');
      if (!/^https:\/\//i.test(candidate)) { continue; }
      if (candidate === primaryBase) { continue; }
      var duplicate = false;
      for (var bj = 0; bj < backups.length; bj++) {
        if (backups[bj].url === candidate + mediaPath) { duplicate = true; break; }
      }
      if (!duplicate) { backups.push({ url: candidate + mediaPath, headers: cdnHeaders(candidateAuth) }); }
    }
  }
  done(null, {
    url: primaryBase + mediaPath,
    backupUrls: backups,
    mime: ext === 'ts' ? 'video/mp2t' : 'video/mp4',
    codec: trim(track && track.encodeFormat).toUpperCase(),
    quality: trim(track && track.quality),
    duration: meta.duration,
    selectedTrack: meta.selectedTrack,
    availableTracks: meta.availableTracks,
    trackIndex: meta.trackIndex,
    audio: trim(track && track.audioInfo),
    headers: headers,
    subtitles: meta.subtitles,
    name: meta.name
  });
}

/* ------------------------------------------------------------------- live */
var LIVE_K = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
  0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
  0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
  0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd46f3085, 0x04881d05,
  0xd9d4d039, 0xe6bd99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
  0x655b59c3, 0x8f0ccc92, 0xffecc47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2da7d2bb, 0xeb86d391
];
var LIVE_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
];
var LIVE_ROUND1 = [10, 11, 12, 13, 14, 15, 6, 7, 8, 9, 0, 1, 2, 3, 4, 5];
var LIVE_G = [];
for (var iG = 0; iG < 64; iG++) {
  LIVE_G.push(iG < 16 ? LIVE_ROUND1[iG] : iG < 32 ? (5 * iG + 1) % 16 : iG < 48 ? (3 * iG + 5) % 16 : (7 * iG) % 16);
}
var LIVE_SALT = bufFrom([
  0x73, 0x61, 0x6c, 0x74, 0x33, 0x33, 0x33, 0x33, 0x3d, 0x34,
  0x98, 0x0d, 0x0a, 0x15, 0x32, 0xc9, 0xc3, 0x82, 0x17, 0x08, 0xc0
]);

function rotl(x, n) { return ((x << n) | (x >>> (32 - n))) >>> 0; }

function liveCompress(st, block, off) {
  var m = new Array(16);
  for (var j = 0; j < 16; j++) {
    var p = off + j * 4;
    m[j] = (block[p] | (block[p + 1] << 8) | (block[p + 2] << 16) | (block[p + 3] << 24)) >>> 0;
  }
  var a = st[0], b = st[1], c = st[2], d = st[3];
  for (var i = 0; i < 64; i++) {
    var f;
    if (i < 16) f = (b & c) | (~b & d);
    else if (i < 32) f = (d & b) | (~d & c);
    else if (i < 48) f = b ^ c ^ d;
    else f = c ^ (b | ~d);
    var sum = (f + a + LIVE_K[i] + m[LIVE_G[i]]) >>> 0;
    a = d; d = c; c = b;
    b = (b + rotl(sum, LIVE_S[i])) >>> 0;
  }
  st[0] = (st[0] + a) >>> 0;
  st[1] = (st[1] + b) >>> 0;
  st[2] = (st[2] + c) >>> 0;
  st[3] = (st[3] + d) >>> 0;
}

function liveDigestHex(bytes) {
  var st = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  var len = bytes.length;
  var padLen = ((56 - ((len + 1) % 64)) + 64) % 64;
  var total = bufAlloc(len + 1 + padLen + 8);
  bytes.copy(total, 0);
  total[len] = 0x80;
  var low = (len % 0x20000000) * 8;
  var high = Math.floor(len / 0x20000000);
  for (var i = 0; i < 4; i++) {
    total[len + 1 + padLen + i] = (low >>> (8 * i)) & 0xff;
    total[len + 5 + padLen + i] = (high >>> (8 * i)) & 0xff;
  }
  for (var off = 0; off < total.length; off += 64) {
    liveCompress(st, total, off);
  }
  var out = '';
  for (var w = 0; w < 4; w++) {
    for (var j = 0; j < 4; j++) {
      var byteVal = (st[w] >>> (8 * j)) & 0xff;
      var hex = byteVal.toString(16);
      if (hex.length < 2) hex = '0' + hex;
      out += hex;
    }
  }
  return out;
}

function signO3(token, startMomentMs) {
  var head = bufFrom('token=' + token + '&sign2_method=sign_o3&instance=0&start_moment=' + startMomentMs, 'utf8');
  var msg = Buffer.concat([head, LIVE_SALT]);
  return liveDigestHex(msg);
}

function bareHost(mainAddr) {
  var s = typeof mainAddr === 'string' ? mainAddr : '';
  if (s.indexOf('https://') === 0) s = s.slice(8);
  if (s.indexOf('http://') === 0) s = s.slice(7);
  var slash = s.indexOf('/');
  return slash >= 0 ? s.slice(0, slash) : s;
}

function getLiveChannels(columnId, pageNum, pageSize, opts, done) {
  if (typeof opts === 'function') { done = opts; opts = null; }
  if (typeof columnId === 'function') {
    done = columnId;
    columnId = null;
    pageNum = 1;
    pageSize = 20;
  } else if (typeof pageNum === 'function') {
    done = pageNum;
    pageNum = 1;
    pageSize = 20;
  } else if (typeof pageSize === 'function') {
    done = pageSize;
    pageSize = 20;
  }
  pageNum = Math.max(1, parseInt(pageNum, 10) || 1);
  pageSize = Math.max(1, Math.min(50, parseInt(pageSize, 10) || 20));
  ensureSession(function (err) {
    if (err) { return done(err); }
    fetchLivePage(columnId || LIVE_DEFAULT_COLUMN, pageNum, pageSize, function (err2, page) {
      if (err2) { return done(err2); }
      done(null, page.channels, page.hasMore);
    }, opts && opts.priority === 'background' ? { priority: 'background' } : undefined);
  });
}

var liveChannelCache = {};
var liveChannelOrigin = {};
var liveGeneration = 0;
var livePageInflight = {};
var LIVE_DEFAULT_COLUMN = 76182;
var LIVE_SEARCH_PAGE_SIZE = 50;
var LIVE_SEARCH_MAX_PAGES = 5;
var LIVE_REJECT_COOLDOWN_MS = 60000;
var liveRejectedAt = {};

function fetchLivePage(columnId, pageNum, pageSize, done, opts) {
  columnId = columnId || LIVE_DEFAULT_COLUMN;
  var key = columnId + '|' + pageNum + '|' + pageSize + (opts && opts.priority === 'background' ? '|bg' : '');
  if (livePageInflight[key]) { livePageInflight[key].push(done); return; }
  livePageInflight[key] = [done];
  var generation = liveGeneration;
  function finish(err, page) {
    var waiting = livePageInflight[key] || [];
    delete livePageInflight[key];
    for (var w = 0; w < waiting.length; w++) { waiting[w](err, page); }
  }
  call('v6/getLiveData', {
    userToken: session.userToken,
    userId: session.userId,
    portalCode: session.portalCode || PORTAL_CODE,
    columnId: columnId,
    dataVersion: '',
    pageSize: pageSize,
    pageNum: pageNum,
    expireTimeStr: ''
  }, opts || {}, function (err2, res) {
    if (err2) { return finish(err2); }
    var list = (res && res.channelList) || [];
    var out = [];
    var seen = {};
    var current = generation === liveGeneration;
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c || !c.channelCode || seen[c.channelCode]) continue;
      seen[c.channelCode] = true;
      var poster = text(c.posterUrl);
      if (!poster && c.posterList && c.posterList.length) {
        poster = text(c.posterList[0].fileUrl);
      }
      var chItem = {
        channelCode: c.channelCode,
        index: c.channelNumber || out.length + 1,
        name: text(c.name || c.alias || ('Canal ' + (out.length + 1))),
        logo: poster,
        uhd: c.quality === '3',
        fav: c.isFav || false,
        now: 'En vivo',
        next: '',
        time: '',
        liveAddressList: c.liveAddressList || []
      };
      out.push(chItem);
      liveChannelOrigin[c.channelCode] = { columnId: columnId, pageNum: pageNum, pageSize: pageSize };
      if (current) { liveChannelCache[c.channelCode] = { at: Date.now(), channel: chItem }; }
    }
    finish(null, { channels: out, hasMore: list.length >= pageSize, stale: !current });
  });
}

function authorizedAddress(channel) {
  var list = (channel && channel.liveAddressList) || [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].playCode && list[i].license) { return list[i]; }
  }
  return null;
}

function catalogLicense(channelCode) {
  var cached = liveChannelCache[channelCode];
  if (!cached || cached.rejected || Date.now() - cached.at >= LIVE_RESOLVE_CACHE_MS) { return null; }
  var address = authorizedAddress(cached.channel);
  return address ? { address: address, ageMs: Date.now() - cached.at } : null;
}

function renewLiveLicense(channelCode, done, restarted) {
  var origin = liveChannelOrigin[channelCode];
  var columnId, pageSize, pages, note, stopOnShort;
  if (origin) {
    columnId = origin.columnId; pageSize = origin.pageSize;
    pages = [origin.pageNum];
    if (origin.pageNum > 1) { pages.push(origin.pageNum - 1); }
    pages.push(origin.pageNum + 1);
    note = 'categoría ' + columnId + ' página ' + origin.pageNum;
    stopOnShort = false;
  } else {
    columnId = LIVE_DEFAULT_COLUMN; pageSize = LIVE_SEARCH_PAGE_SIZE;
    pages = [];
    for (var p = 1; p <= LIVE_SEARCH_MAX_PAGES; p++) { pages.push(p); }
    note = 'búsqueda en la categoría general (origen desconocido)';
    stopOnShort = true;
  }
  var index = 0;
  function next() {
    if (index >= pages.length) { return done(null, null, note + ': canal no encontrado'); }
    var pageNum = pages[index++];
    fetchLivePage(columnId, pageNum, pageSize, function (err, page) {
      if (err) { return done(err, null, note); }
      if (page.stale) {
        if (!restarted) { return renewLiveLicense(channelCode, done, true); }
        return done(null, null, note + ': la sesión cambió');
      }
      var found = null;
      for (var f = 0; f < page.channels.length; f++) {
        if (page.channels[f].channelCode === channelCode) { found = page.channels[f]; break; }
      }
      var address = authorizedAddress(found);
      if (address) {
        return done(null, address, note + (pageNum !== pages[0] ? ' (encontrado en la página ' + pageNum + ')' : ''));
      }
      if (stopOnShort && !page.hasMore) { return done(null, null, note + ': canal no encontrado'); }
      next();
    }, { priority: 'play' });
  }
  next();
}

function liveUnavailableError(cause) {
  var err = new Error('Canal no disponible: el servidor ya no ofrece este canal. Recarga la lista de canales o prueba otro.');
  err.finalLiveError = true;
  if (cause && cause.portalCode) { err.portalCode = cause.portalCode; }
  return err;
}

function invalidateLive(channelCode, status) {
  if (!channelCode) { return false; }
  var last = liveRejectedAt[channelCode] || 0;
  if (last && Date.now() - last < LIVE_REJECT_COOLDOWN_MS) {
    timing.log('vivo canal=' + channelCode + ' | CDN rechazó otra vez (HTTP ' + status + '); no se renueva de nuevo hasta pasado 1 min');
    return false;
  }
  liveRejectedAt[channelCode] = Date.now();
  delete liveResolveCache[channelCode];
  if (liveChannelCache[channelCode]) { liveChannelCache[channelCode].rejected = true; }
  timing.log('vivo canal=' + channelCode + ' | CDN rechazó la licencia (HTTP ' + status + '); se renovará en el próximo intento');
  return true;
}

var liveCategoriesCache = null;
function getLiveCategories(done) {
  if (liveCategoriesCache && liveCategoriesCache.length) {
    return done(null, liveCategoriesCache);
  }
  ensureSession(function (err) {
    if (err) { return done(err); }
    call('getNextColumns', { columnCode: 'masnew_live', pageNum: 1, pageSize: 50, version: '' }, function (err2, res) {
      if (err2) { return done(err2); }
      var list = (res && res.recommendList) || [];
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!c || !c.columnId) continue;
        out.push({
          id: c.columnId,
          name: text(c.name || c.title || c.alias || 'Categoría ' + (i + 1)),
          code: c.code || ''
        });
      }
      liveCategoriesCache = out;
      done(null, out);
    });
  });
}

function parseM3u(content) {
  var lines = (content || '').split(/\r?\n/);
  var channels = [];
  var cur = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (line.indexOf('#EXTINF:') === 0) {
      var commaIdx = line.indexOf(',');
      var meta = line.slice(8, commaIdx > 0 ? commaIdx : undefined);
      var title = commaIdx > 0 ? line.slice(commaIdx + 1).trim() : 'Canal';
      var logoMatch = /tvg-logo="([^"]+)"/i.exec(meta);
      var groupMatch = /group-title="([^"]+)"/i.exec(meta);
      cur = {
        name: title,
        logo: logoMatch ? logoMatch[1] : '',
        group: groupMatch ? groupMatch[1] : 'Addon',
        isAddon: true,
        now: 'En vivo',
        fav: false
      };
    } else if (line && line.indexOf('#') !== 0 && cur) {
      cur.url = line;
      cur.streamUrl = line;
      cur.channelCode = 'm3u_' + (channels.length + 1);
      cur.index = channels.length + 1;
      channels.push(cur);
      cur = null;
    }
  }
  return channels;
}

function fetchM3u(urlStr, done) {
  if (!urlStr) { return done(new Error('URL de addon requerida')); }
  var isHttps = urlStr.indexOf('https://') === 0;
  var mod = isHttps ? https : http;
  var opts = url.parse(urlStr);
  opts.rejectUnauthorized = true;
  opts.method = 'GET';
  opts.headers = {
    'User-Agent': 'Mozilla/5.0 (SmartHub; SMART-TV; U; Linux/SmartTV) AppleWebKit/538.1+ (KHTML, like Gecko) Safari/538.1+'
  };
  dnsx.prepare(opts, function (prepErr, prepped) {
    if (prepErr) { return done(prepErr); }
    var req = mod.get(prepped, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchM3u(url.resolve(urlStr, res.headers.location), done);
      }
      if (res.statusCode !== 200) {
        return done(new Error('HTTP ' + res.statusCode + ' al descargar addon'));
      }
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var raw = Buffer.concat(chunks).toString('utf8');
        var chs = parseM3u(raw);
        done(null, chs);
      });
    });
    req.on('error', function (err) { done(err); });
    req.setTimeout(20000, function () { req.abort(); done(new Error('Tiempo de espera agotado al descargar addon')); });
  });
}

var liveResolveCache = {};
var LIVE_RESOLVE_CACHE_MS = 120000;

function firstCall(attempts, done) {
  var i = 0;
  function next(lastErr) {
    if (i >= attempts.length) {
      return done(lastErr || new Error('el portal no respondió'));
    }
    var attempt = attempts[i++];
    call(attempt.path, attempt.bean, attempt.opts || {}, function (err, data) {
      if (err) { if (err.httpStatus === 429 || err.superseded) return done(err); return next(err); }
      done(null, data);
    });
  }
  next(null);
}

function liveCdnsOf(slb) {
  var cdns = (slb && slb.cdn_list) || [];
  var list = [];
  var seen = {};
  function addEntry(host, auth) {
    var bh = bareHost(host);
    if (bh && !seen[bh]) {
      seen[bh] = true;
      list.push({ cflHost: bh, authBase: auth });
    }
  }
  for (var c = 0; c < cdns.length; c++) {
    var cdn = cdns[c];
    if (!cdn || cdn.tag !== 'live' || String(cdn.cdn_type) === '1') continue;
    var urls = cdn.url_list || [];
    for (var u = 0; u < urls.length; u++) {
      var entry = urls[u];
      var urlStr = (entry && entry.url) || '';
      if (entry.sign_type === 'cfl' || urlStr.indexOf('sign_type=cfl') !== -1) {
        addEntry(cdn.main_addr, urlStr);
        if (cdn.spared_addr) addEntry(cdn.spared_addr, urlStr);
      }
    }
  }
  for (var c2 = 0; c2 < cdns.length; c2++) {
    var cdn2 = cdns[c2];
    if (!cdn2 || cdn2.tag !== 'live' || String(cdn2.cdn_type) === '1') continue;
    var urls2 = cdn2.url_list || [];
    for (var u2 = 0; u2 < urls2.length; u2++) {
      var entry2 = urls2[u2];
      var urlStr2 = (entry2 && entry2.url) || '';
      if (urlStr2 && urlStr2.indexOf('token=') !== -1) {
        addEntry(cdn2.main_addr, urlStr2);
        if (cdn2.spared_addr) addEntry(cdn2.spared_addr, urlStr2);
      }
    }
  }
  return list;
}

var LIVE_SLB_HEDGE_MS = 2500;
function lookupLiveSlb(cdns, playCode, license, done, tr) {
  var index = 0;
  function next(lastError) {
    if (index >= cdns.length) return done(lastError || new Error('SLB no devolvió señal para el canal'));
    var cdn = cdns[index++];
    var auth = (cdn.url_list || []).filter(function (entry) { return entry && trim(entry.url); });
    auth.sort(function (a, b) { return (a.tag === 'free' ? 0 : 1) - (b.tag === 'free' ? 0 : 1); });
    if (!auth.length) return next(lastError);
    rangerSlb.lookup({ address: cdn.main_addr, route: '/slb/v9/live', codec: rangerCodec,
      communicationKey: RANGER_COMMUNICATION_KEY, auth: auth[0].url,
      app: APP_ID, version: APK_VERSION, userAgent: UA_CDN, hedgeMs: LIVE_SLB_HEDGE_MS,
      onHedge: function () { if (tr) tr.mark('slbLento', 'sin respuesta en ' + LIVE_SLB_HEDGE_MS + 'ms: segunda petición'); } }, function (error, result) {
      if (error) { if (error.httpStatus === 429) return done(error); return next(error); }
      var servers = ((result && result.servers) || []).filter(function (server) { return server && /^https?:\/\//i.test(trim(server.media_url)); });
      if (!servers.length) return next(new Error('SLB no autorizó el canal seleccionado'));
      var base = url.parse(servers[0].media_url);
      var token = /(?:[?&])token=([^&]+)/.exec(base.search || '');
      if (!token) return next(new Error('SLB no devolvió autorización de vivo'));
      var moment = Date.now();
      var contentAuth = (base.pathname || '/live/') + (base.search || '') +
        '&sign2_method=sign_o3&instance=0&start_moment=' + moment + '&sign2=' + signO3(token[1], moment);
      base.pathname = (base.pathname || '/live/').replace(/\/?$/, '/') + encodeURIComponent(playCode) + '.m3u8';
      base.search = null; base.query = null; base.hash = null;
      done(null, { url: url.format(base), backupUrls: [],
        mime: 'application/x-mpegurl', headers: { 'User-Agent': UA_CDN, App: APP_ID, 'App-Version': APK_VERSION,
          'Content-Auth': contentAuth, 'Content-License': license, 'X-Buffer': '0' } });
    });
  }
  next(null);
}

function resolveLive(channelCode, done) {
  var tr = timing.trace('vivo', 'canal=' + channelCode);
  var ticket = beginPlayback('live');
  var liveDone = done;
  done = function (err, stream) {
    endPlayback(ticket);
    tr.end(err ? (err.superseded ? 'descartada (el usuario cambió de canal)' : 'ERROR: ' + timing.safeError(err)) : 'ok');
    liveDone(err, stream);
  };
  var cached = liveResolveCache[channelCode];
  if (session.ready && cached && (Date.now() - cached.at) < LIVE_RESOLVE_CACHE_MS) {
    tr.mark('caché', 'autorización de hace ' + Math.round((Date.now() - cached.at) / 1000) + 's');
    return setTimeout(function () { done(null, cached.stream); }, 0);
  }
  ensureSession(function (err) {
    tr.mark('sesión');
    if (err) { return done(err); }

    function getStreamAddr(cb) {
      var fresh = catalogLicense(channelCode);
      if (fresh) {
        tr.mark('licencia', 'del catálogo, edad ' + Math.round(fresh.ageMs / 1000) + 's');
        return cb(null, fresh.address);
      }
      var before = liveChannelCache[channelCode];
      var why = before ? 'caducada (' + Math.round((Date.now() - before.at) / 1000) + 's)' : 'sin licencia guardada';
      renewLiveLicense(channelCode, function (errR, address, note) {
        if (errR) {
          tr.mark('licencia', 'renovación FALLÓ (' + note + ', antes ' + why + ')');
          return cb(errR);
        }
        if (address) {
          tr.mark('licencia', 'renovada: ' + note + ', antes ' + why);
          return cb(null, address);
        }
        call('v4/startPlayLive', { channelCode: channelCode, type: '1' }, ticket.opts, function (err2, play) {
          tr.mark('licencia', note + '; startPlayLive como último recurso' + (err2 ? ' FALLÓ' : ''));
          if (err2) {
            if (err2.httpStatus === 429) { return cb(err2); }
            return cb(err2.portalCode === 'portal100004' ? liveUnavailableError(err2) : err2);
          }
          var addr = authorizedAddress(play);
          if (!addr) { return cb(liveUnavailableError()); }
          cb(null, addr);
        });
      });
    }

    getStreamAddr(function (err2, addr) {
      if (err2) { return done(err2); }
      var playCode = addr.playCode || channelCode;
      var license = addr.license;

      var bean = slbBean();
      bean.liveCodeList = ['masnew_live'];
      var slbPaths = ['v15/getSlbInfo', 'v14/getSlbInfo'];
      var slbIndex = 0;

      function trySlb(lastSlbErr) {
        if (slbIndex >= slbPaths.length) {
          return done(new Error('el portal no expuso CDN de vivo'));
        }
        var slbPath = slbPaths[slbIndex++];
        call(slbPath, bean, ticket.opts, function (err3, slb) {
          tr.mark('slbPortal', slbPath + (err3 ? ' FALLÓ' : ''));
          if (err3) { if (err3.httpStatus === 429 || err3.superseded) return done(err3); return trySlb(err3); }
          var resolvers = ((slb && slb.cdn_list) || []).filter(function (cdn) {
            return cdn && cdn.tag === 'live' && String(cdn.cdn_type) === '1' && trim(cdn.main_addr);
          });
          if (resolvers.length) return lookupLiveSlb(resolvers, playCode, license, function (error, stream) {
            tr.mark('slbV9', resolvers.length + ' resolutor(es)' + (error ? ' FALLÓ' : ''));
            if (error) {
              var legacy = liveCdnsOf(slb);
              var fatalLive = error.httpStatus === 429 || error.superseded;
              if (!fatalLive && legacy.length) {
                tr.mark('slbV9Fallback', (error.httpStatus ? 'HTTP ' + error.httpStatus : 'error') + ' en SLB, probando CDN vivo');
                return useCdns(legacy);
              }
              return done(error);
            }
            stream.name = text(addr.name || (liveChannelCache[channelCode] && liveChannelCache[channelCode].channel.name) || channelCode);
            done(null, stream);
          }, tr);
          var liveCdns = liveCdnsOf(slb);
          if (!liveCdns.length) { return trySlb(new Error('CDN de vivo vacía')); }
          useCdns(liveCdns);
        });
      }

      function useCdns(liveCdns) {
        tr.mark('caminoAntiguo', 'URL de CDN construida a mano');
        var chosen = liveCdns[0];
        var liveUrl = 'http://' + chosen.cflHost + '/live/' + playCode + '.m3u8';
        var tokenMatch = chosen.authBase.match(/token=([0-9a-fA-F]{32})/);
        var token = tokenMatch ? tokenMatch[1] : '';
        var moment = Math.floor(Date.now());
        var sign2 = signO3(token, moment);
        var authHeader = chosen.authBase + '&sign2_method=sign_o3&instance=0&start_moment=' + moment + '&sign2=' + sign2;
        var backupUrls = [];
        for (var b = 1; b < liveCdns.length; b++) {
          backupUrls.push('http://' + liveCdns[b].cflHost + '/live/' + playCode + '.m3u8');
        }
        var stream = {
          url: liveUrl,
          backupUrls: backupUrls,
          mime: 'application/x-mpegurl',
          headers: {
            'Content-Auth': authHeader,
            'Content-License': license,
            'User-Agent': UA_CDN,
            'App': APP_ID,
            'App-Version': APK_VERSION,
            'X-Buffer': '0'
          },
          name: text((addr && addr.name) || (liveChannelCache[channelCode] && liveChannelCache[channelCode].channel && liveChannelCache[channelCode].channel.name) || channelCode)
        };
        liveResolveCache[channelCode] = { at: Date.now(), stream: stream };
        done(null, stream);
      }

      trySlb(null);
    });
  });
}

module.exports = {
  loginAccount: loginAccount,
  logoutAccount: logoutAccount,
  accountStatus: accountStatus,
  accountSnapshot: accountSnapshot,
  restoreAccount: restoreAccount,
  setAccountListener: setAccountListener,
  setAccountRemembered: setAccountRemembered,
  rangerCodec: rangerCodec,
  home: home,
  search: search,
  detail: detail,
  mediaInfo: mediaInfo,
  audioInfo: audioInfo,
  resolve: resolve,
  getLiveChannels: getLiveChannels,
  getLiveCategories: getLiveCategories,
  resolveLive: resolveLive,
  invalidateLive: invalidateLive,
  fetchM3u: fetchM3u,
  parseM3u: parseM3u,
  call: call,
  post: post,
  ensureSession: ensureSession,
  session: session,
  constants: {
    APP_ID: APP_ID,
    APK_VERSION: APK_VERSION,
    UA_CDN: UA_CDN,
    FIXED_MAC: FIXED_MAC,
    ROOT_CODES: ROOT_CODES,
    HOSTS: HOSTS
  }
};
