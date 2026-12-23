/* Sustituye al preload de Electron en el modo navegador.  Solo ofrece lo que
   funciona en una pestaña; la interfaz oculta lo demás (YouMusic, ventanita,
   diálogos de archivos) porque comprueba cada función antes de usarla. */
(function () {
  'use strict';
  window.desktop = {
    service: function (method, parameters) {
      return fetch('/api/service', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: method, parameters: parameters || {} })
      }).then(function (r) { return r.json(); });
    },
    fullscreen: function () {
      var d = document;
      var p = d.fullscreenElement ? d.exitFullscreen() : d.documentElement.requestFullscreen();
      return Promise.resolve(p).catch(function () {}).then(function () { return { returnValue: true }; });
    },
    /* Mi cuenta: la cuenta Kinox con la que se entró y cerrar su sesión. */
    cuenta: function () { return fetch('/__acceso/cuenta', { cache: 'no-store' }).then(function (r) { return r.json(); }); },
    cuentaNombre: function (nombre) {
      return fetch('/__acceso/nombre', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nombre: nombre }) }).then(function (r) { return r.json(); });
    },
    cuentaSalir: function () {
      return fetch('/__acceso/salir', { method: 'POST' }).then(function () { location.reload(); return true; });
    },
    openYoutube: function (url) {
      if (url) window.open(String(url), '_blank', 'noopener');
      return Promise.resolve({ returnValue: true });
    },
    info: function () {
      return Promise.resolve({ version: 'modo navegador', platform: 'web', arch: '', independent: true, upstream: '' });
    },
    onAction: function () { return function () {}; }
  };
  /* ---- Pantalla completa al primer clic o tecla (el navegador exige un gesto del usuario) ----
     El ajuste a la ventana sin franjas laterales está en ui/desktop/bridge.js (común a web y exe). */
  var pedidoFs = false;
  function pantallaCompletaAlEntrar() {
    if (pedidoFs) return;
    pedidoFs = true;
    document.removeEventListener('pointerdown', pantallaCompletaAlEntrar, true);
    document.removeEventListener('keydown', pantallaCompletaAlEntrar, true);
    var el = document.documentElement;
    if (!document.fullscreenElement && el.requestFullscreen) {
      try { Promise.resolve(el.requestFullscreen()).catch(function () {}); } catch (e) { /* ignorar */ }
    }
  }
  document.addEventListener('pointerdown', pantallaCompletaAlEntrar, true);
  document.addEventListener('keydown', pantallaCompletaAlEntrar, true);
})();
