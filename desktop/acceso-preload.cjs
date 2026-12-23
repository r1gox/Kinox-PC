'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kinoxAcceso', {
  info: () => ipcRenderer.invoke('acceso:info'),
  validar: (clave) => ipcRenderer.invoke('acceso:validar', String(clave || '')),
  copiar: (texto) => ipcRenderer.invoke('acceso:copiar', String(texto || '')),
  registro: (datos) => ipcRenderer.invoke('acceso:registro', datos && typeof datos === 'object' ? datos : {}),
  login: (datos) => ipcRenderer.invoke('acceso:login', datos && typeof datos === 'object' ? datos : {}),
  google: () => ipcRenderer.invoke('acceso:google'),
  googleCancelar: () => ipcRenderer.invoke('acceso:google-cancelar'),
  recuperar: (datos) => ipcRenderer.invoke('acceso:recuperar', datos && typeof datos === 'object' ? datos : {}),
  listo: () => ipcRenderer.invoke('acceso:listo')
});
