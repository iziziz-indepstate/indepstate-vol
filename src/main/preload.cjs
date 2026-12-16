const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('appBridge', {
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (state) => ipcRenderer.invoke('state:save', state),
  saveUiState: (uiState) => ipcRenderer.invoke('state:save-ui', uiState),
  appendHistoryPoint: (payload) => ipcRenderer.invoke('state:append-history-point', payload),
  saveRawSnapshot: (payload) => ipcRenderer.invoke('raw-snapshot:save', payload),
  saveSkewHistory: (payload) => ipcRenderer.invoke('skew-history:save', payload),
  loadSkewHistory: (params) => ipcRenderer.invoke('skew-history:load', params),
  saveAtmStraddleSnapshot: (payload) => ipcRenderer.invoke('atm-straddle-snapshot:save', payload),
  loadAtmStraddleSnapshots: (params) => ipcRenderer.invoke('atm-straddle-snapshot:load', params),
  loadLocalMarketSeries: (source) => ipcRenderer.invoke('market-data:load-local-series', source),
  getDailyMarketHistory: (params) => ipcRenderer.invoke('market-data:get-daily-history', params),
  getRealizedCorrelationInputs: (params) => ipcRenderer.invoke('market-data:get-realized-correlation-inputs', params),
  getCorrelationHarState: (params) => ipcRenderer.invoke('market-data:get-correlation-har-state', params),
  getVixResponse: (params) => ipcRenderer.invoke('market-data:get-vix-response', params),
  getVixeqDynamics: (params) => ipcRenderer.invoke('market-data:get-vixeq-dynamics', params),
  getBreadthNotes: (params) => ipcRenderer.invoke('market-data:get-breadth-notes', params),
  getSellOffExhaustion: (params) => ipcRenderer.invoke('market-data:get-sell-off-exhaustion', params),
  getTradingViewSnapshot: (params) => ipcRenderer.invoke('tradingview:get-snapshot', params),
  getTheBlockSnapshot: (params) => ipcRenderer.invoke('theblock:get-snapshot', params),
  getDataSourceSnapshot: (providerKey, params) => ipcRenderer.invoke(`${providerKey}:get-snapshot`, params),
  getTapeDumpRecorderSettings: () => ipcRenderer.invoke('tape-dump-recorder:get-settings'),
  saveTapeDumpRecorderSettings: (settings) => ipcRenderer.invoke('tape-dump-recorder:save-settings', settings),
  chooseTapeDumpRecorderDirectory: () => ipcRenderer.invoke('tape-dump-recorder:choose-directory'),
  syncDataSources: (payload) => ipcRenderer.invoke('datasource:sync-tabs', payload),
  runDataSourceCommand: (payload) => ipcRenderer.invoke('datasource:command', payload),
  getDataSourceLifecycleUi: () => ipcRenderer.invoke('datasource:lifecycle-ui'),
  updateDataSourceLifecycleSettings: (payload) => ipcRenderer.invoke('datasource:update-lifecycle-settings', payload),
  onDataSourceCommand: (callback) => {
    const listener = (_evt, message) => callback(message);
    ipcRenderer.on('datasource:command', listener);
    return () => ipcRenderer.removeListener('datasource:command', listener);
  },
  sendDataSourceCommandResult: (message) => ipcRenderer.send('datasource:command-result', message),
  onDataSourceConfigPatch: (callback) => {
    const listener = (_evt, message) => callback(message);
    ipcRenderer.on('datasource:config-patch', listener);
    return () => ipcRenderer.removeListener('datasource:config-patch', listener);
  },
  onDataSourceLifecycleUiUpdated: (callback) => {
    const listener = (_evt, message) => callback(message);
    ipcRenderer.on('datasource:lifecycle-ui-updated', listener);
    return () => ipcRenderer.removeListener('datasource:lifecycle-ui-updated', listener);
  },
  isProfilerEnabled: () => ipcRenderer.invoke('profiler:is-enabled'),
  exportProfilerEvents: (events) => ipcRenderer.invoke('profiler:export', events),
  onMcpRuntimeStateRequest: (callback) => {
    const listener = (_evt, message) => callback(message);
    ipcRenderer.on('mcp:runtime-state-request', listener);
    return () => ipcRenderer.removeListener('mcp:runtime-state-request', listener);
  },
  sendMcpRuntimeStateResponse: (message) => ipcRenderer.send('mcp:runtime-state-response', message)
});
