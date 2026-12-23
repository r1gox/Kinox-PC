'use strict';

/* YouMusic sin anuncios.  Se ejecuta en la página de YouTube Music ANTES que
 * sus propios scripts (en el "mundo" de la página, no aislado):
 *
 * 1. YouTube manda, junto a cada canción, la lista de anuncios que debe
 *    mostrar (campos adPlacements, playerAds, adSlots…).  Se borran al
 *    llegar —por JSON.parse, fetch().json() y la variable inicial— y el
 *    reproductor ya no sabe que había anuncios.  (El mismo truco que usan
 *    uBlock Origin y TizenTube.)
 * 2. Respaldo: si aun así empieza un anuncio, se silencia y se salta al final
 *    (o se pulsa "Omitir"), y el sonido vuelve cuando termina.
 *
 * Las direcciones de publicidad (doubleclick, pagead…) se bloquean además en
 * la sesión, desde desktop/main.cjs. */

const { contextBridge, webFrame, ipcRenderer } = require('electron');
// The page can only request a selection. Paths and process options stay in the main process.
contextBridge.exposeInMainWorld('kinoxDownloadY', {
  open: song => {
    if (song && typeof song.id === 'string' && /^[\w-]{11}$/.test(song.id)) {
      ipcRenderer.send('desktop:music-download', { id: song.id,
        title: typeof song.title === 'string' ? song.title.slice(0, 160) : '',
        artist: typeof song.artist === 'string' ? song.artist.slice(0, 160) : '' });
    }
  }
});

/* Botón ⧉ "ventanita flotante" junto a los controles de YouTube Music.
   Corre en el mundo aislado del preload: solo avisa a Kinox (ipc). */
function kinoxMiniButton(onClick) {
  var NS = 'http://www.w3.org/2000/svg';
  function shape(tag, attrs) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) { e.setAttribute(k, attrs[k]); }
    return e;
  }
  function ensure() {
    var host = document.querySelector('ytmusic-player-bar .right-controls-buttons');
    if (!host || host.querySelector('#kinox-mini-btn')) { return; }
    var b = document.createElement('button');
    b.id = 'kinox-mini-btn';
    b.type = 'button';
    b.title = 'Ventanita flotante (Ctrl+P)';
    b.setAttribute('aria-label', b.title);
    var svg = shape('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linejoin': 'round' });
    svg.appendChild(shape('rect', { x: '3', y: '5', width: '18', height: '14', rx: '2.5' }));
    svg.appendChild(shape('rect', { x: '12', y: '11.5', width: '7', height: '5.5', rx: '1.2', fill: 'currentColor' }));
    b.appendChild(svg);
    b.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); onClick(); });
    /* Al final: tras volumen, repetir y aleatorio, junto al botón de plegar. */
    host.appendChild(b);
  }
  setInterval(ensure, 1000);
  document.addEventListener('DOMContentLoaded', ensure);
}
kinoxMiniButton(() => ipcRenderer.send('desktop:music-mini'));

/* Búsqueda predictiva del buscador de Kinox.
 *
 * La lista se dibuja aquí, dentro de la vista de YouTube Music, porque esta
 * vista va siempre por encima de la página de Kinox y taparía una lista hecha
 * allí. Kinox manda lo escrito y la posición del buscador; aquí se piden las
 * sugerencias a YouTube Music (la misma consulta que usa su propio buscador),
 * se pinta la lista y se devuelve a Kinox para el teclado (flechas y Enter).
 * Un clic en una sugerencia avisa a Kinox, que lanza la búsqueda. */
function kinoxSuggest() {
  var NS = 'http://www.w3.org/2000/svg';
  var box = null, items = [], seq = 0;
  function hide() { items = []; if (box) { box.style.display = 'none'; } }
  function ensureBox() {
    if (box && box.isConnected) { return box; }
    box = document.createElement('div');
    box.id = 'kinox-suggest';
    (document.body || document.documentElement).appendChild(box);
    return box;
  }
  function render(geom) {
    var b = ensureBox();
    while (b.firstChild) { b.removeChild(b.firstChild); }
    if (!items.length) { b.style.display = 'none'; return; }
    items.forEach(function (text) {
      var row = document.createElement('div');
      row.className = 'xs-item';
      row.setAttribute('data-q', text);
      var svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2.2'); svg.setAttribute('stroke-linecap', 'round');
      var c = document.createElementNS(NS, 'circle'); c.setAttribute('cx', '11'); c.setAttribute('cy', '11'); c.setAttribute('r', '7');
      var p = document.createElementNS(NS, 'path'); p.setAttribute('d', 'm20 20-3.6-3.6');
      svg.appendChild(c); svg.appendChild(p);
      var span = document.createElement('span');
      span.textContent = text;
      row.appendChild(svg); row.appendChild(span);
      b.appendChild(row);
    });
    var width = Math.max(240, Math.min(window.innerWidth - 16, geom.width || 420));
    var left = Math.max(8, Math.min(window.innerWidth - width - 8, geom.left || 0));
    b.style.left = left + 'px';
    b.style.width = width + 'px';
    b.style.display = 'block';
  }
  ipcRenderer.on('kinox-suggest', function (_event, data) {
    var q = String((data && data.q) || '').trim();
    var mine = ++seq;
    if (!q) { hide(); return; }
    var geom = { left: Number(data.left) || 0, width: Number(data.width) || 0 };
    var lang = (document.documentElement.lang || navigator.language || 'es').slice(0, 10);
    fetch('/youtubei/v1/music/get_search_suggestions?prettyPrint=false', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: q, context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20250101.01.00', hl: lang } } })
    }).then(function (res) { return res.ok ? res.json() : null; }).then(function (json) {
      if (mine !== seq) { return; }                       // ya se escribió otra cosa
      var out = [];
      ((json && json.contents) || []).forEach(function (section) {
        (((section.searchSuggestionsSectionRenderer || {}).contents) || []).forEach(function (entry) {
          var s = entry.searchSuggestionRenderer;
          if (!s || !s.suggestion || !s.suggestion.runs) { return; }
          var text = s.suggestion.runs.map(function (r) { return r.text; }).join('').trim();
          if (text && out.indexOf(text) === -1 && out.length < 8) { out.push(text); }
        });
      });
      items = out;
      render(geom);
      ipcRenderer.send('desktop:music-suggest-list', { q: q, items: out });
    }).catch(function () { if (mine === seq) { hide(); } });
  });
  ipcRenderer.on('kinox-suggest-select', function (_event, index) {
    if (!box) { return; }
    var rows = box.querySelectorAll('.xs-item');
    for (var i = 0; i < rows.length; i++) { rows[i].classList.toggle('is-selected', i === index); }
  });
  document.addEventListener('mousedown', function (event) {
    var row = event.target && event.target.closest ? event.target.closest('#kinox-suggest .xs-item') : null;
    if (row) {
      event.preventDefault(); event.stopPropagation();
      var q = row.getAttribute('data-q');
      seq++; hide();
      ipcRenderer.send('desktop:music-suggest-pick', q);
    } else if (box && box.style.display !== 'none') { seq++; hide(); }
  }, true);
}
kinoxSuggest();

/* MisEstrellas: panel con las canciones guardadas desde el menú de los tres
   puntitos (la opción la añade menuScroll(), más abajo). Lo abre el botón ★ de
   la barra de Kinox. Un clic en una canción la reproduce; ✕ la quita. */
function kinoxStars() {
  /* Dos listas independientes (las mismas claves que en menuScroll). */
  var LISTS = [{ key: 'kinox_mis_estrellas_v1', name: 'MisEstrellas' }, { key: 'kinox_mis_estrellas2_v1', name: 'misestrellas2' }];
  var KEY = LISTS[0].key, NAME = LISTS[0].name, nameEl = null;
  var panel = null, listEl = null, countEl = null;
  function read() {
    try { var v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function node(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text) { e.textContent = text; }
    return e;
  }
  function ensure() {
    if (panel && panel.isConnected) { return panel; }
    panel = node('div'); panel.id = 'kinox-stars';
    var head = node('div', 'xst-head');
    var title = node('span');
    title.appendChild(node('b', '', '★ '));
    /* Cada lista tiene su propio panel: solo se muestra el nombre de la lista
       abierta (sin pestañas para saltar a la otra). */
    nameEl = node('i', 'xst-name', NAME);
    title.appendChild(nameEl);
    countEl = node('small');
    title.appendChild(countEl);
    var x = node('button', 'xst-x', '✕'); x.type = 'button'; x.title = 'Cerrar';
    x.addEventListener('click', close);
    head.appendChild(title); head.appendChild(x);
    listEl = node('div', 'xst-list');
    panel.appendChild(head); panel.appendChild(listEl);
    (document.body || document.documentElement).appendChild(panel);
    return panel;
  }
  function render() {
    ensure();
    var list = read().filter(function (s) { return s && /^[\w-]{11}$/.test(String(s.id || '')); });
    countEl.textContent = list.length ? '(' + list.length + ')' : '';
    nameEl.textContent = NAME;
    while (listEl.firstChild) { listEl.removeChild(listEl.firstChild); }
    if (!list.length) {
      listEl.appendChild(node('div', 'xst-empty', 'Aún no hay canciones. Abre los tres puntitos de una canción y elige «' + NAME + '».'));
      return;
    }
    list.forEach(function (s) {
      var row = node('div', 'xst-row');
      var img = node('img'); img.loading = 'lazy'; img.alt = '';
      if (/^https:\/\//.test(String(s.thumb || ''))) { img.src = s.thumb; }
      var text = node('div', 'xst-text');
      text.appendChild(node('div', 'xst-title', String(s.title || 'Canción').slice(0, 160)));
      if (s.artist) { text.appendChild(node('div', 'xst-artist', String(s.artist).slice(0, 160))); }
      var x = node('button', 'xst-x', '✕'); x.type = 'button'; x.title = 'Quitar de ' + NAME;
      x.addEventListener('click', function (event) {
        event.stopPropagation();
        try { localStorage.setItem(KEY, JSON.stringify(read().filter(function (o) { return o.id !== s.id; }))); } catch (e) { /* ignore */ }
        render();
      });
      row.addEventListener('click', function () { close(); ipcRenderer.send('desktop:music-star-play', s.id); });
      row.appendChild(img); row.appendChild(text); row.appendChild(x);
      listEl.appendChild(row);
    });
  }
  function close() { if (panel) { panel.classList.remove('is-open'); } }
  /* index: 0 = MisEstrellas, 1 = misestrellas2. Cada botón de la barra de Kinox
     abre su lista; pulsar otra vez el mismo botón cierra el panel. */
  ipcRenderer.on('kinox-stars', function (_event, index) {
    ensure();
    var want = LISTS[index === 1 ? 1 : 0];
    if (panel.classList.contains('is-open') && want.key === KEY) { close(); return; }
    KEY = want.key; NAME = want.name;
    render();
    panel.classList.add('is-open');
  });
  window.addEventListener('kinox-stars-changed', function () { if (panel && panel.classList.contains('is-open')) { render(); } });
  document.addEventListener('mousedown', function (event) {
    if (panel && panel.classList.contains('is-open') && !panel.contains(event.target)) { close(); }
  }, true);
  document.addEventListener('keydown', function (event) { if (event.key === 'Escape') { close(); } }, true);
}
kinoxStars();

/* DescargarY lives in this isolated preload, alongside MisEstrellas. Only the
   song-selection bridge above is exposed to the remote page. */
function kinoxDownloads() {
  let panel, body, composer, job, list, count, title, artist, cover, format, quality, qualityLabel, destination, start, change, error, progress, status, metrics, cancel;
  let current = {}, composing = false, mode = 'audio', pending = false, historyKey = '', refreshPending = false;
  const busy = () => ['starting', 'downloading', 'processing', 'cancelling'].includes(current.status);
  const node = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const button = (text, cls, fn, tip) => { const b = node('button', cls, text); b.type = 'button'; if (tip) { b.title = tip; b.setAttribute('aria-label', tip); } b.onclick = fn; return b; };
  function close() { if (panel) panel.classList.remove('is-open'); }
  function options() {
    const old = format.value;
    format.replaceChildren();
    (mode === 'audio' ? ['mp3', 'm4a', 'opus', 'flac', 'wav'] : ['mp4', 'mkv', 'webm']).forEach(value => {
      const o = node('option', '', value.toUpperCase()); o.value = value; format.appendChild(o);
    });
    if ([...format.options].some(o => o.value === old)) format.value = old;
    qualityLabel.hidden = mode !== 'video';
    composer.querySelectorAll('.dy-mode').forEach(b => { b.classList.toggle('selected', b.dataset.mode === mode); b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); });
  }
  function ensure() {
    if (panel?.isConnected) return;
    panel = node('section'); panel.id = 'kinox-downloads'; panel.setAttribute('aria-label', 'DescargarY');
    const head = node('div', 'dy-head'); head.appendChild(node('strong', '', '↓ DescargarY')); count = node('small'); head.appendChild(count);
    head.appendChild(button('✕', 'dy-icon', close, 'Cerrar descargas')); panel.appendChild(head);
    body = node('div', 'dy-body'); panel.appendChild(body);
    error = node('p', 'dy-error'); error.setAttribute('role', 'alert'); error.hidden = true; body.appendChild(error);
    composer = node('div', 'dy-composer'); body.appendChild(composer);
    const song = node('div', 'dy-song'); cover = node('img'); cover.alt = ''; song.appendChild(cover);
    const text = node('div'); title = node('strong'); artist = node('small'); text.append(title, artist); song.appendChild(text); composer.appendChild(song);
    const modes = node('div', 'dy-modes'); ['audio', 'video'].forEach(value => {
      const b = button(value === 'audio' ? '♫ Solo audio' : '▷ Vídeo', 'dy-mode', () => { mode = value; options(); });
      b.dataset.mode = value; modes.appendChild(b);
    }); composer.appendChild(modes);
    const choices = node('div', 'dy-choices');
    const fLabel = node('label', '', 'Formato'); format = node('select'); format.setAttribute('aria-label', 'Formato de salida'); fLabel.appendChild(format); choices.appendChild(fLabel);
    qualityLabel = node('label', '', 'Calidad máxima'); quality = node('select'); quality.setAttribute('aria-label', 'Calidad máxima del vídeo');
    ['360', '480', '720', '1080', '1440', '2160', 'best'].forEach(v => { const o = node('option', '', v === 'best' ? 'Mejor disponible' : 'Hasta ' + v + 'p'); o.value = v; quality.appendChild(o); });
    quality.value = '1080'; qualityLabel.appendChild(quality); choices.appendChild(qualityLabel); composer.appendChild(choices);
    const folder = node('div', 'dy-folder'); destination = node('span'); folder.appendChild(destination);
    change = button('Cambiar', 'dy-link', () => act('folder')); folder.appendChild(change); composer.appendChild(folder);
    start = button('↓ Descargar', 'dy-primary', () => act('start', { format: format.value, quality: quality.value })); composer.appendChild(start);
    composer.appendChild(node('p', 'dy-hint', 'Se usa la mejor calidad disponible dentro del límite elegido.'));
    job = node('div', 'dy-job'); body.appendChild(job);
    const jobTop = node('div', 'dy-jobtop'); status = node('strong'); jobTop.appendChild(status);
    cancel = button('Cancelar', 'dy-link', () => act('cancel')); jobTop.appendChild(cancel); job.appendChild(jobTop);
    progress = node('progress'); progress.max = 100; progress.setAttribute('aria-label', 'Progreso de descarga'); job.appendChild(progress);
    metrics = node('small'); metrics.setAttribute('aria-live', 'polite'); job.appendChild(metrics);
    const heading = node('div', 'dy-section'); heading.appendChild(node('strong', '', 'Descargados'));
    heading.appendChild(button('↻', 'dy-icon', () => refresh(), 'Revisar archivos disponibles')); body.appendChild(heading);
    list = node('div', 'dy-list'); body.appendChild(list);
    (document.body || document.documentElement).appendChild(panel);
    options();
  }
  function render(s) {
    current = s; ensure();
    const active = busy();
    if (active) composing = false;
    composer.hidden = !composing || !s.song;
    if (s.song) {
      title.textContent = s.song.title; artist.textContent = s.song.artist || 'YouMusic';
      const src = 'https://i.ytimg.com/vi/' + s.song.id + '/mqdefault.jpg'; if (cover.getAttribute('src') !== src) cover.src = src;
    }
    destination.textContent = '📁 ' + (s.folder || 'Descargas'); destination.title = s.folder || '';
    change.disabled = start.disabled = active || pending; start.disabled ||= !s.available;
    format.disabled = quality.disabled = active || pending;
    const err = s.error || s.notice || (s.available === false ? 'Faltan las herramientas de descarga.' : '');
    error.textContent = err; error.hidden = !err;
    job.hidden = !active && !['error', 'cancelled'].includes(s.status);
    const labels = { starting: 'Preparando…', downloading: 'Descargando', processing: 'Preparando archivo…', cancelling: 'Cancelando…', cancelled: 'Cancelada', error: 'No se pudo descargar' };
    status.textContent = (labels[s.status] || '') + (active && s.song ? ' · ' + s.song.title : '');
    status.title = status.textContent;
    cancel.hidden = !active; cancel.disabled = s.status === 'cancelling' || pending;
    progress.hidden = !active;
    if (s.percent == null) progress.removeAttribute('value'); else progress.value = s.percent;
    const speed = s.speed >= 1048576 ? (s.speed / 1048576).toFixed(1) + ' MB/s' : s.speed >= 1024 ? Math.round(s.speed / 1024) + ' KB/s' : s.speed > 0 ? Math.round(s.speed) + ' B/s' : '';
    metrics.textContent = active ? [s.percent != null ? Math.floor(s.percent) + '%' : '', speed,
      s.downloadedBytes > 0 ? (s.downloadedBytes / 1048576).toFixed(1) + ' MB recibidos' : '',
      s.actualHeight ? s.actualHeight + 'p' : '',
      s.status === 'downloading' && s.eta != null ? '~' + Math.ceil(s.eta) + ' s para esta pista' : ''].filter(Boolean).join(' · ') : 'Vuelve a elegir la canción para reintentar.';
    const entries = s.history || []; count.textContent = String(entries.length + (active ? 1 : 0));
    const key = JSON.stringify(entries);
    if (historyKey === key) return;
    historyKey = key; list.replaceChildren();
    if (!entries.length) list.appendChild(node('p', 'dy-empty', 'Tus archivos aparecerán aquí. Para empezar, abre los tres puntos de una canción y elige DescargarY.'));
    entries.forEach(entry => {
      const row = node('div', 'dy-row'), img = node('img'); img.alt = ''; img.loading = 'lazy'; img.src = 'https://i.ytimg.com/vi/' + entry.song.id + '/mqdefault.jpg'; row.appendChild(img);
      const text = node('div', 'dy-info'); const play = button(entry.song.title, 'dy-title', () => act('play', entry.key), 'Abrir ' + entry.song.title); text.appendChild(play);
      text.appendChild(node('small', '', entry.format.toUpperCase() + ' · ' + (entry.song.artist || 'Guardado')));
      const actions = node('div', 'dy-actions'); actions.appendChild(button('Ver carpeta', 'dy-link', () => act('reveal', entry.key))); text.appendChild(actions); row.appendChild(text);
      row.appendChild(button('✕', 'dy-icon', () => act('remove', entry.key), 'Quitar del historial (conservar archivo)')); list.appendChild(row);
    });
  }
  async function act(action, value) {
    if (pending) return;
    pending = true; render(current);
    try {
      const result = await ipcRenderer.invoke('descargary:action', action, value);
      if (result.error && !result.status) { error.textContent = result.error; error.hidden = false; }
      else render(result);
    } catch { error.textContent = 'No se pudo completar la operación.'; error.hidden = false; }
    finally { pending = false; start.disabled = busy() || !current.available; change.disabled = busy(); format.disabled = quality.disabled = busy(); cancel.disabled = current.status === 'cancelling'; }
  }
  async function refresh() {
    if (refreshPending || !panel?.classList.contains('is-open') || pending) return;
    refreshPending = true;
    try { const s = await ipcRenderer.invoke('descargary:action', 'state'); if (s.status) render(s); } catch {} finally { refreshPending = false; }
  }
  ipcRenderer.on('descargary:open', (_event, s) => {
    ensure();
    if (s.toggle && panel.classList.contains('is-open')) { close(); return; }
    composing = s.compose; render(s);
    document.getElementById('kinox-stars')?.classList.remove('is-open'); panel.classList.add('is-open');
    panel.querySelector('.dy-head button').focus();
  });
  ipcRenderer.on('descargary:state', (_event, s) => { if (panel) render(s); });
  ipcRenderer.on('kinox-stars', close);
  document.addEventListener('mousedown', e => { if (panel?.classList.contains('is-open') && !panel.contains(e.target)) close(); }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); }, true);
  window.addEventListener('focus', refresh);
  setInterval(refresh, 10000);
}
kinoxDownloads();

function kinoxSongTitle() {
  /* Canción, artista y carátula para la barra de Kinox (separados por U+2064). */
  var md = navigator.mediaSession && navigator.mediaSession.metadata;
  if (!md || !md.title) { return ''; }
  var art = md.artwork && md.artwork.length ? String(md.artwork[md.artwork.length - 1].src || '') : '';
  return md.title + '⁤' + (md.artist || '') + '⁤' + art;
}
setInterval(function () {
  var want = kinoxSongTitle();
  if (want && document.title !== want) { document.title = want; }
}, 1000);

/* Pantalla completa: los controles se esconden a los 3 s sin mover el ratón. */
function kinoxFullscreenBar() {
  var timer = null;
    function root() { return document.documentElement; }
  function wake() {
    root().classList.remove('kinox-fs-idle');
    if (timer) { clearTimeout(timer); timer = null; }
    if (!document.fullscreenElement) { return; }
    timer = setTimeout(function () {
      var bar = document.querySelector('ytmusic-player-bar');
      /* Con el ratón encima de los controles no se esconde. */
      if (bar && bar.matches(':hover')) { wake(); return; }
      root().classList.add('kinox-fs-idle');
    }, 3000);
  }
  document.addEventListener('fullscreenchange', function () {
    root().classList.toggle('kinox-fs', !!document.fullscreenElement);
    wake();
  });
  document.addEventListener('mousemove', wake, true);
  document.addEventListener('mousedown', wake, true);
  document.addEventListener('keydown', wake, true);
}
kinoxFullscreenBar();

function noAds() {
  if (window.__kinoxNoAds) { return; }
  window.__kinoxNoAds = true;
  const AD_KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams', 'adBreakParams'];
  const prune = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 4) return obj;
    for (const key of AD_KEYS) { if (key in obj) delete obj[key]; }
    if (obj.playerResponse) prune(obj.playerResponse, depth + 1);
    if (obj.response) prune(obj.response, depth + 1);
    if (Array.isArray(obj)) { for (const item of obj) prune(item, depth + 1); }
    return obj;
  };
  const looksLikePlayer = (obj) => obj && typeof obj === 'object' &&
    (obj.adPlacements || obj.playerAds || obj.adSlots || obj.playerResponse || obj.streamingData || Array.isArray(obj));
  const parse = JSON.parse;
  JSON.parse = function () {
    const result = parse.apply(this, arguments);
    try { if (looksLikePlayer(result)) prune(result, 0); } catch (e) { /* nunca romper la página */ }
    return result;
  };
  const json = Response.prototype.json;
  Response.prototype.json = function () {
    return json.apply(this, arguments).then((result) => {
      try { if (looksLikePlayer(result)) prune(result, 0); } catch (e) { /* ignore */ }
      return result;
    });
  };
  let initial;
  try {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true,
      get() { return initial; },
      set(value) { initial = prune(value, 0); }
    });
  } catch (e) { /* ya definida */ }

  /* Respaldo: anuncio que se cuela -> silencio, salto y "Omitir". */
  let mutedByUs = false;
  setInterval(() => {
    const showing = document.querySelector('.ad-showing, .ad-interrupting');
    const video = document.querySelector('video');
    if (showing && video) {
      if (!video.muted) { video.muted = true; mutedByUs = true; }
      if (isFinite(video.duration) && video.duration > 0 && video.currentTime < video.duration - 0.2) {
        try { video.currentTime = video.duration; } catch (e) { /* ignore */ }
      }
      const skip = document.querySelector('.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, button[class*="skip"]');
      if (skip) skip.click();
    } else if (mutedByUs && video) {
      video.muted = false;
      mutedByUs = false;
    }
    /* Banners y fichas "Patrocinado" de la página. */
    document.querySelectorAll('ytmusic-mealbar-promo-renderer, ytmusic-statement-banner-renderer, ytd-ad-slot-renderer').forEach((n) => n.remove());
  }, 250);
}

/* Menú de los tres puntitos de YouTube Music.
 *
 * 1. Con el menú abierto, YouTube Music bloquea el desplazamiento de la página
 *    (scrollAction "lock"): al arrastrar la barra lateral la página se movía y
 *    el menú la devolvía a su sitio en cada paso, y ese tira y afloja se veía
 *    como "vistas fantasma" (reproducido por el puerto de depuración,
 *    14/11/2026). Ahora, al desplazar la página, el menú se cierra y la página
 *    se mueve con normalidad. Desplazarse DENTRO del menú no lo cierra.
 * 2. El menú se desbordaba 17 px (el ancho de su propia barra vertical) y por
 *    eso mostraba además una barra horizontal: se le quita a ese elemento.
 *
 * Solo actúa en el momento en que un menú se abre: sin barridos periódicos ni
 * cambios en las barras o el diseño del contenido. */
function menuScroll() {
  if (window.__kinoxMenuScroll) { return; }
  window.__kinoxMenuScroll = true;
  function tune(event) {
    try {
      var dd = event.target;
      if (!dd || dd.tagName !== 'TP-YT-IRON-DROPDOWN') { return; }
      var menu = dd.querySelector('ytmusic-menu-popup-renderer');
      if (!menu) { return; }
      dd.scrollAction = 'cancel';
      menu.style.overflowX = 'hidden';
      hideFeedback(menu);
      starItem(menu, dd);
      fitMenu(menu);
      setTimeout(function () { hideFeedback(menu); starItem(menu, dd); fitMenu(menu); }, 120);
    } catch (e) { /* nunca romper la página */ }
  }
  /* MisEstrellas: opción propia en el lugar de "Descargar" (función de pago
     que en la web no hace nada; se oculta por CSS). Guarda la canción —su
     identificador, título, artista y carátula, no el audio— en una lista
     propia de este equipo (localStorage de la vista de YouTube Music). El
     panel que la muestra está en kinoxStars(), más arriba. */
  /* DescargarY replaces only the second menu entry; saved legacy lists remain intact. */
  var STAR_LISTS = [{ key: 'kinox_mis_estrellas_v1', name: 'MisEstrellas' }];
  var STAR_HOSTS = 'ytmusic-responsive-list-item-renderer, ytmusic-two-row-item-renderer, ytmusic-player-queue-item, ytmusic-multi-row-list-item-renderer, ytmusic-player-bar';
  var starHost = null;
  function starRead(key) {
    try { var v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function starWrite(key, list) {
    try { localStorage.setItem(key, JSON.stringify(list.slice(0, 500))); } catch (e) { /* ignore */ }
    try { window.dispatchEvent(new Event('kinox-stars-changed')); } catch (e2) { /* ignore */ }
  }
  function starText(node) { return node ? String(node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160) : ''; }
  /* La canción del menú: el identificador sale de las acciones del propio
     menú; título, artista y carátula, de la fila desde la que se abrió. */
  function starSong(menu) {
    var id = '';
    var kids = menu.querySelectorAll('tp-yt-paper-listbox > *');
    for (var i = 0; i < kids.length && !id; i++) {
      if (!kids[i].data) { continue; }
      var m = /"videoId":"([\w-]{11})"/.exec(JSON.stringify(kids[i].data));
      if (m) { id = m[1]; }
    }
    if (!id) { return null; }
    var host = starHost && starHost.isConnected ? starHost : null;
    var img = host && host.querySelector('img');
    var src = img && /^https:\/\//.test(img.src || '') ? img.src : 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg';
    return { id: id, title: starText(host && host.querySelector('.song-title, .title')) || 'Canción',
      /* Solo el artista: la línea trae además vistas, "me gusta" o duración tras un "•". */
      artist: starText(host && host.querySelector('.byline, .secondary-flex-columns, .subtitle')).split('•')[0].trim(), thumb: src };
  }
  function starToast(text) {
    var t = document.getElementById('kinox-toast');
    if (!t) { t = document.createElement('div'); t.id = 'kinox-toast'; document.body.appendChild(t); }
    t.textContent = text;
    t.classList.add('is-on');
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.classList.remove('is-on'); }, 2200);
  }
  function starItem(menu, dd) {
    try {
      var box = menu.querySelector('tp-yt-paper-listbox');
      var olds = menu.querySelectorAll('.kinox-star-item');
      for (var o = 0; o < olds.length; o++) { olds[o].remove(); }
      if (!box) { return; }
      var song = starSong(menu);
      if (!song) { return; }
      STAR_LISTS.forEach(function (list) { starRow(box, dd, song, list); });
      downloadRow(box, dd, song);
    } catch (e) { /* ignore */ }
  }
  function downloadRow(box, dd, song) {
    var row = document.createElement('div');
    row.className = 'kinox-star-item kinox-download-item';
    row.setAttribute('role', 'menuitem'); row.tabIndex = 0;
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
    var p = document.createElementNS(NS, 'path'); p.setAttribute('d', 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4'); svg.appendChild(p);
    var label = document.createElement('span'); label.textContent = 'DescargarY';
    row.appendChild(svg); row.appendChild(label);
    function open(event) {
      event.preventDefault(); event.stopPropagation();
      if (window.kinoxDownloadY) window.kinoxDownloadY.open(song);
      try { dd.close(); } catch (e) {}
    }
    row.addEventListener('click', open);
    row.addEventListener('keydown', function (event) { if (event.key === 'Enter' || event.key === ' ') open(event); });
    var download = box.querySelector('ytmusic-menu-service-item-download-renderer');
    if (download) box.insertBefore(row, download); else box.appendChild(row);
  }
  function starRow(box, dd, song, which) {
    try {
      var saved = starRead(which.key).some(function (s) { return s.id === song.id; });
      var NS = 'http://www.w3.org/2000/svg';
      var row = document.createElement('div');
      row.className = 'kinox-star-item';
      row.setAttribute('role', 'menuitem');
      if (saved) { row.classList.add('is-on'); }
      var svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', saved ? 'currentColor' : 'none');
      svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.8'); svg.setAttribute('stroke-linejoin', 'round');
      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', 'm12 3.6 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z');
      svg.appendChild(p);
      var label = document.createElement('span');
      label.textContent = saved ? 'Quitar de ' + which.name : which.name;
      row.appendChild(svg); row.appendChild(label);
      row.addEventListener('click', function (event) {
        event.preventDefault(); event.stopPropagation();
        var list = starRead(which.key).filter(function (s) { return s.id !== song.id; });
        if (!saved) { list.unshift({ id: song.id, title: song.title, artist: song.artist, thumb: song.thumb, at: Date.now() }); }
        starWrite(which.key, list);
        starToast(saved ? 'Quitada de ' + which.name : '★ Guardada en ' + which.name);
        try { dd.close(); } catch (e) { /* ignore */ }
      });
      /* En el sitio de "Descargar"; si ese menú no la trae, al final. */
      var download = box.querySelector('ytmusic-menu-service-item-download-renderer');
      if (download) { box.insertBefore(row, download); } else { box.appendChild(row); }
    } catch (e) { /* ignore */ }
  }
  function starTrack(event) {
    try {
      var t = event.target;
      var host = t && t.closest ? t.closest(STAR_HOSTS) : null;
      if (host) { starHost = host; }
    } catch (e) { /* ignore */ }
  }
  document.addEventListener('mousedown', starTrack, true);
  document.addEventListener('contextmenu', starTrack, true);
  document.addEventListener('focusin', starTrack, true);
  /* Si al menú solo le sobran unos píxeles (cabe prácticamente entero), no
     tiene sentido su barra vertical: se quita. Si de verdad hay más opciones
     que ver, la barra se mantiene. */
  function fitMenu(menu) {
    try {
      menu.style.overflowY = '';
      var extra = menu.scrollHeight - menu.clientHeight;
      if (extra <= 28) { menu.style.overflowY = 'hidden'; }
    } catch (e) { /* ignore */ }
  }
  /* Acciones que se quitan de los menús:
       - "No me interesa" y "No quiero recomendaciones de este artista":
         valoraciones (feedbackEndpoint) con iconos NOT_INTERESTED / REMOVE_CIRCLE;
       - "Denunciar" (icono FLAG) y "Estadísticas" (INSERT_CHART_OUTLINED,
         nerdStatsEndpoint), del menú de la barra del reproductor.
     Se reconocen por su tipo, no por el texto (que cambia con el idioma). El
     menú reutiliza sus elementos entre canciones: se revisa en cada apertura. */
  function hideFeedback(menu) {
    try {
      var items = menu.querySelectorAll('ytmusic-menu-service-item-renderer');
      for (var i = 0; i < items.length; i++) {
        var d = items[i].data || {};
        var icon = d.icon && d.icon.iconType;
        var se = d.serviceEndpoint || {};
        var unwanted = (!!se.feedbackEndpoint && (icon === 'NOT_INTERESTED' || icon === 'REMOVE_CIRCLE')) ||
          icon === 'FLAG' || icon === 'INSERT_CHART_OUTLINED' || !!se.nerdStatsEndpoint;
        items[i].style.display = unwanted ? 'none' : '';
      }
      /* "Agregar a las canciones que te gustaron" / "Quitar de…": interruptor
         de "me gusta" de una canción (likeEndpoint con videoId). El de guardar
         un álbum o una lista en la biblioteca (playlistId) se mantiene. */
      var toggles = menu.querySelectorAll('ytmusic-toggle-menu-service-item-renderer');
      for (var j = 0; j < toggles.length; j++) {
        var td = toggles[j].data || {};
        /* Sin sesión iniciada no lleva likeEndpoint (abre el aviso de iniciar
           sesión): se reconoce por su icono FAVORITE / UNFAVORITE. */
        var ti = [td.defaultIcon && td.defaultIcon.iconType, td.toggledIcon && td.toggledIcon.iconType];
        var eps = [td.defaultServiceEndpoint, td.toggledServiceEndpoint];
        var likeSong = ti.indexOf('FAVORITE') !== -1 || ti.indexOf('UNFAVORITE') !== -1;
        for (var k = 0; k < eps.length; k++) {
          var le = eps[k] && eps[k].likeEndpoint;
          if (le && le.target && le.target.videoId) { likeSong = true; }
        }
        toggles[j].style.display = likeSong ? 'none' : '';
      }
    } catch (e) { /* ignore */ }
  }
  document.addEventListener('opened-changed', tune, true);
  document.addEventListener('iron-overlay-opened', tune, true);
}

/* Inmediato y en el mundo de la página (antes que los scripts de YouTube). */
try { contextBridge.executeInMainWorld({ func: noAds }); contextBridge.executeInMainWorld({ func: menuScroll }); }
catch (e) { webFrame.executeJavaScript('(' + noAds.toString() + ')();(' + menuScroll.toString() + ')()').catch(() => {}); }
