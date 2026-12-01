const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('approval', Object.freeze({
  model: () => ipcRenderer.invoke('approval-model'),
  decide: accepted => { if (typeof accepted === 'boolean') ipcRenderer.send('approval-decision', accepted); },
}));
