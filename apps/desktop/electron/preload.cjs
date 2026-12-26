/**
 * 本文件是 Electron 的 preload 脚本：在页面自己的 JS 跑起来之前，向渲染进程注入一份受限 API。
 *
 * 在应用中的位置：
 * - main.mjs 创建 BrowserWindow 时指定 preload: preload.cjs，并打开 contextIsolation + sandbox；
 * - UI 只能通过 window.kana.* 调用主进程，不能直接 require('fs') 或 ipcRenderer。
 *
 * 给 Go/Node 读者的概念：
 * - Electron 有两个世界：主进程（Node + 窗口管理）和渲染进程（Chromium 页面）。
 * - 默认情况下页面不应拥有 Node 能力。preload 是夹在中间的桥：它能用 ipcRenderer，
 *   再通过 contextBridge.exposeInMainWorld 把白名单函数挂到页面的 window 上。
 * - ipcRenderer.invoke(channel, value) 对应主进程 ipcMain.handle，返回 Promise。
 *   主进程 handle() 包装成 {ok, value} 或 {ok, error}，由 UI 侧再解开。
 * - ipcRenderer.on 用于主进程主动推送（进度）。返回的函数用来取消订阅，避免页面重复监听。
 * - 本文件必须是 .cjs：sandbox 下的 preload 按 CommonJS 加载，不能用 ESM 的 import。
 * - 这里不写业务校验。真正的权限检查、路径检查、revision 检查都在主进程。
 */

const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('kana', {
  // 渲染进程没有 process.platform 的完整 Node 环境时，仍需要知道当前是 Windows 还是 macOS，
  // 以便把「在文件管理器中显示」写成资源管理器或 Finder。
  platform: process.platform,
  copyClientGuide: () => ipcRenderer.invoke('guide:copy'),
  fileManager: process.platform === 'win32' ? '文件资源管理器' : 'Finder',

  // —— 项目库 ——
  // library:list：列出当前库里的项目和文件夹。
  library: () => ipcRenderer.invoke('library:list'),
  // library:action：新建/打开/重命名/移动/删除项目或文件夹，以及切换项目库根目录。
  project: value => ipcRenderer.invoke('library:action',value),

  // —— 当前工作区草稿 ——
  // workspace:load：读取主进程内存中的公开 state（不含密钥、不含本地绝对路径细节）。
  load: () => ipcRenderer.invoke('workspace:load'),
  acknowledgeRecovery: value => ipcRenderer.invoke('recovery:acknowledge', value),
  restoreGeneration: value => ipcRenderer.invoke('recovery:restore', value),
  // draft:save：带 revision 保存歌词草稿；版本不一致时主进程会拒绝。
  saveDraft: value => ipcRenderer.invoke('draft:save', value),
  // lyrics:import：弹出系统文件框，读入 txt 歌词。
  importText: () => ipcRenderer.invoke('lyrics:import'),
  // subtitles:import：导入 SRT/LRC/ASS，并写入时间轴。
  importSubtitles: () => ipcRenderer.invoke('subtitles:import'),

  // —— 本地模型 ——
  listModels: () => ipcRenderer.invoke('models:list'),
  installModel: value => ipcRenderer.invoke('models:install',value),

  // —— 歌词来源 ——
  searchLyrics: value => ipcRenderer.invoke('lyrics:search',value),
  fetchLyrics: value => ipcRenderer.invoke('lyrics:fetch',value),
  batchGenerate: value => ipcRenderer.invoke('library:batch-generate', value),

  // —— 模型配置与缓存 ——
  testProfile: value => ipcRenderer.invoke('profile:test',value),
  cacheInfo: () => ipcRenderer.invoke('cache:info'),
  clearCache: () => ipcRenderer.invoke('cache:clear'),

  // —— 视频导入与检测 ——
  // video:pick 只弹出选择框并记住路径；video:choose 才真正检测并写入项目。
  pickVideos: () => ipcRenderer.invoke('video:pick'),
  chooseVideo: () => ipcRenderer.invoke('video:choose'),
  inspectVideo: () => ipcRenderer.invoke('video:inspect'),
  relocateVideo: () => ipcRenderer.invoke('video:relocate'),
  importInstrumental: () => ipcRenderer.invoke('instrumental:import'),

  // —— 生成 ——
  checkGeneration: value => ipcRenderer.invoke('generation:preflight', value),
  startGeneration: value => ipcRenderer.invoke('generation:start', value),
  revealGeneration: value => ipcRenderer.invoke('generation:reveal', value),

  // —— 校对、预览媒体、导出 ——
  openReview: value => ipcRenderer.invoke('review:open', value),
  saveReview: value => ipcRenderer.invoke('review:save', value),
  alignMora: value => ipcRenderer.invoke('review:mora',value),
  checkReadings: value => ipcRenderer.invoke('review:check-readings',value),
  refineLine: value => ipcRenderer.invoke('review:refine',value),
  // review:media 返回 seiko-media:// token URL，而不是 file:// 路径。
  reviewMedia: value => ipcRenderer.invoke('review:media', value),
  exportReview: value => ipcRenderer.invoke('review:export', value),
  exportSidecar: value => ipcRenderer.invoke('review:export-sidecar', value),
  reviewLayout: value => ipcRenderer.invoke('review:layout', value),
  revealExport: () => ipcRenderer.invoke('review:reveal-export'),
  // 订阅生成阶段进度。handler 只收到公开的 generation 视图。
  onGeneration: handler => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('generation:progress', listener);
    return () => ipcRenderer.removeListener('generation:progress', listener);
  },

  // —— 云端/本地听写与文本模型 ——
  saveProfile: value => ipcRenderer.invoke('profile:save', value),
  generate: value => ipcRenderer.invoke('model:generate', value),
  transcribe: value => ipcRenderer.invoke('audio:transcribe', value),
  // job:cancel：中止当前 AbortController，进而杀掉 Python 进程组或取消 fetch。
  cancel: () => ipcRenderer.invoke('job:cancel'),
  exportText: value => ipcRenderer.invoke('lyrics:export', value),
  // 订阅通用任务进度 {message, ratio}。
  onProgress: handler => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('job:progress', listener);
    return () => ipcRenderer.removeListener('job:progress', listener);
  },
  // 窗口把未保存状态告诉主进程，AI 命令在 dirty 时会被拒绝。
  setDirty: value => ipcRenderer.invoke('workspace:dirty', value === true),
  onAgent: handler => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('agent:status', listener);
    return () => ipcRenderer.removeListener('agent:status', listener);
  },
  onAgentReload: handler => {
    const listener = (_event, value) => handler(value);
    ipcRenderer.on('agent:reload', listener);
    return () => ipcRenderer.removeListener('agent:reload', listener);
  },
});
