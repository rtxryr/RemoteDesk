'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rd', {
  configGet: () => ipcRenderer.invoke('rd:config:get'),
  configSet: (patch) => ipcRenderer.invoke('rd:config:set', patch),
  cloudCall: (req) => ipcRenderer.invoke('rd:cloud:call', req),
  cloudAbort: (reqId) => ipcRenderer.invoke('rd:cloud:abort', reqId),
  cloudAbort: (reqId) => ipcRenderer.invoke('rd:cloud:abort', reqId),
  info: () => ipcRenderer.invoke('rd:info'),
  display: () => ipcRenderer.invoke('rd:display'),
  sources: () => ipcRenderer.invoke('rd:sources'),
  agentStart: () => ipcRenderer.invoke('rd:agent:start'),
  agentCmd: (cmd) => ipcRenderer.invoke('rd:agent:cmd', cmd),
  agentStop: () => ipcRenderer.invoke('rd:agent:stop'),
  focus: () => ipcRenderer.invoke('rd:focus'),
  log: (level, ...args) => ipcRenderer.invoke('rd:log', level, ...args),
  selftestDone: (result) => ipcRenderer.invoke('rd:selftest:done', result),
  readyToClose: () => ipcRenderer.send('rd:ready-to-close'),
  onAgentEvent: (cb) => {
    const fn = (_e, msg) => cb(msg);
    ipcRenderer.on('rd:agent:event', fn);
    return () => ipcRenderer.removeListener('rd:agent:event', fn);
  },
  onFrame: (cb) => ipcRenderer.on('rd:frame', (_e, bytes) => cb(bytes)),
  onLayout: (cb) => ipcRenderer.on('rd:layout', (_e, layout) => cb(layout)),
  onClosing: (cb) => ipcRenderer.on('rd:closing', () => cb()),
  winMinimize: () => ipcRenderer.invoke('rd:win:minimize'),
  winToggleMaximize: () => ipcRenderer.invoke('rd:win:toggleMaximize'),
  winClose: () => ipcRenderer.invoke('rd:win:close'),
  winFit: () => ipcRenderer.invoke('rd:win:fit'),
  winIsMaximized: () => ipcRenderer.invoke('rd:win:isMaximized'),
  displays: () => ipcRenderer.invoke('rd:displays'),
  floatingVisible: (v) => ipcRenderer.invoke('rd:floating:visible', v),
  downloadStatus: () => ipcRenderer.invoke('rd:download:status'),
  downloadStart: () => ipcRenderer.invoke('rd:download:start'),
  downloadPause: () => ipcRenderer.invoke('rd:download:pause'),
  downloadResume: () => ipcRenderer.invoke('rd:download:resume'),
  onDownloadStatus: (cb) => {
    const fn = (_e, st) => cb(st);
    ipcRenderer.on('rd:download:status', fn);
    return () => ipcRenderer.removeListener('rd:download:status', fn);
  },
  setControlled: (v) => ipcRenderer.invoke('rd:setControlled', v),
  floatDragStart: () => ipcRenderer.invoke('rd:float:dragStart'),
  floatDrag: (dx, dy) => ipcRenderer.invoke('rd:float:drag', dx, dy),
  floatDragEnd: () => ipcRenderer.invoke('rd:float:dragEnd'),
  floatClick: () => ipcRenderer.invoke('rd:float:click'),
  floatExpand: () => ipcRenderer.invoke('rd:float:expand'),
  onFloatState: (cb) => {
    const fn = (_e, st) => cb(st);
    ipcRenderer.on('rd:float:state', fn);
    return () => ipcRenderer.removeListener('rd:float:state', fn);
  },
});
