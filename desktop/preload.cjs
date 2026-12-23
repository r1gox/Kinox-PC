'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  service: (method, parameters) => ipcRenderer.invoke('desktop:service', method, parameters),
  fullscreen: () => ipcRenderer.invoke('desktop:fullscreen'),
  /* Mi cuenta: la cuenta Kinox con la que se entró (correo y nombre) y cerrar su sesión. */
  cuenta: () => ipcRenderer.invoke('desktop:cuenta'),
  cuentaSalir: () => ipcRenderer.invoke('desktop:cuenta-salir'),
  cuentaNombre: (nombre) => ipcRenderer.invoke('desktop:cuenta-nombre', String(nombre == null ? '' : nombre)),
  /* Mis listas: abre el diálogo de Windows para elegir un archivo .m3u. */
  myListsAddFile: (name) => ipcRenderer.invoke('desktop:mylists-file', name ? String(name) : ''),
  /* Sincronizar con la carpeta elegida (choose: volver a elegirla). */
  myListsSync: (choose) => ipcRenderer.invoke('desktop:mylists-sync', !!choose),
  /* Videoteca: añadir una carpeta con tus películas y series. */
  videotecaAddFolder: () => ipcRenderer.invoke('desktop:videoteca-folder'),
  /* Canales de YouTube de una lista: en su propia ventana. */
  openYoutube: (url) => ipcRenderer.invoke('desktop:open-youtube', String(url || '')),
  info: () => ipcRenderer.invoke('desktop:info'),
  /* Ventanita propia: la ventana se encoge, queda encima y su barra de
     Windows muestra el título del vídeo (en vez de "kinox://app"). */
  /* size opcional {w, h}: la mini radio usa una ventanita más baja que la del vídeo. */
  miniMode: (on, title, size) => ipcRenderer.invoke('desktop:mini', !!on, title ? String(title) : '',
    size && Number(size.w) || 0, size && Number(size.h) || 0),
  miniTitle: (title) => ipcRenderer.invoke('desktop:mini-title', String(title || '')),
  miniNativeFrame: true,
  /* Música: YouTube Music en una vista aparte (solo Electron). */
  music: {
    /* rect {x, y, w, h}: hueco de la página donde va YouTube Music. */
    open: (rect) => ipcRenderer.invoke('desktop:music', 'open', rect || null),
    layout: (rect) => ipcRenderer.invoke('desktop:music', 'layout', rect || null),
    search: (q) => ipcRenderer.invoke('desktop:music', 'search', String(q || '')),
    close: () => ipcRenderer.invoke('desktop:music', 'close'),
    pause: () => ipcRenderer.invoke('desktop:music', 'pause'),
    back: () => ipcRenderer.invoke('desktop:music', 'back'),
    home: () => ipcRenderer.invoke('desktop:music', 'home'),
    /* page: 'home' | 'explore' | 'library' | 'signin' */
    go: (page) => ipcRenderer.invoke('desktop:music', 'go', String(page || '')),
    /* Ventanita: solo el vídeo de YouTube Music. */
    mini: (on) => ipcRenderer.invoke('desktop:music', 'mini', !!on),
    /* action: 'prev' | 'toggle' | 'next' */
    control: (action) => ipcRenderer.invoke('desktop:music', 'control', String(action || '')),
    state: () => ipcRenderer.invoke('desktop:music', 'state'),
    /* Búsqueda predictiva: { q, left, width } (q vacío = ocultar la lista). */
    suggest: (data) => ipcRenderer.invoke('desktop:music', 'suggest', data || null),
    suggestSelect: (index) => ipcRenderer.invoke('desktop:music', 'suggest-select', Number(index)),
    /* MisEstrellas: abre o cierra el panel de canciones guardadas. */
    /* which: 1 = MisEstrellas, 2 = misestrellas2 (cada botón abre su lista). */
    stars: (which) => ipcRenderer.invoke('desktop:music', 'stars', Number(which) === 2 ? 2 : 1),
    downloads: () => ipcRenderer.invoke('desktop:music', 'downloads'),
    onEvent: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('desktop:music', listener);
      return () => ipcRenderer.removeListener('desktop:music', listener);
    }
  },
  onAction: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('desktop:action', listener);
    return () => ipcRenderer.removeListener('desktop:action', listener);
  }
});
