const { contextBridge, ipcRenderer, webUtils } = require('electron');
const invoke = channel => (...args) => ipcRenderer.invoke(`studio:${channel}`, ...args);
contextBridge.exposeInMainWorld('studio', {
  discover: invoke('discover'), deviceInfo: invoke('device-info'), otaStatus: invoke('ota-status'), otaBin: invoke('ota-bin'), otaPreview: invoke('ota-preview'), otaSend: invoke('ota-send'),
  libraryList: invoke('library-list'), libraryImport: invoke('library-import'), librarySelect: invoke('library-select'), libraryRemove: invoke('library-remove'),
  config: invoke('config'), ports: invoke('ports'), pick: invoke('pick'), manifest: invoke('manifest'),
  selectFirmware: (file, mode) => ipcRenderer.invoke('studio:select-file', webUtils.getPathForFile(file), mode),
  selectFirmwarePath: invoke('select-file'),
  identify: invoke('identify'), prepare: invoke('prepare'), flash: invoke('flash'), discardPlan: invoke('discard-plan'), export: invoke('export'), demo: invoke('demo'),
  flashDirect: invoke('flash-direct'),
  cancel: invoke('cancel'), saveLog: invoke('save-log'),
  copy: invoke('copy'), profiles: invoke('profiles'), saveProfile: invoke('save-profile'), deleteProfile: invoke('delete-profile'),
  importProfile: invoke('import-profile'), exportProfile: invoke('export-profile'),
  monitorStart: invoke('monitor-start'), monitorStop: invoke('monitor-stop'), monitorSend: invoke('monitor-send'),
  onSession(listener) { ipcRenderer.on('studio:session', (_event, message) => listener(message)); },
});
