const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (cb) => {
  const h = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('ls', {
  state: () => ipcRenderer.invoke('state'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  pickFolderDir: () => ipcRenderer.invoke('pick-folder'),
  pick: (kind) => ipcRenderer.invoke('pick', kind),
  send: (peerId, paths) => ipcRenderer.invoke('send', peerId, paths),
  sendMessage: (peerId, text) => ipcRenderer.invoke('send-message', peerId, text),
  respond: (id, accept) => ipcRenderer.send('respond', id, accept),
  cancel: (id) => ipcRenderer.send('cancel', id),
  reveal: (p) => ipcRenderer.send('reveal', p),
  openFolder: (p) => ipcRenderer.send('open-folder', p),
  clearHistory: () => ipcRenderer.send('clear-history'),
  pathsFromFiles: (files) => Array.from(files).map((f) => webUtils.getPathForFile(f)).filter(Boolean),
  onPeers: on('peers'),
  onTransfer: on('transfer'),
  onToast: on('toast'),
  onMessage: on('message'),
  onIncoming: on('incoming'),
  onIncomingCancelled: on('incoming-cancelled'),
});
