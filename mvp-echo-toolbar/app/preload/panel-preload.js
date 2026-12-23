// Preload of the live panel window. Runs sandboxed: only require('electron').
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('livePanel', {
  getState: () => ipcRenderer.invoke('live-panel:get-state'),
  action: (type) => ipcRenderer.invoke('live-panel:action', { type }),
  onState: (callback) => subscribe('live-panel:state', callback),
  onLevel: (callback) => subscribe('live-panel:level', callback),
});
