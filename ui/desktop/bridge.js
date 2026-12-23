(function () {
  'use strict';
  window.KINOX_DESKTOP = true;
  // A stable kinox://app origin keeps favourites and progress across launches.
  // The preload exposes only registered service calls, not Node or filesystem APIs.
  if (window.desktop) {
    window.PalmServiceBridge = function () { this.cancelled = false; };
    window.PalmServiceBridge.prototype.call = function (uri, body) {
      var self = this;
      var method = uri.replace(/\/$/, '').split('/').pop();
      var payload;
      try { payload = JSON.parse(body || '{}'); } catch (_) { payload = {}; }
      window.desktop.service(method, payload).then(function (result) {
        if (!self.cancelled && self.onservicecallback) self.onservicecallback(JSON.stringify(result));
      }).catch(function () {
        if (!self.cancelled && self.onservicecallback) self.onservicecallback(JSON.stringify({
          returnValue: false, errorText: 'No se pudo contactar con el servicio local de Windows'
        }));
      });
    };
    window.PalmServiceBridge.prototype.cancel = function () { this.cancelled = true; };
    window.desktop.onAction(function (action) {
      if (!window.__kinox) return;
      if (action === 'back') window.__kinox.key(27);
      else window.__kinox.show(action);
    });
  }
  // Default to Directo (normal), preserving a later user choice.
  try {
    if (!localStorage.getItem('kinox_global_playback_v1')) {
      localStorage.setItem('kinox_global_playback_v1', JSON.stringify({ streamMode: 'normal', screen: 0,
        audio: 0, subLang: 0, size: 0, style: 0, subtitle: true }));
    }
  } catch (_) { /* storage may be disabled by the host */ }
  document.addEventListener('DOMContentLoaded', function () {
    document.body.classList.add('desktop');
    var badge = document.createElement('div');
    badge.id = 'desktop-status';
    badge.textContent = 'Catálogo guardado · conectando con el servicio…';
    badge.hidden = !!document.getElementById('credit-status');
    document.body.appendChild(badge);
    var playback = document.createElement('div');
    playback.id = 'desktop-playback-message';
    playback.setAttribute('role', 'status');
    playback.setAttribute('aria-live', 'polite');
    playback.hidden = true;
    document.body.appendChild(playback);
    var guard = null;
    document.addEventListener('kinox:player-status', function (event) {
      var info = event.detail || {};
      var app = window.__kinox;
      var visible = info.mode === 'vod' && info.text && (!app || app.state.screen === 'detail' || app.state.screen === 'player');
      playback.hidden = !visible;
      playback.textContent = visible ? info.text : '';
      playback.classList.toggle('is-error', !!info.error);
      if (guard) { clearTimeout(guard); guard = null; }
      if (visible && !info.error && info.loading) {
        guard = setTimeout(function () {
          playback.hidden = false;
          playback.classList.add('is-error');
          var netNow = window.__kinoxNet;
          playback.textContent = netNow && !netNow.online
            ? 'Sin conexión a internet: el vídeo no puede cargar. Revisa tu wifi o el cable y pulsa Reintentar.'
            : 'El servidor tarda demasiado en entregar el vídeo (tu internet funciona). Pulsa Reintentar o prueba más tarde; Diagnóstico muestra el detalle.';
          document.dispatchEvent(new CustomEvent('kinox:playback-timeout'));
        }, 30000);
      }
    });
    document.addEventListener('playing', function (event) {
      if (event.target && event.target.id === 'player-video') {
        if (guard) { clearTimeout(guard); guard = null; }
        playback.hidden = true;
      }
    }, true);
    setInterval(function () {
      var app = window.__kinox;
      if (!app) return;
      if (app.state.screen !== 'player' && app.state.screen !== 'detail') playback.hidden = true;
      // The catalogue status lives in the home header, next to the brand,
      // so it never covers the posters.
      var status = document.getElementById('credit-status');
      var text, cls;
      var net = window.__kinoxNet;
      if (net && !net.online) { text = 'Sin internet · usando el catálogo guardado'; cls = 'is-bad'; }
      else if (app.portal && app.portal.error) { text = 'Catálogo guardado · el servidor no responde'; cls = 'is-bad'; }
      else if (app.portal && app.portal.lastSync) { text = 'Catálogo actualizado'; cls = 'is-ok'; }
      else { text = 'Conectando…'; cls = 'is-wait'; }
      badge.textContent = text;
      if (status) {
        badge.hidden = true;
        if (status.textContent !== text) status.textContent = text;
        status.className = 'credit-status ' + cls;
      } else {
        badge.hidden = app.state.screen !== 'home';
      }
    }, 1200);
  });
  /* ---- Rellenar la ventana (web y exe) ----
     La interfaz se dibuja en un lienzo de 1920x1080 que app.js escala sin deformar y centra;
     en una ventana más ancha que 16:9 (por ejemplo maximizada con barra de tareas) quedaban
     franjas a cada lado. Aquí se estira el lienzo para llenar toda la ventana. Si la proporción
     se aleja mucho de 16:9 (monitor ultrapanorámico) se deja el ajuste original, sin deformar. */
  (function () {
    var MAX_ESTIRADO = 1.35;
    var busy = false, obs = null;
    function rellenar() {
      var app = document.getElementById('app');
      if (!app || busy) return;
      var vw = window.innerWidth, vh = window.innerHeight;
      if (!vw || !vh) return;
      var sx = vw / 1920, sy = vh / 1080, r = sx / sy;
      if (r > MAX_ESTIRADO || r < 1 / MAX_ESTIRADO) return;
      busy = true;
      var t = 'scale(' + sx + ',' + sy + ')';
      app.style.left = '0px';
      app.style.top = '0px';
      app.style.webkitTransform = t;
      app.style.transform = t;
      if (obs) obs.takeRecords();
      busy = false;
    }
    function iniciar() {
      var app = document.getElementById('app');
      if (!app) return;
      obs = new MutationObserver(function () { if (!busy) rellenar(); });
      obs.observe(app, { attributes: true, attributeFilter: ['style'] });
      window.addEventListener('resize', function () { requestAnimationFrame(rellenar); }, false);
      document.addEventListener('fullscreenchange', function () { setTimeout(rellenar, 50); }, false);
      rellenar();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar);
    else iniciar();
  })();
})();
