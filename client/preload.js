'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rd', {
  configGet: () => ipcRenderer.invoke('rd:config:get'),
  configSet: (patch) => ipcRenderer.invoke('rd:config:set', patch),
  cloudCall: (req) => ipcRenderer.invoke('rd:cloud:call', req),
  cloudAbort: (reqId) => ipcRenderer.invoke('rd:cloud:abort', reqId),
  info: () => ipcRenderer.invoke('rd:info'),
  display: () => ipcRenderer.invoke('rd:display'),
  sources: () => ipcRenderer.invoke('rd:sources'),
  preferCaptureDisplay: (id) => ipcRenderer.invoke('rd:capture:preferDisplay', id),
  setCaptureProtection: (on) => ipcRenderer.invoke('rd:capture:protect', on),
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
  lanDiscover: (opts) => ipcRenderer.invoke('rd:lan:discover', opts || {}),
  lanConnect: (opts) => ipcRenderer.invoke('rd:lan:connect', opts || {}),
  lanSend: (linkId, obj) => ipcRenderer.invoke('rd:lan:send', linkId, obj),
  lanPost: (linkId, obj) => ipcRenderer.send('rd:lan:post', linkId, obj),
  lanSendFrame: (bytes) => ipcRenderer.send('rd:lan:sendFrame', bytes),
  lanDecide: (linkId, decision) => ipcRenderer.invoke('rd:lan:decide', linkId, decision),
  lanClose: (linkId) => ipcRenderer.invoke('rd:lan:close', linkId),
  lanInfo: () => ipcRenderer.invoke('rd:lan:info'),
  lanActive: (v) => ipcRenderer.invoke('rd:lan:active', v),
  onLanIncoming: (cb) => {
    const fn = (_e, info) => cb(info);
    ipcRenderer.on('rd:lan:incoming', fn);
    return () => ipcRenderer.removeListener('rd:lan:incoming', fn);
  },
  onLanMessage: (cb) => {
    const fn = (_e, evt) => cb(evt);
    ipcRenderer.on('rd:lan:message', fn);
    return () => ipcRenderer.removeListener('rd:lan:message', fn);
  },
  onLanFrame: (cb) => {
    const fn = (_e, evt) => cb(evt);
    ipcRenderer.on('rd:lan:frame', fn);
    return () => ipcRenderer.removeListener('rd:lan:frame', fn);
  },
  onLanClosed: (cb) => {
    const fn = (_e, evt) => cb(evt);
    ipcRenderer.on('rd:lan:closed', fn);
    return () => ipcRenderer.removeListener('rd:lan:closed', fn);
  },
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
  setControlled: (v, info) => ipcRenderer.invoke('rd:setControlled', v, info || {}),
  floatDragStart: () => ipcRenderer.invoke('rd:float:dragStart'),
  floatDrag: (dx, dy) => ipcRenderer.invoke('rd:float:drag', dx, dy),
  floatDragEnd: () => ipcRenderer.invoke('rd:float:dragEnd'),
  floatClick: () => ipcRenderer.invoke('rd:float:click'),
  floatPanel: (open) => ipcRenderer.invoke('rd:float:panel', Boolean(open)),
  floatDisconnect: () => ipcRenderer.invoke('rd:float:disconnect'),
  onFloatDisconnect: (cb) => {
    const fn = (_e, info) => cb(info);
    ipcRenderer.on('rd:float:disconnect', fn);
    return () => ipcRenderer.removeListener('rd:float:disconnect', fn);
  },
  onFloatState: (cb) => {
    const fn = (_e, st) => cb(st);
    ipcRenderer.on('rd:float:state', fn);
    return () => ipcRenderer.removeListener('rd:float:state', fn);
  },
});
