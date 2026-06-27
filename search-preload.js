const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('kamiSearch', {
  searchNotes:      (fp, q, includeSubfolders) => ipcRenderer.invoke('notes:search', fp, q, includeSubfolders),
  request:          (channel, payload)         => ipcRenderer.invoke('search:relay', channel, payload),
  onFolderChanged:  (cb)                       => ipcRenderer.on('search:folder-changed', (_, fp) => cb(fp)),
  onInit:           (cb)                       => ipcRenderer.on('search:init', (_, q) => cb(q)),
})
