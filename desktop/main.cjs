'use strict';

const { app, BrowserWindow, Menu, WebContentsView, clipboard, dialog, ipcMain, net, protocol, safeStorage, screen, session, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');

protocol.registerSchemesAsPrivileged([{ scheme: 'kinox', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true
} }]);

const info = require('../package.json');
const { createService } = require('./service.cjs');
const { rememberAccount } = require('./account-store.cjs');
const { createDownloads } = require('./download-window.cjs');
const acceso = require('./acceso.cjs');
let downloads;
let windowRef;
let service;
let quitting = false;
let fullscreenRequested = false;
function toggleFullscreen() {
  if (!windowRef) return;
  fullscreenRequested = !fullscreenRequested;
  windowRef.setFullScreen(fullscreenRequested);
}

/* ---- Música: YouTube Music dentro de Kinox (la idea de Pear Desktop) ----
   Una vista web aparte (WebContentsView) sobre la ventana, debajo de la barra
   de Kinox (MUSIC_BAR px).  Sesión propia y persistente ("persist:ytmusic"),
   sin acceso al servicio de Kinox.  Se presenta como Chrome normal: con
   "Electron" en el agente, Google bloquea el inicio de sesión.  Los enlaces
   que salen de YouTube/Google se abren en el navegador del sistema. */
const MUSIC_URL = 'https://music.youtube.com/';
let musicView = null;
let musicShown = false;
/* Pantalla completa de YouTube Music: la vista ocupa toda la ventana. */
let musicFull = false;
let musicRect = { x: 0, y: 0, w: 0, h: 0 };
/* Nivel 1: YouTube Music con el aspecto de Kinox (fondo, acento naranja) y
   sin su logo ni su buscador, que duplicaban la cabecera y la búsqueda de Kinox. */
const MUSIC_ZOOM = 1.2;
const MUSIC_CSS = `
  html, body, ytmusic-app, ytmusic-app-layout, #layout, ytmusic-browse-response, ytmusic-search-page {
    --ytmusic-background: #15171c !important; --ytmusic-general-background-a: #15171c !important;
    --ytmusic-general-background-b: #15171c !important; --ytmusic-general-background-c: #15171c !important;
    background-color: #15171c !important;
  }
  ytmusic-nav-bar, #nav-bar-background, #nav-bar-divider { background: #15171c !important; border: 0 !important; }
  /* Sin su barra superior ni su menú lateral: Principal, Explorar, Biblioteca
     y Cuenta están en la barra de Kinox. */
  ytmusic-app, ytmusic-app-layout { --ytmusic-nav-bar-height: 0px !important; --ytmusic-guide-width: 0px !important; }
  ytmusic-nav-bar, #nav-bar-background, #nav-bar-divider, tp-yt-app-drawer#guide, #guide-wrapper, #mini-guide,
  #mini-guide-background, ytmusic-guide-renderer { display: none !important; }
  ytmusic-guide-renderer, #guide-wrapper, #mini-guide-background, tp-yt-app-drawer #contentContainer { background: #15171c !important; }
  /* Color propio de YouMusic: rojo rosado #CD1457. */
  #progress-bar, tp-yt-paper-slider#progress-bar, #volume-slider, #expand-volume-slider { --paper-slider-active-color: #CD1457 !important; --paper-slider-knob-color: #CD1457 !important; --paper-slider-knob-start-color: #CD1457 !important; --paper-slider-knob-start-border-color: #CD1457 !important; --paper-slider-container-color: rgba(255,255,255,.18) !important; --paper-slider-secondary-color: rgba(255,255,255,.34) !important; }
  ytmusic-chip-cloud-chip-renderer[is-selected] a, ytmusic-chip-cloud-chip-renderer[chip-style="STYLE_PRIMARY"] a { background: #CD1457 !important; color: #fff !important; }
  ::selection { background: rgba(205,20,87,.38); }
  ::-webkit-scrollbar { width: 12px; } ::-webkit-scrollbar-thumb { background: rgba(255,255,255,.18); border-radius: 6px; }
  /* Barra de reproducción: sin me gusta / no me gusta (sin cuenta no sirven). */
  ytmusic-player-bar ytmusic-like-button-renderer, ytmusic-player-bar #like-button-renderer { display: none !important; }
  ytmusic-player-bar, #player-bar-background { background: #191b21 !important; }
  ytmusic-player-bar { border-top: 1px solid rgba(255,255,255,.07) !important; }
  ytmusic-player-bar yt-icon-button { border-radius: 50% !important; color: #e4e7ec !important; transition: background-color .15s ease, color .15s ease, transform .15s ease !important; }
  ytmusic-player-bar yt-icon-button:not(#play-pause-button):hover { background: rgba(255,255,255,.10) !important; color: #fff !important; }
  ytmusic-player-bar #play-pause-button { background: #CD1457 !important; color: #fff !important; --iron-icon-fill-color: #fff !important; box-shadow: 0 6px 18px rgba(205,20,87,.45) !important; }
  /* Pantalla completa: icono centrado en el círculo (YTM le pone 12px de relleno). */
  ytmusic-player-bar[player-fullscreened] #play-pause-button { padding: 8px !important; }
  ytmusic-player-bar #play-pause-button:hover { background: #e0306f !important; transform: scale(1.06); }
  ytmusic-player-bar #play-pause-button yt-icon, ytmusic-player-bar #play-pause-button .yt-icon-shape { color: #fff !important; fill: #fff !important; }
  ytmusic-player-bar .previous-button, ytmusic-player-bar .next-button { margin: 0 6px !important; }
  ytmusic-player-bar .time-info { color: #aab0bb !important; font-variant-numeric: tabular-nums; }
  ytmusic-player-bar .thumbnail-image-wrapper, ytmusic-player-bar .thumbnail-image-wrapper img { border-radius: 8px !important; overflow: hidden !important; }
  ytmusic-player-bar .content-info-wrapper .title { color: #fff !important; font-weight: 700 !important; }
  ytmusic-player-bar .byline-wrapper, ytmusic-player-bar .subtitle, ytmusic-player-bar .byline { color: #aab0bb !important; }
  /* Botón de Kinox: ventanita flotante. */
  /* Pantalla completa: barra translúcida que se esconde sola sin mover el ratón. */
  html.kinox-fs ytmusic-player-bar, html.kinox-fs #player-bar-background { background: linear-gradient(to top, rgba(10,11,14,.92), rgba(10,11,14,.6) 65%, rgba(10,11,14,0)) !important; border-top: 0 !important; opacity: 1 !important; transition: opacity .35s ease !important; }
  html.kinox-fs.kinox-fs-idle ytmusic-player-bar, html.kinox-fs.kinox-fs-idle #player-bar-background { opacity: 0 !important; pointer-events: none !important; }
  html.kinox-fs.kinox-fs-idle, html.kinox-fs.kinox-fs-idle * { cursor: none !important; }
  #kinox-mini-btn { width: 40px; height: 40px; margin: 0 4px; padding: 0; border: 0; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: transparent; color: #e4e7ec; cursor: pointer; transition: background-color .15s ease, color .15s ease, transform .1s ease; }
  #kinox-mini-btn:hover { background: rgba(205,20,87,.22); color: #fff; }
  #kinox-mini-btn:active { transform: scale(.92); }
  #kinox-mini-btn svg { width: 22px; height: 22px; pointer-events: none; }
  /* Ventanita de YouMusic: solo el vídeo, ocupando toda la vista. */
  html.kinox-mini, html.kinox-mini body { overflow: hidden !important; }
  html.kinox-mini ytmusic-player#player { position: fixed !important; left: 0 !important; top: 0 !important; right: auto !important; bottom: auto !important; width: 100vw !important; height: 100vh !important; max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; z-index: 2147483647 !important; background: #000 !important; transform: none !important; border-radius: 0 !important; visibility: visible !important; }
  html.kinox-mini #side-panel, html.kinox-mini .side-panel, html.kinox-mini ytmusic-player-bar, html.kinox-mini #player-bar-background, html.kinox-mini ytmusic-player-page tp-yt-paper-tabs { display: none !important; }
  /* Sin el mini-reproductor de vídeo flotante de YouTube Music: al sonar un
     vídeo musical dejaba un recuadro fijo (320x180) sobre las listas, que al
     desplazar parecía una "imagen fantasma" (visto por el puerto de depuración,
     14/11/2026). Solo se oculta en ese estado y fuera de la ventanita de Kinox;
     la música sigue sonando y el vídeo se ve al abrir el reproductor (clic en
     la barra) o con la ventanita flotante. */
  html:not(.kinox-mini) ytmusic-app-layout[player-ui-state="MINIPLAYER"] ytmusic-player#player { visibility: hidden !important; pointer-events: none !important; }
  /* Más ancho útil: YouTube Music deja 56 px de margen a cada lado del
     contenido (--ytmusic-content-width = 100vw - 112px). En el recuadro de
     Kinox se veía angosto; se deja en 16 px por lado. Es la variable que usa
     la propia página para centrar filas, chips y carruseles. */
  ytmusic-app { --ytmusic-content-width: min(calc(100vw - 32px - var(--ytmusic-scrollbar-width)), 1478px) !important; }
  /* Pantalla de reproducción: menos margen para que el vídeo sea más grande.
     Son las variables con las que la propia página reparte el espacio
     (antes 48 px a los lados, 48 px entre vídeo y panel, 24 px arriba y panel
     derecho al 40 %). En una vista de 985x476 el vídeo pasa de 486x273 a
     590x332. */
  ytmusic-player-page { --ytmusic-player-page-vertical-padding: 12px !important; --ytmusic-player-page-horizontal-padding: 16px !important; --ytmusic-player-page-content-gap: 20px !important; --ytmusic-player-page-side-panel-width: 36% !important; }
  /* Barra del reproductor: volumen, repetir y aleatorio siempre a la vista.
     YouTube Music los esconde tras una flecha por debajo de 1150 px de ancho
     (@media max-width: 1149px), aunque en la zona derecha hay sitio. Orden:
     volumen (deslizador + icono), repetir, aleatorio, ventanita y plegar. */
  ytmusic-player-bar .right-controls-buttons .volume, ytmusic-player-bar .right-controls-buttons .repeat, ytmusic-player-bar .right-controls-buttons .shuffle { display: inline-block !important; }
  ytmusic-player-bar #volume-slider { display: block !important; flex: 0 1 60px !important; width: 60px !important; margin-right: 18px !important; opacity: 1 !important; pointer-events: auto !important; }
  /* El pomo del deslizador sobresale unos 10 px por la derecha cuando está al
     máximo: con poco margen quedaba encima del icono de volumen y al
     arrastrarlo hasta el tope el clic caía en el icono (silenciar). El margen
     de 18 px los separa. Iconos un poco más pequeños: botón 40 -> 36 px. */
  ytmusic-player-bar .right-controls-buttons yt-icon-button, ytmusic-player-bar .right-controls-buttons tp-yt-paper-icon-button { width: 36px !important; height: 36px !important; padding: 7px !important; box-sizing: border-box !important; }
  ytmusic-player-bar #kinox-mini-btn { width: 36px !important; height: 36px !important; }
  ytmusic-player-bar #kinox-mini-btn svg { width: 20px !important; height: 20px !important; }
  ytmusic-player-bar .expand-button, ytmusic-player-bar ytmusic-player-expanding-menu { display: none !important; }
  ytmusic-player-bar .right-controls-buttons yt-icon-button { margin-right: 2px !important; }
  ytmusic-player-bar #kinox-mini-btn { margin: 0 2px !important; }
  /* Línea secundaria (artista · vistas · me gusta): algo más pequeña para que
     quepa entera; es información secundaria. */
  ytmusic-player-bar .content-info-wrapper .byline { font-size: 12px !important; }
  /* Búsqueda predictiva: lista de sugerencias bajo el buscador de Kinox
     (la dibuja music-preload.cjs dentro de esta vista). */
  #kinox-suggest { position: fixed; top: 4px; z-index: 2147483646; display: none; box-sizing: border-box; padding: 6px; border-radius: 14px; background: #1f2026; border: 1px solid rgba(255,255,255,.10); box-shadow: 0 18px 44px rgba(0,0,0,.6); font-family: Roboto, Arial, sans-serif; }
  #kinox-suggest .xs-item { display: flex; align-items: center; gap: 12px; padding: 9px 12px; border-radius: 9px; color: #f1f1f1; font-size: 15px; font-weight: 500; line-height: 1.25; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #kinox-suggest .xs-item svg { width: 18px; height: 18px; flex: none; color: #aab0bb; }
  #kinox-suggest .xs-item span { overflow: hidden; text-overflow: ellipsis; }
  #kinox-suggest .xs-item:hover, #kinox-suggest .xs-item.is-selected { background: rgba(255,255,255,.10); }
  #kinox-suggest .xs-item.is-selected { box-shadow: inset 0 0 0 1px rgba(205,20,87,.7); }
  /* MisEstrellas: opción propia en el menú de los tres puntitos (sustituye a
     "Descargar", que es de pago y en la web no hace nada), aviso y panel. */
  ytmusic-menu-service-item-download-renderer { display: none !important; }
  .kinox-star-item { display: flex; align-items: center; box-sizing: border-box; min-height: 48px; padding: 0 12px; color: #fff; font-family: Roboto, Arial, sans-serif; font-size: 14px; font-weight: 400; line-height: 20px; cursor: pointer; white-space: nowrap; outline: none; }
  .kinox-star-item:hover { background: rgba(255,255,255,.10); }
  .kinox-star-item svg { width: 24px; height: 24px; flex: none; margin-right: 14px; color: #fff; }
  .kinox-star-item.is-on svg { color: #ffc93d; }
  #kinox-toast { position: fixed; left: 50%; bottom: 96px; transform: translateX(-50%); z-index: 2147483646; padding: 10px 18px; border-radius: 12px; background: #1f2026; border: 1px solid rgba(255,255,255,.12); box-shadow: 0 12px 32px rgba(0,0,0,.55); color: #f1f1f1; font: 500 14px Roboto, Arial, sans-serif; pointer-events: none; opacity: 0; transition: opacity .2s ease; }
  #kinox-toast.is-on { opacity: 1; }
  html.kinox-mini #kinox-toast, html.kinox-mini #kinox-stars { display: none !important; }
  #kinox-stars { position: fixed; top: 8px; right: 12px; bottom: 84px; width: 400px; max-width: calc(100vw - 24px); z-index: 2147483645; display: none; flex-direction: column; box-sizing: border-box; border-radius: 16px; background: #1b1c22; border: 1px solid rgba(255,255,255,.10); box-shadow: 0 22px 54px rgba(0,0,0,.65); font-family: Roboto, Arial, sans-serif; color: #f1f1f1; overflow: hidden; }
  #kinox-stars.is-open { display: flex; }
  #kinox-stars .xst-head { flex: none; display: flex; align-items: center; gap: 10px; padding: 14px 12px 12px 18px; border-bottom: 1px solid rgba(255,255,255,.08); font-size: 17px; font-weight: 700; }
  #kinox-stars .xst-head span { flex: 1; }
  #kinox-stars .xst-head b { color: #ffc93d; font-weight: 700; }
  #kinox-stars .xst-head small { margin-left: 6px; color: #aab0bb; font-size: 13px; font-weight: 500; }
  #kinox-stars .xst-name { font-style: normal; }
  #kinox-stars .xst-x { width: 32px; height: 32px; border: 0; border-radius: 50%; background: transparent; color: #c9ced6; font-size: 18px; line-height: 1; cursor: pointer; }
  #kinox-stars .xst-x:hover { background: rgba(255,255,255,.10); color: #fff; }
  #kinox-stars .xst-list { flex: 1; overflow-y: auto; padding: 6px; }
  #kinox-stars .xst-empty { padding: 26px 20px; color: #aab0bb; font-size: 14px; line-height: 1.5; text-align: center; }
  #kinox-stars .xst-row { display: flex; align-items: center; gap: 12px; padding: 7px 6px 7px 8px; border-radius: 10px; cursor: pointer; }
  #kinox-stars .xst-row:hover { background: rgba(255,255,255,.08); }
  #kinox-stars .xst-row img { width: 48px; height: 48px; flex: none; border-radius: 6px; object-fit: cover; background: #2a2c34; }
  #kinox-stars .xst-text { flex: 1; min-width: 0; }
  #kinox-stars .xst-title { font-size: 14px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #kinox-stars .xst-artist { margin-top: 2px; font-size: 12px; color: #aab0bb; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;
/* Botones de YouTube Music para la ventanita: 'prev' | 'toggle' | 'next'. */
const MUSIC_CONTROL_JS = "(function(a){var sel={prev:'.previous-button',toggle:'#play-pause-button',next:'.next-button'}[a];var bar=document.querySelector('ytmusic-player-bar');var b=bar&&sel&&bar.querySelector(sel);if(b){b.click();return true;}var v=document.querySelector('video');if(a==='toggle'&&v){if(v.paused){v.play();}else{v.pause();}return true;}return false;})";
function musicUserAgent() {
  const os = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  return 'Mozilla/5.0 (' + os + ') AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + process.versions.chrome + ' Safari/537.36';
}
function musicAllowed(url) {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)(youtube\.com|youtu\.be|google\.com|googleusercontent\.com|gstatic\.com|ytimg\.com|googlevideo\.com|ggpht\.com|youtube-nocookie\.com)$/.test(host) ||
      /^accounts\.google\.[a-z.]+$/.test(host);
  } catch { return false; }
}
function musicSend(data) { windowRef?.webContents.send('desktop:music', data); }
/* La vista va exactamente sobre el hueco que la página reserva (".music-stage"):
   la página manda su rectángulo al abrir y cada vez que cambia el tamaño. */
function layoutMusic() {
  if (!musicView || !windowRef) return;
  if (musicFull && musicShown) {
    const b = windowRef.getContentBounds();
    musicView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    return;
  }
  const r = musicRect;
  musicView.setBounds(musicShown && r.w > 0 && r.h > 0
    ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.w), height: Math.round(r.h) }
    : { x: 0, y: 0, width: 0, height: 0 });
}
function setMusicRect(rect) {
  if (!rect || typeof rect !== 'object') return;
  const n = (v) => Math.max(0, Math.min(20000, Number(v) || 0));
  musicRect = { x: n(rect.x), y: n(rect.y), w: n(rect.w), h: n(rect.h) };
}
function ensureMusicView() {
  if (musicView || !windowRef) return musicView;
  const ses = session.fromPartition('persist:ytmusic');
  ses.setUserAgent(musicUserAgent());
  // Solo pantalla completa; nada de notificaciones, cámara o micrófono.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'fullscreen'));
  // Sin anuncios (1/2): direcciones de publicidad y medición de anuncios bloqueadas.
  // La otra mitad (borrar los anuncios de las respuestas) va en music-preload.cjs.
  ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    const url = details.url;
    const blocked = /^https?:\/\/([^/]+\.)?(doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|adservice\.google\.[a-z.]+)\//.test(url) ||
      /^https?:\/\/[^/]*(youtube\.com|google\.com)\/(pagead\/|ptracking|api\/stats\/ads|get_midroll_|youtubei\/v1\/log_event\?.*adformat)/.test(url);
    callback({ cancel: blocked });
  });
  musicView = new WebContentsView({ webPreferences: {
    session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'music-preload.cjs')
  } });
  const wc = musicView.webContents;
  wc.setUserAgent(musicUserAgent());
  wc.setWindowOpenHandler(({ url }) => {
    if (musicAllowed(url)) wc.loadURL(url); else shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => { if (!musicAllowed(url)) { event.preventDefault(); shell.openExternal(url); } });
  wc.on('media-started-playing', () => musicSend({ type: 'playing' }));
  wc.on('media-paused', () => musicSend({ type: 'paused' }));
  wc.on('page-title-updated', (_e, title) => musicSend({ type: 'title', title }));
  wc.on('did-navigate-in-page', () => musicSend({ type: 'nav', canGoBack: wc.navigationHistory.canGoBack() }));
  wc.on('did-navigate', () => musicSend({ type: 'nav', canGoBack: wc.navigationHistory.canGoBack() }));
  // Estilo de Kinox y letra más grande en cada página que carga.
  const dress = () => { wc.insertCSS(MUSIC_CSS + '\n' + fs.readFileSync(path.join(__dirname, 'download-panel.css'), 'utf8')).catch(() => {}); wc.setZoomFactor(MUSIC_ZOOM); };
  wc.on('dom-ready', dress);
  // Botón de pantalla completa de YouTube Music: Electron ya pone la ventana
  // en pantalla completa; aquí la vista crece hasta ocuparla entera (antes se
  // quedaba en su recuadro con las barras de Kinox alrededor).
  const reflow = () => { layoutMusic(); setTimeout(layoutMusic, 200); setTimeout(layoutMusic, 600); };
  wc.on('enter-html-full-screen', () => {
    musicFull = true;
    try { musicView.setBorderRadius(0); } catch { /* ignore */ }
    reflow();
  });
  wc.on('leave-html-full-screen', () => {
    musicFull = false;
    try { musicView.setBorderRadius(26); } catch { /* ignore */ }
    reflow();
    // Con Esc la ventana sale, pero la página seguía creyéndose en pantalla
    // completa (y con el tamaño de toda la pantalla): se le pide salir también.
    wc.executeJavaScript('if (document.fullscreenElement) document.exitFullscreen().catch(function(){});', true).catch(() => {});
  });
  // Mientras suena, YouTube Music pide "¿salir de la página?" y Electron
  // cancelaba en silencio la navegación (p. ej. iniciar sesión). Se permite.
  wc.on('will-prevent-unload', (event) => event.preventDefault());
  wc.on('did-finish-load', () => wc.setZoomFactor(MUSIC_ZOOM));
  try { musicView.setBorderRadius(26); } catch { /* Electron sin esquinas redondeadas */ }
  windowRef.on('resize', () => { if (musicFull) layoutMusic(); });
  windowRef.contentView.addChildView(musicView);
  wc.loadURL(MUSIC_URL);
  return musicView;
}
/* Secciones de YouTube Music: [dato interno de su app, dirección normal]. */
const MUSIC_PAGES = {
  home: [{ browseEndpoint: { browseId: 'FEmusic_home' } }, MUSIC_URL],
  explore: [{ browseEndpoint: { browseId: 'FEmusic_explore' } }, MUSIC_URL + 'explore'],
  library: [{ browseEndpoint: { browseId: 'FEmusic_library_landing' } }, MUSIC_URL + 'library']
};
const MUSIC_NAV_JS = "(function(ep,url){var app=document.querySelector('ytmusic-app');if(app&&location.hostname==='music.youtube.com'){app.dispatchEvent(new CustomEvent('yt-navigate',{bubbles:true,composed:true,detail:{endpoint:ep}}));return 'spa';}location.href=url;return 'load';})";
/* Cambia de página dentro de YouTube Music sin recargar: recargar estaba
   bloqueado mientras sonaba una canción (la búsqueda "no hacía nada") y
   además cortaba la música. */
function musicNavigate(endpoint, url) {
  const wc = musicView && musicView.webContents;
  if (!wc || wc.isDestroyed()) return;
  wc.executeJavaScript(MUSIC_NAV_JS + '(' + JSON.stringify(endpoint) + ',' + JSON.stringify(url) + ')', true)
    .catch(() => wc.loadURL(url).catch(() => {}));
}

async function musicCommand(command, arg) {
  if (!windowRef) return false;
  if (command === 'downloads') return downloads?.open() || false;
  if (command === 'open') {
    setMusicRect(arg);
    ensureMusicView();
    musicShown = true;
    layoutMusic();
    return true;
  }
  if (command === 'layout') { setMusicRect(arg); layoutMusic(); return true; }
  if (command === 'search') {
    const q = typeof arg === 'string' ? arg.trim().slice(0, 200) : '';
    if (!q) return false;
    ensureMusicView();
    musicNavigate({ searchEndpoint: { query: q } }, MUSIC_URL + 'search?q=' + encodeURIComponent(q));
    musicView.webContents.focus();
    return true;
  }
  const wc = musicView && musicView.webContents;
  if (command === 'close') {
    // Solo se esconde: la música sigue (Kinox muestra su barra abajo y la
    // pausa cuando hace falta: radio, reproductor, botón X).
    musicShown = false;
    layoutMusic();
    windowRef.webContents.focus();
    return true;
  }
  if (!wc) return false;
  if (command === 'suggest') {
    /* Búsqueda predictiva: la vista de YouTube Music pide las sugerencias y
       dibuja la lista bajo el buscador de Kinox (left/width llegan en píxeles
       de la ventana; dentro de la vista hay que descontar el zoom). */
    const d = arg && typeof arg === 'object' ? arg : {};
    const n = (v) => Math.max(0, Math.min(20000, Number(v) || 0));
    wc.send('kinox-suggest', {
      q: typeof d.q === 'string' ? d.q.trim().slice(0, 120) : '',
      left: Math.round(n(d.left) / MUSIC_ZOOM), width: Math.round(n(d.width) / MUSIC_ZOOM)
    });
    return true;
  }
  if (command === 'suggest-select') { wc.send('kinox-suggest-select', Number(arg)); return true; }
  /* MisEstrellas: abre o cierra el panel con las canciones guardadas. */
  if (command === 'stars') { wc.send('kinox-stars', arg === 2 ? 1 : 0); return true; }
  if (command === 'pause') {
    return wc.executeJavaScript("(function(){var v=document.querySelector('video');if(v&&!v.paused){v.pause();return true;}return false;})()", true).catch(() => false);
  }
  if (command === 'back') { if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); return true; }
  if (command === 'mini') {
    // Ventanita: YouTube Music muestra solo el vídeo (sin esquinas redondeadas).
    const on = !!arg;
    try { musicView.setBorderRadius(on ? 0 : 26); } catch { /* ignore */ }
    wc.executeJavaScript("document.documentElement.classList.toggle('kinox-mini', " + on + ")", true).catch(() => {});
    return true;
  }
  if (command === 'control') {
    if (!['prev', 'toggle', 'next'].includes(arg)) return false;
    return wc.executeJavaScript(MUSIC_CONTROL_JS + '(' + JSON.stringify(arg) + ')', true).catch(() => false);
  }
  if (command === 'home') { musicNavigate(MUSIC_PAGES.home[0], MUSIC_PAGES.home[1]); return true; }
  if (command === 'go') {
    // Secciones de la barra de Kinox (sustituyen al menú lateral de YouTube Music).
    if (arg === 'signin') { wc.loadURL('https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26app%3Ddesktop%26next%3Dhttps%253A%252F%252Fmusic.youtube.com%252F').catch(() => {}); return true; }
    const page = MUSIC_PAGES[arg];
    if (!page) return false;
    musicNavigate(page[0], page[1]);
    return true;
  }
  if (command === 'state') {
    return { open: musicShown, url: wc.getURL(), title: wc.getTitle(), audible: wc.isCurrentlyAudible(), canGoBack: wc.navigationHistory.canGoBack() };
  }
  return false;
}

/* Ventanita propia (modo mini). El "imagen en imagen" de Chromium muestra
   "kinox://app" en su barra y no se puede cambiar; aquí la ventana principal
   se encoge a la esquina, queda siempre encima y su barra de Windows muestra
   el título del vídeo. El mismo <video> sigue, sin reconectar. Electron no
   permite quitar el borde con la ventana abierta: se conserva la barra de
   Windows (sirve para moverla) y su X / maximizar vuelven a ventana completa. */
const MAIN_TITLE = 'Kinox';
const MINI_W = 560;
const MINI_H = 315;
let miniSaved = null;
let miniSize = [MINI_W, MINI_H];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/* (En Linux con Wayland el sistema puede ignorar la posición y "siempre encima".) */
function placeMini() {
  if (!windowRef || !miniSaved) return;
  windowRef.setContentSize(miniSize[0], miniSize[1]);
  const area = screen.getDisplayMatching(windowRef.getBounds()).workArea;
  const b = windowRef.getBounds();
  windowRef.setPosition(Math.max(area.x, area.x + area.width - b.width - 24), Math.max(area.y, area.y + area.height - b.height - 24));
}
async function setMiniMode(on, title, width, height) {
  if (!windowRef) return false;
  if (on) {
    // Tamaño: el del vídeo (16:9) o el que pida la página (mini radio).
    miniSize = [width >= 280 && width <= 1200 ? Math.round(width) : MINI_W, height >= 100 && height <= 900 ? Math.round(height) : MINI_H];
    if (!miniSaved) {
      miniSaved = { bounds: windowRef.getNormalBounds(), maximized: windowRef.isMaximized(), fullscreen: windowRef.isFullScreen() };
      // Windows tarda en salir de maximizada / pantalla completa: si se cambia
      // el tamaño antes, ese paso lo pisa y la ventanita queda grande.
      if (miniSaved.fullscreen) { fullscreenRequested = false; windowRef.setFullScreen(false); await pause(350); }
      if (miniSaved.maximized) { windowRef.unmaximize(); await pause(250); }
    }
    windowRef.setMenuBarVisibility(false);
    windowRef.setMinimumSize(Math.min(miniSize[0], 360), Math.min(miniSize[1], 203) + 40);
    placeMini();
    windowRef.setAlwaysOnTop(true, 'floating');
    windowRef.setTitle(title || MAIN_TITLE);
    await pause(200);
    placeMini();
    return true;
  }
  if (!miniSaved) return false;
  const prev = miniSaved;
  miniSaved = null;
  windowRef.setAlwaysOnTop(false);
  if (windowRef.isMaximized()) windowRef.unmaximize();
  windowRef.setMenuBarVisibility(true);
  windowRef.setMinimumSize(960, 600);
  windowRef.setBounds(prev.bounds);
  if (prev.maximized) windowRef.maximize();
  if (prev.fullscreen) { fullscreenRequested = true; windowRef.setFullScreen(true); }
  windowRef.setTitle(MAIN_TITLE);
  windowRef.focus();
  return false;
}

/* Portable mode: when a "data" folder sits next to "Kinox.exe", the
   profile (favourites, history, preferences) lives there, so the whole folder
   can be copied to another PC or a USB stick. Otherwise %APPDATA% is used. */
const legacyUserData = path.join(app.getPath('appData'), 'KinoxDesktop');
/* Single-file portable exe (electron-builder): it unpacks to a temporary
   folder on every start and reports where the real .exe is. Keep the profile
   next to that .exe so it travels with it. Linux AppImage: igual, junto al
   archivo .AppImage (la app corre desde una carpeta temporal de solo lectura). */
const singleExeDir = process.env.PORTABLE_EXECUTABLE_DIR ||
  (process.platform === 'linux' && process.env.APPIMAGE ? path.dirname(process.env.APPIMAGE) : '');
const portableData = singleExeDir
  ? path.join(singleExeDir, 'Kinox - datos')
  : path.join(path.dirname(process.execPath), 'data');
if (singleExeDir) { try { fs.mkdirSync(portableData, { recursive: true }); } catch { /* read-only media */ } }
const isPortable = fs.existsSync(portableData) && fs.statSync(portableData).isDirectory();
if (isPortable) {
  /* First portable start: bring the existing profile along, without caches. */
  try {
    const fresh = !fs.existsSync(path.join(portableData, 'Local Storage'));
    if (fresh && fs.existsSync(legacyUserData)) {
      const skip = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Crashpad', 'blob_storage', 'Shared Dictionary']);
      fs.cpSync(legacyUserData, portableData, {
        recursive: true,
        filter: (src) => !skip.has(path.basename(src)) && !/^Singleton/.test(path.basename(src)) && path.basename(src) !== 'lockfile'
      });
    }
  } catch { /* the profile starts empty if it cannot be copied */ }
}
app.setPath('userData', isPortable ? portableData : legacyUserData);
// requestSingleInstanceLock runs before ready, when Electron has not yet
// created a fresh profile directory.
fs.mkdirSync(app.getPath('userData'), { recursive: true });

/* [FIX-ARRANQUE] Registro de arranque + aviso cuando ya hay otra copia abierta. */
function logArranque(msg) {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'arranque.log'), new Date().toISOString() + ' ' + msg + '\r\n'); } catch { /* sin log */ }
}
process.on('uncaughtExceptionMonitor', (e) => logArranque('uncaughtException: ' + ((e && e.stack) || e)));
process.on('unhandledRejection', (e) => logArranque('unhandledRejection: ' + ((e && e.stack) || e)));
logArranque('inicio v' + info.version + ' pid ' + process.pid + ' portableDir=' + singleExeDir);

if (!app.requestSingleInstanceLock()) {
  logArranque('ya hay otra instancia con el bloqueo; esta se cierra');
  app.whenReady().then(() => {
    dialog.showErrorBox('Kinox ya está abierto',
      'Hay otra copia en ejecución (puede estar oculta).\nCiérrala desde el Administrador de tareas (Kinox.exe) y vuelve a abrir el programa.');
    app.quit();
  }).catch(() => app.quit());
}
else {
  app.setName('Kinox');
  if (process.platform === 'win32') app.setAppUserModelId('Kinox.Desktop');
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.on('second-instance', () => {
    if (windowRef) { if (windowRef.isMinimized()) windowRef.restore(); windowRef.focus(); }
  });
  app.whenReady().then(start).catch((error) => {
    dialog.showErrorBox('No se pudo abrir Kinox', error.message);
    app.quit();
  });
}

/* Linux: el ffmpeg que viaja con la app (bin/ffmpeg). Si no se puede ejecutar
   donde está (USB sin permisos de ejecución), se copia a una carpeta que sí.
   Sin él, el del sistema (sudo apt install ffmpeg). */
function linuxFfmpeg() {
  const bundled = path.join(app.getAppPath(), 'bin', 'ffmpeg');
  if (!fs.existsSync(bundled)) return '/usr/bin/ffmpeg';
  try { fs.accessSync(bundled, fs.constants.X_OK); return bundled; } catch { /* copy below */ }
  const size = fs.statSync(bundled).size;
  for (const dir of [path.join(app.getPath('userData'), 'bin'), path.join(require('node:os').tmpdir(), 'kinox-desktop-bin')]) {
    const dest = path.join(dir, 'ffmpeg');
    try {
      let same = false;
      try { same = fs.statSync(dest).size === size; } catch { /* not copied yet */ }
      if (!same) { fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(bundled, dest); }
      fs.chmodSync(dest, 0o755);
      fs.accessSync(dest, fs.constants.X_OK);
      return dest;
    } catch { /* try the next folder */ }
  }
  return '/usr/bin/ffmpeg';
}

/* ---- Acceso por clave (Kinox) ---------------------------------------------
   Antes de abrir la app se comprueba la clave guardada contra tokens.json.
   Si no hay clave válida se muestra la ventana de acceso. */
let gateActive = false;
async function asegurarAcceso() {
  const dir = app.getPath('userData');
  const estado = await acceso.comprobarGuardada(dir);
  if (estado.ok) return true;
  return new Promise((resolve) => {
    let terminado = false;
    const win = new BrowserWindow({
      title: 'Kinox', width: 480, height: 800, resizable: false, maximizable: false, fullscreenable: false,
      autoHideMenuBar: true, backgroundColor: '#0a0611', icon: path.join(__dirname, 'icon.ico'),
      webPreferences: {
        preload: path.join(__dirname, 'acceso-preload.cjs'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true
      }
    });
    win.removeMenu();
    const esVentana = (event) => !win.isDestroyed() && event.sender === win.webContents;
    const fin = (ok) => {
      if (terminado) return; terminado = true;
      ipcMain.removeHandler('acceso:info'); ipcMain.removeHandler('acceso:validar');
      ipcMain.removeHandler('acceso:copiar'); ipcMain.removeHandler('acceso:listo');
      ipcMain.removeHandler('acceso:registro'); ipcMain.removeHandler('acceso:login'); ipcMain.removeHandler('acceso:recuperar');
      ipcMain.removeHandler('acceso:google'); ipcMain.removeHandler('acceso:google-cancelar');
      if (!win.isDestroyed()) win.destroy();
      resolve(ok);
    };
    ipcMain.handle('acceso:info', (event) => esVentana(event)
      ? { deviceId: acceso.idEquipo(), mensaje: acceso.MENSAJES[estado.motivo] || '', paso: acceso.pasoActual(dir) } : null);
    ipcMain.handle('acceso:validar', (event, clave) => esVentana(event) && typeof clave === 'string'
      ? acceso.activar(dir, clave) : { ok: false, error: 'No permitido' });
    const no = { ok: false, error: 'No permitido' };
    ipcMain.handle('acceso:registro', (event, datos) => esVentana(event) ? acceso.registrar(dir, datos) : no);
    ipcMain.handle('acceso:login', (event, datos) => esVentana(event) ? acceso.iniciarSesion(dir, datos) : no);
    ipcMain.handle('acceso:recuperar', (event, datos) => esVentana(event) ? acceso.recuperar(dir, datos) : no);
    ipcMain.handle('acceso:google', (event) => esVentana(event) ? acceso.googleEscritorio(dir, (u) => shell.openExternal(u)) : no);
    ipcMain.handle('acceso:google-cancelar', (event) => { if (esVentana(event)) acceso.googleCancelar(); return true; });
    ipcMain.handle('acceso:copiar', (event, texto) => { if (esVentana(event)) clipboard.writeText(String(texto).slice(0, 64)); return true; });
    ipcMain.handle('acceso:listo', (event) => { if (esVentana(event)) fin(true); return true; });
    win.on('closed', () => fin(false));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.loadFile(path.join(__dirname, 'acceso.html')).catch((e) => { logArranque('acceso.html: ' + e.message); fin(false); });
  });
}

async function start() {
  gateActive = true;
  const permitido = await asegurarAcceso();
  gateActive = false;
  if (!permitido) { app.quit(); return; }
  /* Mientras la app está abierta se vuelve a comprobar la clave: si la borras en el panel,
     la app se cierra en cuando mucho 1 minuto y al abrirla de nuevo pide clave. */
  acceso.vigilar(app.getPath('userData'), Number(process.env.KINOX_CHECK_MS) || 60000, (motivo) => {
    try {
      dialog.showMessageBoxSync({ type: 'warning', title: 'Kinox', buttons: ['Aceptar'],
        message: acceso.MENSAJES[motivo] || 'Tu acceso a Kinox ya no está activo.' });
    } catch { /* sin ventana */ }
    app.exit(0);
  });
  /* Herramientas (ffmpeg, yt-dlp, ffprobe): primero la carpeta "bin" que está junto al .exe, y si no
     existe la que viaja dentro de la app. Así el .exe portable puede ser pequeño y abrir rápido. */
  const binDir = (() => {
    const candidatas = [];
    if (process.env.PORTABLE_EXECUTABLE_DIR) candidatas.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'bin'));
    candidatas.push(path.join(path.dirname(process.execPath), 'bin'));
    candidatas.push(path.join(app.getAppPath(), 'bin'));
    return candidatas.find((d) => fs.existsSync(path.join(d, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'))) || candidatas[candidatas.length - 1];
  })();
  process.env.KINOX_BIN_DIR = binDir;
  logArranque('carpeta bin: ' + binDir);
  process.env.KINOX_FFMPEG_PATH = process.platform === 'win32'
    ? path.join(binDir, 'ffmpeg.exe')
    : (process.env.KINOX_FFMPEG_PATH || linuxFfmpeg());
  process.env.KINOX_DESKTOP_TRANSCODE = '1';

  const root = path.resolve(app.getAppPath(), 'ui');
  protocol.handle('kinox', (request) => {
    const url = new URL(request.url);
    if (url.hostname !== 'app') return new Response('Not found', { status: 404 });
    let file;
    try { file = path.resolve(root, '.' + decodeURIComponent(url.pathname || '/index.html')); }
    catch { return new Response('Bad path', { status: 400 }); }
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return new Response('Not found', { status: 404 });
    }
    return net.fetch(pathToFileURL(file).href);
  });

  // Mis listas keeps its saved lists in the user's profile.
  process.env.KINOX_DATA_DIR = app.getPath('userData');
  service = createService();
  // Before the window exists, so its first request already uses a saved account.
  try { await rememberAccount(service.account, safeStorage, app.getPath('userData')); }
  catch { /* the app starts signed out */ }
  const trusted = (event) => event.sender === windowRef?.webContents &&
    event.senderFrame?.url?.startsWith('kinox://app/');
  downloads = createDownloads({ app, ipcMain, dialog, shell,
    parent: () => windowRef, music: () => musicView });

  ipcMain.handle('desktop:service', (event, method, parameters) => {
    if (!trusted(event) || typeof method !== 'string' || !service.methods.includes(method)) {
      return { returnValue: false, errorText: 'Operación no permitida' };
    }
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
        JSON.stringify(parameters).length > 65536) parameters = {};
    // Background work waits behind the viewer's requests (same limit as the UI).
    return service.call(method, parameters, parameters.background === true ? 180000 : undefined);
  });
  // Mis listas: the user picks an .m3u file; the page never sends a path.
  ipcMain.handle('desktop:mylists-file', async (event, name) => {
    if (!trusted(event)) return { returnValue: false, errorText: 'Operación no permitida' };
    const picked = await dialog.showOpenDialog(windowRef, {
      title: 'Elegir una lista (M3U, M3U8 o JSON)',
      properties: ['openFile'],
      filters: [{ name: 'Listas (M3U, M3U8, JSON)', extensions: ['m3u', 'm3u8', 'json', 'txt'] }, { name: 'Todos los archivos', extensions: ['*'] }]
    });
    if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { returnValue: false, canceled: true };
    return service.myListsAddFile(picked.filePaths[0], typeof name === 'string' ? name.slice(0, 60) : '');
  });
  // Mis listas: "Sincronizar" imports every .m3u of a folder the user chose
  // once (choose=true opens the dialog again to change it).
  ipcMain.handle('desktop:mylists-sync', async (event, choose) => {
    if (!trusted(event)) return { returnValue: false, errorText: 'Operación no permitida' };
    let folder = service.myLists.syncFolder();
    if (choose || !folder || !fs.existsSync(folder)) {
      const suggested = [path.join(app.getPath('videos'), 'kinox', 'extraccion_spinoff'), app.getPath('videos'), app.getPath('documents')]
        .find((dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } });
      const picked = await dialog.showOpenDialog(windowRef, {
        title: 'Carpeta con tus listas M3U para sincronizar',
        defaultPath: folder && fs.existsSync(folder) ? folder : suggested,
        properties: ['openDirectory']
      });
      if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { returnValue: false, canceled: true };
      folder = picked.filePaths[0];
      service.myLists.setSyncFolder(folder);
    }
    return service.myLists.syncFromFolder(folder);
  });
  // Videoteca: the user picks a folder with their own videos.
  ipcMain.handle('desktop:videoteca-folder', async (event) => {
    if (!trusted(event)) return { returnValue: false, errorText: 'Operación no permitida' };
    const picked = await dialog.showOpenDialog(windowRef, {
      title: 'Carpeta con tus películas y series',
      defaultPath: app.getPath('videos'),
      properties: ['openDirectory']
    });
    if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) return { returnValue: false, canceled: true };
    return service.videotecaAddFolder(picked.filePaths[0]);
  });
  // Mis listas: YouTube channels open in their own window (YouTube does not
  // allow its player inside this app's page).
  ipcMain.handle('desktop:open-youtube', (event, url) => {
    if (!trusted(event) || typeof url !== 'string' || !service.myLists.isYoutube(url)) return false;
    const yt = new BrowserWindow({
      parent: windowRef, width: 1280, height: 760, minWidth: 640, minHeight: 400, autoHideMenuBar: true,
      backgroundColor: '#000000', title: 'YouTube · Kinox', icon: path.join(__dirname, 'icon.ico'),
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    yt.setMenuBarVisibility(false);
    yt.webContents.setWindowOpenHandler(({ url: next }) => {
      if (/^https:\/\//i.test(next)) shell.openExternal(next);
      return { action: 'deny' };
    });
    yt.loadURL(url);
    return true;
  });
  ipcMain.handle('desktop:fullscreen', (event) => {
    if (trusted(event)) toggleFullscreen();
  });
  /* Mi cuenta: datos de la cuenta Kinox de este equipo y cierre de su sesión (la clave se conserva). */
  ipcMain.handle('desktop:cuenta', (event) => {
    if (!trusted(event)) return null;
    const c = acceso.leerCuenta(app.getPath('userData'));
    return c ? { email: String(c.email || ''), nombre: String(c.nombre || ''), proveedor: String(c.proveedor || '') } : { email: '', nombre: '', proveedor: '' };
  });
  ipcMain.handle('desktop:cuenta-nombre', (event, nombre) => trusted(event)
    ? acceso.cambiarNombre(app.getPath('userData'), nombre) : { ok: false, error: 'No permitido' });
  /* Cerrar sesión sale de todo: cuenta y clave (al volver a abrir se pide la clave de nuevo). */
  ipcMain.handle('desktop:cuenta-salir', async (event) => {
    if (!trusted(event)) return false;
    await acceso.cerrarSesion(app.getPath('userData'));
    app.relaunch(); app.exit(0);
    return true;
  });
  ipcMain.handle('desktop:mini', (event, on, title, width, height) => trusted(event)
    ? setMiniMode(!!on, typeof title === 'string' ? title.slice(0, 200) : '', Number(width) || 0, Number(height) || 0) : false);
  ipcMain.handle('desktop:mini-title', (event, title) => {
    if (trusted(event) && miniSaved && windowRef) windowRef.setTitle((typeof title === 'string' && title.trim()) ? title.slice(0, 200) : MAIN_TITLE);
  });
  // Botón ⧉ de la barra de YouTube Music (music-preload.cjs): abrir la ventanita.
  ipcMain.on('desktop:music-mini', (event) => {
    if (musicView && event.sender === musicView.webContents) musicSend({ type: 'mini' });
  });
  // Búsqueda predictiva: lista de sugerencias (para el teclado) y clic en una.
  ipcMain.on('desktop:music-suggest-list', (event, data) => {
    if (!musicView || event.sender !== musicView.webContents || !data) return;
    musicSend({ type: 'suggest-list', q: String(data.q || '').slice(0, 120),
      items: Array.isArray(data.items) ? data.items.slice(0, 10).map((x) => String(x).slice(0, 120)) : [] });
  });
  ipcMain.on('desktop:music-suggest-pick', (event, q) => {
    if (musicView && event.sender === musicView.webContents && typeof q === 'string' && q.trim()) {
      musicSend({ type: 'suggest-pick', q: q.trim().slice(0, 120) });
    }
  });
  // MisEstrellas: reproducir una canción guardada (clic en el panel).
  ipcMain.on('desktop:music-star-play', (event, id) => {
    if (musicView && event.sender === musicView.webContents && typeof id === 'string' && /^[\w-]{11}$/.test(id)) {
      musicNavigate({ watchEndpoint: { videoId: id } }, MUSIC_URL + 'watch?v=' + id);
    }
  });
  ipcMain.handle('desktop:music', (event, command, arg) => trusted(event) && typeof command === 'string' ? musicCommand(command, arg) : false);
  ipcMain.handle('desktop:info', (event) => trusted(event) ? {
    version: info.version, platform: process.platform, arch: process.arch,
    independent: true, upstream: info.upstream.commit
  } : null);

  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'fullscreen'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen');

  windowRef = new BrowserWindow({
    title: 'Kinox', width: 1360, height: 840, minWidth: 960, minHeight: 600,
    backgroundColor: '#08090e', show: false,
    // Icono de Kinox en la ventana y la barra de tareas.
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      // Keep the decoder and playback timers active while the user minimizes
      // the window or switches to another app. Closing still shuts media down.
      backgroundThrottling: false,
      webSecurity: true, allowRunningInsecureContent: false
    }
  });
  windowRef.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  windowRef.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('kinox://app/')) event.preventDefault();
  });
  /* Al entrar se abre MAXIMIZADA (no en pantalla completa): conserva la barra de título con
     minimizar, maximizar/restaurar y cerrar, y se puede cambiar el tamaño con el ratón.
     F11 sigue alternando la pantalla completa. */
  const showMaximized = () => {
    if (!windowRef || windowRef.isDestroyed()) return;
    if (!windowRef.isMaximized()) windowRef.maximize();
    windowRef.show();
  };
  windowRef.once('ready-to-show', showMaximized);
  /* [FIX-ARRANQUE] Si la página no llega a pintar, la ventana quedaba invisible
     y el proceso seguía vivo bloqueando los siguientes arranques. */
  setTimeout(() => {
    if (windowRef && !windowRef.isDestroyed() && !windowRef.isVisible()) {
      logArranque('ready-to-show no llegó en 8 s; se muestra la ventana igualmente');
      showMaximized();
    }
  }, 8000);
  windowRef.webContents.on('did-fail-load', (_e, code, desc, url) => logArranque('did-fail-load ' + code + ' ' + desc + ' ' + url));
  windowRef.webContents.on('render-process-gone', (_e, d) => logArranque('render-process-gone ' + JSON.stringify(d)));
  windowRef.webContents.on('preload-error', (_e, file, err) => logArranque('preload-error ' + file + ' ' + ((err && err.stack) || err)));
  /* Al recargar la interfaz (Ver > Recargar, Ctrl+R) la página vuelve a
     empezar y ya no reserva el hueco de YouMusic, pero su vista seguía
     colocada encima de la pantalla de carga y de Destacados. Se esconde al
     empezar la recarga; la música sigue, y la página la vuelve a mostrar
     cuando se entra otra vez en YouMusic. */
  windowRef.webContents.on('did-start-navigation', (details) => {
    if (!details || !details.isMainFrame || details.isSameDocument) return;
    if (musicShown) { musicShown = false; musicFull = false; layoutMusic(); }
  });
  // Modo desarrollador (solo con KINOX_DEVTOOLS=1, ver Iniciar-Desktop-Dev.ps1):
  // abre las herramientas de desarrollo en una ventana aparte.
  if (process.env.KINOX_DEVTOOLS === '1') {
    windowRef.webContents.once('did-finish-load', () => windowRef.webContents.openDevTools({ mode: 'detach' }));
  }
  // En la ventanita, la X de Windows cierra el vídeo (no la app) y maximizar
  // vuelve a ventana completa.
  windowRef.on('close', (event) => {
    if (miniSaved && !quitting) { event.preventDefault(); action('mini-close'); }
  });
  windowRef.on('maximize', () => { if (miniSaved) action('mini-restore'); });
  // El título de la página no debe pisar el de la ventanita.
  windowRef.on('page-title-updated', (event) => { if (miniSaved) event.preventDefault(); });
  windowRef.on('closed', () => { windowRef = null; app.quit(); });

  const action = (name) => windowRef?.webContents.send('desktop:action', name);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Kinox', submenu: [
      { label: 'Inicio', accelerator: 'CmdOrCtrl+H', click: () => action('home') },
      { label: 'Buscar', accelerator: 'CmdOrCtrl+F', click: () => action('search') },
      { label: 'Historial', accelerator: 'CmdOrCtrl+J', click: () => action('history') },
      { label: 'Ajustes', click: () => action('settings') },
      { type: 'separator' },
      { label: 'Cerrar sesión', click: async () => {
        const r = dialog.showMessageBoxSync(windowRef, { type: 'question', title: 'Kinox', buttons: ['Cerrar sesión', 'Cancelar'],
          defaultId: 1, cancelId: 1, message: '¿Cerrar sesión de Kinox?', detail: 'Se cerrará tu cuenta y al volver a abrir la app se pedirá la clave de acceso otra vez.' });
        if (r !== 0) return;
        await acceso.cerrarSesion(app.getPath('userData'));
        app.relaunch(); app.exit(0);
      } },
      { label: 'Salir', accelerator: 'Alt+F4', role: 'quit' }
    ] },
    { label: 'Editar', submenu: [
      { role: 'undo', label: 'Deshacer' }, { role: 'redo', label: 'Rehacer' },
      { type: 'separator' }, { role: 'cut', label: 'Cortar' },
      { role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Pegar' },
      { role: 'selectAll', label: 'Seleccionar todo' }
    ] },
    { label: 'Ver', submenu: [
      { label: 'Pantalla completa', accelerator: 'F11', click: toggleFullscreen },
      // The floating window needs a user gesture; run it as one.
      { label: 'Ventana flotante', accelerator: 'CmdOrCtrl+P', click: () => {
        windowRef?.webContents.executeJavaScript('window.__kinox && window.__kinox.show("pip")', true).catch(() => {});
      } },
      { label: 'Volver', accelerator: 'Alt+Left', click: () => action('back') },
      { label: 'Recargar', accelerator: 'CmdOrCtrl+R', click: () => windowRef.reload() }
    ] },
    { label: 'Ayuda', submenu: [{ label: 'Acerca de esta versión', click: () => dialog.showMessageBox(windowRef, {
      type: 'info', title: 'Kinox', message: 'Kinox ' + info.version,
      detail: 'Aplicación de escritorio para Windows 11 x64 basada en software de código abierto (ver carpeta licenses).\n\nInicio de sesión disponible en Ajustes → Mi cuenta. Las compras no están implementadas. La disponibilidad del catálogo depende del servicio remoto.\n\nTeclado: flechas y Enter; Esc para volver; F11 para pantalla completa; Ctrl+P para la ventana flotante; Ctrl+J para el historial.'
    }) }] }
  ]));

  try {
    await windowRef.loadURL('kinox://app/index.html?screen=home');
  } catch (error) {
    // A user reload can replace the first navigation before its load completes.
    if (error.code !== 'ERR_ABORTED' && error.errno !== -3) throw error;
  }
}

app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  if (downloads?.active()) {
    event.preventDefault();
    downloads.close().finally(() => { try { service?.close(); } catch {} app.quit(); });
    return;
  }
  downloads?.close();
  try { service?.close(); } catch { /* shutdown continues */ }
});
app.on('window-all-closed', () => { if (!gateActive) app.quit(); });
