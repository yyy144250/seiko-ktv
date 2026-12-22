const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('kana', {
  platform: process.platform,
  fileManager: process.platform === 'win32' ? '文件资源管理器' : 'Finder',
  library: () => ipcRenderer.invoke('library:list'),
  project: value => ipcRenderer.invoke('library:action',value),
  load: () => ipcRenderer.invoke('workspace:load'),
  saveDraft: value => ipcRenderer.invoke('draft:save', value),
  importText: () => ipcRenderer.invoke('lyrics:import'),
  importSubtitles: () => ipcRenderer.invoke('subtitles:import'),
  listModels: () => ipcRenderer.invoke('models:list'),
  installModel: value => ipcRenderer.invoke('models:install',value),
  searchLyrics: value => ipcRenderer.invoke('lyrics:search',value),
  fetchLyrics: value => ipcRenderer.invoke('lyrics:fetch',value),
  testProfile: value => ipcRenderer.invoke('profile:test',value),
  cacheInfo: () => ipcRenderer.invoke('cache:info'),
  clearCache: () => ipcRenderer.invoke('cache:clear'),
  pickVideos: () => ipcRenderer.invoke('video:pick'),
  chooseVideo: () => ipcRenderer.invoke('video:choose'),
  inspectVideo: () => ipcRenderer.invoke('video:inspect'),
  startGeneration: value => ipcRenderer.invoke('generation:start', value),
  revealGeneration: value => ipcRenderer.invoke('generation:reveal', value),
  openReview: value => ipcRenderer.invoke('review:open', value),
  saveReview: value => ipcRenderer.invoke('review:save', value),
  refineLine: value => ipcRenderer.invoke('review:refine',value),
  reviewMedia: value => ipcRenderer.invoke('review:media', value),
  exportReview: value => ipcRenderer.invoke('review:export', value),
  revealExport: () => ipcRenderer.invoke('review:reveal-export'),
  onGeneration: handler => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('generation:progress', listener);
    return () => ipcRenderer.removeListener('generation:progress', listener);
  },
  saveProfile: value => ipcRenderer.invoke('profile:save', value),
  generate: value => ipcRenderer.invoke('model:generate', value),
  transcribe: value => ipcRenderer.invoke('audio:transcribe', value),
  cancel: () => ipcRenderer.invoke('job:cancel'),
  exportText: value => ipcRenderer.invoke('lyrics:export', value),
  onProgress: handler => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('job:progress', listener);
    return () => ipcRenderer.removeListener('job:progress', listener);
  },
});
