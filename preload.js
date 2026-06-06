const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  openCSV:    ()                      => ipcRenderer.invoke('open-csv-dialog'),
  saveCSV:    (defaultName, content)  => ipcRenderer.invoke('save-csv-dialog', { defaultName, content }),
});
