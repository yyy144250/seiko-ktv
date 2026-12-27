/**
 * 本文件是 seiko 桌面应用的 Electron 主进程入口。
 *
 * 在应用中的位置：
 * - 启动后创建唯一的 BrowserWindow，加载打包好的 UI（ui/index.html）；
 * - 通过 ipcMain.handle 承接 preload 暴露的 window.kana.* 调用；
 * - 负责项目库、草稿、视频检测、生成、校对、导出、模型配置，以及拉起本地 Python。
 *
 * 给 Go/Node 读者的概念：
 * - Electron 把 Chromium 窗口和 Node 主进程绑在一起。主进程能访问文件系统和子进程；
 *   页面（渲染进程）默认不能。两者用 IPC（进程间消息）通信，类似本机 RPC。
 * - ipcMain.handle(channel, fn) 对应渲染进程的 ipcRenderer.invoke，一问一答。
 *   webContents.send 是主进程主动推送（进度）。
 * - contextIsolation + sandbox + preload：页面只能调用白名单 API，不能 require('fs')。
 * - app.isPackaged 区分开发态与安装包。打包后代码和资源在 process.resourcesPath；
 *   开发态则用仓库根目录。用户数据目录也因此不同。
 * - safeStorage 用操作系统钥匙串加密 API key，密文才能写入 library.json。
 * - protocol.handle 注册自定义 scheme（这里是 seiko-media），让页面用 token URL 播本地媒体，
 *   而不把真实路径暴露给渲染进程。
 * - 本文件是 ESM（.mjs）。必须等模块求值完成，Electron 才会发 ready；
 *   因此不能在模块顶层 await app.whenReady()。
 */

import { app, clipboard, nativeImage, BrowserWindow, ipcMain, dialog, safeStorage, shell, Menu, protocol } from 'electron';
import { readFile, writeFile, mkdir, stat, copyFile } from 'node:fs/promises';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runPython as executePython } from './python-runner.mjs';
import { moraProposal, generateArtifacts, generationOptions, publicGeneration, hashFile, transcriptionCacheArgs } from './generation.mjs';
import {clientGuide} from './client-guide.mjs';
import {checkAudioReadings} from './reading-check.mjs';
import {installPreviewPermissions} from './preview-permissions.mjs';
import {generateBatch} from './batch-generation.mjs';
import {configureModels} from './model-store.mjs';
import {ensureLocalModels} from './model-download.mjs';
import {createGenerationPreflight} from './generation-preflight.mjs';
import { cleanText, lyricLines, validateProfile, publicProfile, textDigest } from './domain.mjs';
import { requestModel } from './model-client.mjs';
import {planRange, applyTimingProposal} from '../shared/review-anchors.mjs';
import { openReview, validateReview, requireExportable, requireCurrentGeneration, protectedReview, publishReview } from './review.mjs';
import { fileResponse } from './media-stream.mjs';
import { importedCuesFor, lyricDraft, parseSubtitles } from './subtitle-import.mjs';
import {writeWorkspace,temporaryCache} from './workspace-files.mjs';

import {initialize,checkLibrary,projectFolder,createSong,blank,readSong,saveSong,listSongs,listFolders,projectName,createFolder,renameFolder,moveSong,collectionPath,collectionOf} from './library.mjs';
import {attachVideos,songTitle} from './projects.mjs';
import {applyNativeRuntime} from './runtime.mjs';
import {SOFA_MODEL, canonicalAsrModel, isAsrModel} from '../shared/models.mjs';
import {trashName} from '../shared/platform.mjs';
import {recoverInterrupted, previousGenerationId, restoreGeneration} from './recovery.mjs';
import {chooseExportPath} from './export-dialog.mjs';
import {saveSidecar} from './export-files.mjs';
import {reviewToSrt} from '../shared/sidecar.mjs';
import {Studio, runStudioCommand} from './studio.mjs';
import {startControlServer, writeGuiLock} from './control.mjs';

// 自定义协议必须在 app ready 之前登记为特权 scheme，否则页面无法用 fetch / <video> 加载它。
// standard+secure：按普通 URL 解析；stream：支持媒体流；supportFetchAPI / corsEnabled：校对页才能请求。
protocol.registerSchemesAsPrivileged([{scheme:'seiko-media',privileges:{standard:true,secure:true,stream:true,supportFetchAPI:true,corsEnabled:true}}]);
// token -> {path, type}。URL 只带随机 token，主进程再映射到已授权文件。切换项目或重新授权时清空。
const mediaTokens = new Map();

const here = path.dirname(fileURLToPath(import.meta.url));
// 打包后资源在 process.resourcesPath；开发态从 electron/ 向上三级到仓库根。
const root = app.isPackaged ? process.resourcesPath : path.resolve(here, '../../..');
// 数据目录：环境变量优先；打包后放到系统 appData/seiko；开发态放到仓库 .local/desktop。
let storage = path.resolve(process.env.KANA_DESKTOP_DATA || (app.isPackaged?path.join(app.getPath('appData'),'seiko'):path.join(root, '.local/desktop')));
configureModels(root,{packaged:app.isPackaged,appData:app.getPath('appData')});
process.env.KANA_WORK_DIR=storage;
// 打包后把随 worker 分发的 native 工具 prepend 到 PATH；开发态接入仓库 .local/native 和 .local/bin。
if(app.isPackaged)process.env.PATH=path.join(root,'seiko-worker','_internal','native')+path.delimiter+process.env.PATH;
else applyNativeRuntime(root);
mkdirSync(storage, {recursive: true, mode: 0o700});
app.setPath('userData', storage);
const base=storage;
let config;
const uiUrl = pathToFileURL(path.join(here, '../ui/index.html')).href;
let window, state = {version: 1, revision: 0, title: '', text: '', source: 'paste', video: null, profiles: [], candidates: []};
// active：当前长任务（检测、生成、听写等），同时只允许一个。saving：串行化所有 persist。
// layout 只计算校对预览坐标，可以被新的排版或真正的处理任务替换，不挡住打开/保存校对。
let active = null, saving = Promise.resolve();
// uiDirty：窗口里有未保存修改时，拒绝 AI 命令，避免覆盖正在编辑的内容。
// agentBusy：命令行或 MCP 正在操作时的任务名，用来挡住窗口里的并行长任务。
let uiDirty = false, agentBusy = null, agentController = null, controlServer = null;
// 串行化「检查 active / 停掉旧排版 / 登记新任务」，避免两个请求同时看到空闲。
let taskGate = Promise.resolve(), agentFinished = Promise.resolve();

/**
 * 把内存 state 收成可以发给渲染进程的视图。
 * 去掉 songs / reviewHistory 等内部字段；视频只保留 id/name/metadata；
 * 配置走 publicProfile（不含密钥）；generation 去掉本地 directory；
 * 导出记录只保留文件名，不把用户选择的绝对路径回给页面。
 */
const publicState = () => ({...state, songs:undefined,  reviewHistory:undefined,
  video: state.video ? {id: state.video.id, name: state.video.name, metadata: state.video.metadata, missing: !existsSync(state.video.path)} : null,
  importedInstrumental: state.importedInstrumental ? {name: state.importedInstrumental.name, durationUs: state.importedInstrumental.durationUs, sha256: state.importedInstrumental.sha256} : null,
  profiles: state.profiles.map(publicProfile), generation: publicGeneration(state.generation,state),
  exportRecord: state.exportRecord ? {generationId:state.exportRecord.generationId,revision:state.exportRecord.revision,name:path.basename(state.exportRecord.path)} : null});

async function freezeSnapshot() {
  const review=structuredClone(requireExportable(state,{generationId:state.review.generationId,revision:state.review.revision,allowUnreviewed:true}));
  const generation=structuredClone(state.generation), video=structuredClone(state.video);
  const directory=path.join(storage,'exports',randomUUID());await mkdir(directory,{recursive:true});
  const snapshot={video,review,generation:{id:generation.id,lines:generation.lines},title:state.title};
  if(review.audio==='instrumental') {
    snapshot.instrumental=path.join(storage,'generations',generation.id,'stems/instrumental.wav');
    const report=JSON.parse(await readFile(path.join(storage,'generations',generation.id,'stems/report.json'),'utf8'));
    snapshot.instrumentalSha256=report.artifacts.find(a=>a.file==='instrumental.wav')?.sha256;
    if(!snapshot.instrumentalSha256)throw new Error('伴奏校验记录缺失，请重新生成');
  }
  const snapshotPath=path.join(directory,'snapshot.json');
  await writeFile(snapshotPath,JSON.stringify(snapshot,null,2),{mode:0o600});
  return {review,generation,video,directory,snapshotPath};
}

/**
 * 把当前项目写盘。配置里的 profiles 若已换成新数组，先原子写入 library.json。
 * 没有 projectId 说明还没打开项目，拒绝保存。
 */
async function persist() {
  if(!state.projectId)throw new Error('请先打开项目');
  if(config.profiles!==state.profiles){
    const next={...config,profiles:state.profiles};
    await writeWorkspace(base,next,'library');
    config=next;
  }
  await saveSong(storage,state);
}

/**
 * 在内存里改 state 并落盘。失败则回滚到进入前的快照。
 * 所有 transaction 排在 saving 这条 Promise 链上，避免两次保存交错写坏 JSON。
 * saving 自己吞掉错误，这样一次失败不会卡住后续保存。
 */
function transaction(fn) {
  const next = saving.then(async () => {
    const previous = structuredClone(state);
    try { const result = await fn(); await persist(); return result; }
    catch (e) { state = previous; throw e; }
  });
  saving = next.catch(() => {});
  return next;
}

/**
 * 注册一个 IPC handler。
 * 输入：channel 名、业务函数 fn(value)。
 * 输出：统一包装成 {ok:true, value} 或 {ok:false, error}，避免把异常栈抛到渲染进程。
 *
 * 为什么检查 sender / mainFrame / url：
 * - 只接受本窗口、主 frame、且 URL 必须是本地 ui/index.html。
 * - 防止其它页面、iframe 或被导航走的文档调用主进程能力。
 */
const AGENT_READONLY = new Set(['guide:copy', 'workspace:load', 'workspace:dirty', 'library:list', 'job:cancel', 'review:media', 'generation:reveal', 'review:reveal-export', 'cache:info']);
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, value) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== uiUrl) throw new Error('非法窗口请求');
    try {
      if (agentBusy && !AGENT_READONLY.has(channel)) throw new Error('正在' + agentBusy + '，请稍候');
      return {ok: true, value: await fn(value)};
    }
    catch (error) {
      const message = error.code === 'ENOSPC' ? '磁盘空间不足，请释放空间后重试'
        : error.name === 'AbortError' ? '已取消当前任务' : error.message;
      return {ok: false, error: message || '操作失败'};
    }
  });
}

/** 向 UI 推送任务进度。窗口已销毁则忽略。ratio 为 0–1，未知时传 null。 */
function progress(message, ratio=null) { if (window && !window.isDestroyed()) window.webContents.send('job:progress', {message, ratio}); }

/**
 * 主进程内对 python-runner 的薄封装。默认使用当前 active 任务的 AbortSignal。
 * 输入/输出与 executePython 相同：成功返回 stdout 字符串。
 */
async function runPython(script, args, signal = active.controller.signal, options) {
  return executePython(root, script, args, signal, {onProgress:update=>progress(update.message),...options});
}

/** 把当前任务名称写进拒绝文案，避免只剩「请等待当前任务完成」。 */
function busyMessage(fallback='请等待当前任务完成') {
  return active?.label ? `正在${active.label}，请稍候` : fallback;
}

/** 预览排版不算挡住校对的任务；生成、导出、检测等才会挡住。 */
function blockingTask() {
  return active && active.kind !== 'layout' ? active : null;
}

/** 串行执行启动检查，保证同一时刻只有一个调用在改 active。 */
async function withTaskGate(fn) {
  const previous = taskGate;
  let release;
  taskGate = new Promise(resolve => { release = resolve; });
  await previous;
  try { return await fn(); }
  finally { release(); }
}

/**
 * 若当前只是预览排版，先 abort 并等它收尾。
 * 排版用的是冻结快照，停掉后不会改校对稿。
 */
async function stopLayoutIfNeeded() {
  if (active?.kind !== 'layout') return;
  const job = active;
  job.controller.abort();
  await job.finished;
}

/**
 * 给选文件、导入字幕这类不走 task() 的入口用。
 * 排版可以让路；其它长任务仍拒绝。
 */
async function ensureIdle(fallback='请先完成或取消正在运行的任务') {
  await withTaskGate(async () => {
    if (agentBusy) throw new Error('正在' + agentBusy + '，请稍候');
    await stopLayoutIfNeeded();
    if (active) throw new Error(busyMessage(fallback));
  });
}

/**
 * 保证全局只有一个长任务。
 * 输入：fn(signal)，以及可选的 kind/label。kind==='layout' 表示预览排版。
 * 输出：fn 的返回值。
 * 已有排版时先停掉再启动；已有其它任务时拒绝，并说出正在做什么。
 * 结束时仅在 active 仍是自己时清空，避免被替换的旧任务把新任务清掉。
 * finished 供退出流程等待 Python 进程组被收掉。
 */
async function task(fn, meta = {}) {
  const job = await withTaskGate(async () => {
    if (agentBusy) throw new Error('正在' + agentBusy + '，请稍候');
    await stopLayoutIfNeeded();
    if (active) throw new Error(busyMessage('请等待当前任务完成或取消'));
    let finish;
    const next = {
      controller: new AbortController(),
      finished: new Promise(resolve => { finish = resolve; }),
      finish,
      kind: meta.kind || 'job',
      label: meta.label || '处理当前任务',
    };
    active = next;
    return next;
  });
  try { return await fn(job.controller.signal); }
  finally {
    if (active === job) active = null;
    progress('');
    job.finish();
  }
}

/**
 * 用系统钥匙串解密配置里的 API key。
 * 输入：profile（secret 为 base64 密文）。输出：明文；没有 secret 则空字符串。
 * 钥匙串不可用时拒绝，避免在无法解密时误当成「没有密钥」。
 */
async function secret(profile) {
  if (!profile.secret) return '';
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('系统钥匙串不可用');
  return (await safeStorage.decryptStringAsync(Buffer.from(profile.secret, 'base64'))).result;
}

/**
 * 把模型/网站/听写得到的歌词存成候选，不直接覆盖用户草稿。
 * 最多保留最近 10 条。baseDigest 记录生成时候选所基于的正文，便于 UI 判断是否过期。
 */
async function candidate(text, source, baseText, details) {
  const result = {id: randomUUID(), text, source, baseDigest: textDigest(baseText), createdAt: new Date().toISOString(), details};
  await transaction(() => { state.candidates = [...state.candidates.slice(-9), result]; });
  return result;
}

// Electron must finish evaluating the ES module before emitting ready.
// Do not await app.whenReady() at module scope: that blocks startup.
// 模块顶层若 await whenReady，会卡住 Electron 的启动握手，窗口永远出不来。

/**
 * macOS 开发态设置 Dock 图标。打包后的 .icns 由应用包自己提供，这里只处理 PNG。
 * nativeImage 不能加载 .icns，所以开发态用 resources/macos/seiko.png。
 */
function applyAppIcon() {
  if (process.platform !== 'darwin' || !app.dock) return;
  // nativeImage only loads PNG/JPEG. The .icns file is for the packaged app bundle.
  const iconPath = app.isPackaged ? path.join(process.resourcesPath, 'seiko.png') : path.join(root, 'resources/macos/seiko.png');
  const image = nativeImage.createFromPath(iconPath);
  if (!image.isEmpty()) app.dock.setIcon(image);
}

/**
 * 主流程：ready 之后建窗口、注册协议与全部 IPC，最后 loadURL。
 * 启动失败由文件末尾的 catch 记日志并 app.exit(1)。
 */
async function main() {
await app.whenReady();
app.setName('seiko');
applyAppIcon();
// seiko-media://asset/<token>：hostname 必须是 asset，且不能带 query/hash，防止拼接出意外路径。
protocol.handle('seiko-media', async request => {
  const url=new URL(request.url);
  const file=url.hostname==='asset' && !url.search && !url.hash ? mediaTokens.get(url.pathname.slice(1)) : null;
  if(!file)return new Response(null,{status:404});
  try { return await fileResponse(file,request); } catch { return new Response(null,{status:404}); }
});
// Preserve the historical Electron app identity for existing safeStorage keys.
// 应用菜单和 userData 身份会影响钥匙串里已保存的密钥条目，不能随意改名。
Menu.setApplicationMenu(Menu.buildFromTemplate([{label: 'seiko', submenu: [{label: '退出 seiko', role: 'quit'}]}, {label: '编辑', submenu: [{role: 'undo'}, {role: 'redo'}, {type: 'separator'}, {role: 'cut'}, {role: 'copy'}, {role: 'paste'}, {role: 'selectAll'}]}, {label: '窗口', submenu: [{role: 'minimize'}, {role: 'close'}]}]));
try {
  config=await initialize(base);
  state.profiles=config.profiles;
  await writeGuiLock(base);
} catch(e){
  dialog.showErrorBox('项目库无法读取',e.message);
  app.exit(1);return;
}
window = new BrowserWindow({width: 1260, height: 860, minWidth: 950, minHeight: 660,
  title: 'seiko', backgroundColor: '#f7f8fa', icon: path.join(root, 'resources/macos/seiko.png'),
  webPreferences: {preload: path.join(here, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true}});
// 禁止弹窗和外部导航，仅放行本地主页面的全屏请求。
window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
window.webContents.on('will-navigate', (event, url) => { if (url !== uiUrl) event.preventDefault(); });
installPreviewPermissions(window.webContents, uiUrl);
// 页面若因未保存修改拦截关闭，弹出确认框。选「关闭并放弃」才真正允许 unload。
window.webContents.on('will-prevent-unload', event => {
  const answer = dialog.showMessageBoxSync(window, {type: 'question', buttons: ['返回工作区', '关闭并放弃未保存修改'],
    defaultId: 0, cancelId: 0, message: '有未保存的修改或正在运行的任务', detail: '返回工作区可保存草稿或取消任务。'});
  if (answer === 1) event.preventDefault();
});

// —— IPC：workspace:load ——
// 返回当前公开 state。UI 启动或重新载入时调用。无输入。
// The renderer can only copy the bundled manual, never read the system clipboard.
handle('guide:copy', () => { clipboard.writeText(clientGuide()); return true; });
handle('workspace:load', publicState);
handle('recovery:acknowledge', input => transaction(()=>{
  if (blockingTask() || !input.projectId || input.projectId !== state.projectId) throw new Error('请先打开当前项目并等待任务完成');
  delete state.recoveredFromBackup;
  return true;
}));
handle('recovery:restore', input => task(async signal => {
  if (uiDirty || !input.projectId || input.projectId !== state.projectId) throw new Error('请先保存当前修改，再恢复上一版');
  const restored = await transaction(async ()=>{
    await restoreGeneration(state, storage, input.generationId, signal);
    return publicState();
  });
  mediaTokens.clear();
  return restored;
}, {label:'恢复上一版生成结果'}));
handle('workspace:dirty', value => { uiDirty = value === true; return true; });

// —— IPC：library:list ——
// 等待未完成的保存，确认库标记仍在，再列出项目卡片和分组文件夹。
handle('library:list',async()=>{
  await saving;
  await checkLibrary(config.root);
  return {root:config.root,items:await listSongs(config.root),folders:await listFolders(config.root)};
});

// —— IPC：library:action ——
// 项目库的全部变更都走这一条，input.action 区分具体操作。整段包在 task 里，避免和生成/检测并行改磁盘。
handle('library:action',input=>task(async()=>{
  await saving;
  const {action,id,name}=input;
  // choose：弹出目录选择；default：回到数据根下的 Projects。切换后清空 mediaTokens。
  if(action==='choose'||action==='default'){
    let target=path.join(base,'Projects');
    if(action==='choose'){
      const selected=await dialog.showOpenDialog(window,{title:'选择空文件夹或已有项目库',properties:['openDirectory','createDirectory']});
      if(selected.canceled)return;
      target=selected.filePaths[0];
    }
    try{await checkLibrary(target,action==='choose');}
    catch{throw new Error('请选择可写的空文件夹，或已有的 seiko 项目库');}
    const next={...config,root:target};
    await writeWorkspace(base,next,'library');
    config=next;
    mediaTokens.clear();
    return;
  }
  const root=config.root;
  await checkLibrary(root);
  // reveal：在 Finder / 资源管理器中显示项目、分组或库根。
  if(action==='reveal'){
    const error=await shell.openPath(id?await projectFolder(root,id):input.folder?await collectionPath(root,input.folder):root);
    if(error)throw new Error(error);
    return;
  }
  if(action==='newFolder'){
    await createFolder(root,name);
    return;
  }
  if(action==='renameFolder'){
    await renameFolder(root,input.folder,name);
    return;
  }
  // 删除分组：移到系统废纸篓，而不是直接 rm。库根不可删。
  if(action==='trashFolder'){
    const folder=await collectionPath(root,input.folder);
    if(folder===root)throw new Error('不能删除项目库根目录');
    const songs=(await listSongs(root)).filter(item=>item.folder===input.folder);
    const answer=await dialog.showMessageBox(window,{type:'warning',buttons:['取消','移到'+trashName(process.platform)],defaultId:0,cancelId:0,
      message:'将文件夹「'+input.folder+'」移到'+trashName(process.platform)+'？',
      detail:songs.length?'其中的 '+songs.length+' 个项目也会一起移入'+trashName(process.platform)+'。文件夹外的原视频和成片不受影响。':'空文件夹会移入'+trashName(process.platform)+'。'});
    if(answer.response===1)await shell.trashItem(folder);
    return;
  }
  if(action==='move'){
    await moveSong(root,id,input.folder??null);
    if(state.projectId===id)storage=await projectFolder(root,id);
    return;
  }
  if(action==='trash'){
    const song=await readSong(root,id);
    const answer=await dialog.showMessageBox(window,{type:'warning',buttons:['取消','移到'+trashName(process.platform)],defaultId:0,cancelId:0,
      message:'将「'+song.projectName+'」移到'+trashName(process.platform)+'？',detail:'整个项目文件夹及其中的文件都会移入'+trashName(process.platform)+'。文件夹外的原视频和成片不受影响。'});
    if(answer.response===1)await shell.trashItem(await projectFolder(root,id));
    return;
  }
  if(action==='rename'){
    const song=await readSong(root,id);
    await saveSong(await projectFolder(root,id),{...song,projectName:projectName(name)});
    return;
  }
  // 复制项目：带上封面、generations、exports；导出记录清空，避免新项目指向旧成片路径。
  if(action==='copy'){
    const song=await readSong(root,id);
    const source=await projectFolder(root,id);
    await createSong(root,{...song,exportRecord:null},name,source,false,collectionOf(root,source));
    return;
  }
  if(!['new','open'].includes(action))throw new Error('未知项目操作');
  const key=action==='new'?await createSong(root,blank(),name,undefined,false,input.folder??null):id;
  const song=await readSong(root,key);
  if(song.generation?.status==='running')throw new Error('其他进程正在生成此项目，请稍后再打开');
  storage=await projectFolder(root,key);
  state={...song,profiles:config.profiles};
  mediaTokens.clear();
}), {label:'处理项目'});

/**
 * 为项目生成封面 JPEG。失败只忽略：没有系统预览不应阻止导入视频。
 */
async function thumbnail(folder,video){
  try{
    const image=await nativeImage.createThumbnailFromPath(video.path,{width:480,height:270});
    await writeFile(path.join(folder,'cover.jpg'),image.toJPEG(78));
  }catch{/* A missing Quick Look preview must not prevent import. */}
}

// —— IPC：cache:info / cache:clear ——
// 只统计/清理当前项目的 jobs、sources、refinements。清理前弹出确认。
handle('cache:info',()=>temporaryCache(storage));
handle('cache:clear',()=>task(async()=>{
  const info=await temporaryCache(storage);
  const answer=await dialog.showMessageBox(window,{type:'question',buttons:['保留','清理临时缓存'],defaultId:0,cancelId:0,message:`清理 ${(info.bytes/1024**2).toFixed(1)} MB 临时缓存？`,detail:'保留歌词、校对、生成音轨、导出视频与模型。清理已完成听写的中间音频、网站页面和局部对齐临时文件。'});
  return answer.response===1?temporaryCache(storage,true):{...info,cleared:false};
}), {label:'清理临时缓存'});

// —— IPC：models:list / models:install ——
async function confirmModels(missing) {
  const total=missing.reduce((sum,item)=>sum+item.mb,0);
  const size=total>=1024?(total/1024).toFixed(1)+' GB':total+' MB';
  const answer=await dialog.showMessageBox(window,{
    type:'question',buttons:['下载并继续','取消'],defaultId:0,cancelId:1,
    message:'本次需要下载 '+missing.length+' 个模型，约 '+size,
    detail:missing.map(m=>m.name).join('、')+'。仅下载缺少的模型，不上传歌词或视频。完成后自动继续本次任务。',
  });
  return answer.response===0;
}

function ensureModels(ids,signal,confirm=confirmModels) {
  return ensureLocalModels(ids,{signal,run:runPython,confirm,progress});
}

async function modelList(signal) {
  return JSON.parse(await runPython('manage_models.py',['list'],signal));
}
handle('models:list', ()=>task(modelList, {label:'读取模型列表'}));
handle('models:install', input=>task(async signal=>{
  await ensureModels([input.id],signal,null);
  return modelList(signal);
}, {label:'安装模型'}));

// —— IPC：draft:save ——
// revision 必须等于当前 state.revision，这是乐观锁：防止过期页面覆盖新草稿。
// 保存成功后 revision+1。若导入字幕的正文已被改掉，丢弃 importedSubtitles。
handle('draft:save', input => transaction(() => {
  if (input.revision !== state.revision) throw new Error('工作区已更新，请重新载入后再保存');
  delete state.recoveredFromBackup;
  state.title = cleanText(input.title, 300);
  state.source = ['paste', 'model', 'asr','website'].includes(input.source) ? input.source : 'paste';
  Object.assign(state,lyricDraft(input.text,state.source,state.video,state.importedSubtitles));
  state.revision += 1;
  return publicState();
}));

// —— IPC：lyrics:import ——
// 系统文件框选 txt。超过 400000 字节拒绝。取消返回 null。不自动写入 state，由 UI 再 save。
handle('lyrics:import', async () => {
  const result = await dialog.showOpenDialog(window, {properties: ['openFile'], filters: [{name: '歌词文本', extensions: ['txt']} ]});
  if (result.canceled) return null;
  if ((await stat(result.filePaths[0])).size > 400000) throw new Error('歌词文件过大');
  return cleanText(await readFile(result.filePaths[0], 'utf8'));
});

// —— IPC：subtitles:import ——
// 必须已检测视频。预览排版会先让路；其它长任务仍拒绝。解析成功后写入 importedSubtitles，并把正文换成字幕文本。
handle('subtitles:import', async () => {
  if(!state.video?.metadata)throw new Error('请先检测视频');
  await ensureIdle('请先检测视频并等待当前任务完成');
  const selected=await dialog.showOpenDialog(window,{properties:['openFile'],filters:[{name:'时间轴字幕',extensions:['srt','lrc','ass']}]});
  if(selected.canceled)return null;
  if((await stat(selected.filePaths[0])).size>400000)throw new Error('字幕文件过大');
  const parsed=parseSubtitles(await readFile(selected.filePaths[0],'utf8'),path.extname(selected.filePaths[0]).toLowerCase(),state.video.metadata.durationUs);
  return transaction(()=>{state.importedSubtitles={...parsed,videoId:state.video.id};state.text=parsed.text;state.source='paste';state.revision+=1;return publicState();});
});

// video:pick 只记下用户选中的路径，真正检测在 video:choose。这样 UI 可以先展示文件名再确认导入。
let pendingVideos=null;
// —— IPC：video:pick / video:choose / video:inspect ——
handle('video:pick', async () => {
  await ensureIdle();
  const empty=!state.video&&!state.title&&!state.text;
  const result = await dialog.showOpenDialog(window, {
    properties: empty ? ['openFile','multiSelections'] : ['openFile'],
    filters: [{name:'视频', extensions:['mp4','mov','m4v']}]
  });
  if (result.canceled || !result.filePaths.length) { pendingVideos=null; return null; }
  pendingVideos=result.filePaths;
  return result.filePaths.map(file=>path.basename(file));
});
handle('video:choose', async () => {
  const files=pendingVideos;
  pendingVideos=null;
  if (!files?.length) throw new Error('请先选择视频');
  return task(async signal => {
    const videos=[];
    for(const file of files){
      const index=videos.length;
      progress('正在检测 '+path.basename(file)+'（'+(index+1)+' / '+files.length+'）', index/files.length);
      const metadata=JSON.parse(await runPython('inspect_media.py',[file],signal,{onProgress:update=>{
        const ratio=typeof update.ratio==='number'?update.ratio:0;
        progress((update.message||'正在检测素材')+' · '+path.basename(file)+'（'+(index+1)+' / '+files.length+'）', (index+ratio)/files.length);
      }}));
      signal.throwIfAborted();
      videos.push({id:randomUUID(),name:path.basename(file),path:file,metadata});
    }
    progress('正在保存导入结果…', 1);
    return transaction(async()=>{
      signal.throwIfAborted();
      const {songs,...current}=attachVideos(state,videos);
      const folder=collectionOf(config.root,storage);
      for(const song of songs){
        const id=await createSong(config.root,song,songTitle(song.video.name).slice(0,100),undefined,false,folder);
        await thumbnail(await projectFolder(config.root,id),song.video);
      }
      state=current;
      await thumbnail(storage,state.video);
      return publicState();
    });
  }, {label:'检测素材'});
});

handle('video:relocate', () => task(async signal => {
  if (!state.video) throw new Error('请先导入 MV');
  const selected=await dialog.showOpenDialog(window,{properties:['openFile'],filters:[{name:'视频',extensions:['mp4','mov','m4v']}]});
  if(selected.canceled||!selected.filePaths[0])return publicState();
  const file=selected.filePaths[0];
  progress('正在检查重新定位的视频…', 0);
  const metadata=JSON.parse(await runPython('inspect_media.py',[file],signal,{onProgress:update=>{
    progress(update.message||'正在检测素材', typeof update.ratio==='number'?update.ratio:null);
  }}));
  signal.throwIfAborted();
  return transaction(async()=>{
    const same=state.video.metadata?.sha256 && state.video.metadata.sha256===metadata.sha256;
    state.video={id:same?state.video.id:randomUUID(), name:path.basename(file), path:file, metadata};
    if(!same){state.generation=null;state.review=null;state.exportRecord=null;state.importedInstrumental=null;}
    await thumbnail(storage,state.video);
    return publicState();
  });
}), {label:'重新定位 MV'});

handle('instrumental:import', () => task(async signal => {
  if(!state.video?.metadata)throw new Error('请先检测视频');
  const selected=await dialog.showOpenDialog(window,{properties:['openFile'],filters:[{name:'伴奏音频',extensions:['wav','mp3','flac','m4a','aac']}]});
  if(selected.canceled||!selected.filePaths[0])return publicState();
  const source=selected.filePaths[0];
  if((await stat(source)).size>400*1024*1024)throw new Error('伴奏文件过大');
  const directory=path.join(storage,'imported-instrumental');
  await mkdir(directory,{recursive:true});
  const probeDir=path.join(storage,'jobs',randomUUID());
  await mkdir(probeDir,{recursive:true});
  progress('正在检查导入伴奏的时长…');
  const stems=path.join(probeDir,'stems');
  await runPython('import_instrumental.py',[source,stems,'--duration-us',String(state.video.metadata.durationUs)],signal);
  const report=JSON.parse(await readFile(path.join(stems,'report.json'),'utf8'));
  const target=path.join(directory,'instrumental.wav');
  await copyFile(path.join(stems,'instrumental.wav'),target);
  const sha256=await hashFile(target);
  return transaction(()=>{
    state.importedInstrumental={name:path.basename(source),path:target,sha256,durationUs:state.video.metadata.durationUs,report};
    return publicState();
  });
}), {label:'导入伴奏'});

handle('video:inspect', () => task(async signal => {
  if (!state.video) throw new Error('请先导入 MV');
  const video = {...state.video};
  progress('正在检测 '+video.name, 0);
  const metadata = JSON.parse(await runPython('inspect_media.py', [video.path], signal, {onProgress:update=>{
    progress((update.message||'正在检测素材')+' · '+video.name, typeof update.ratio==='number'?update.ratio:null);
  }}));
  signal.throwIfAborted();
  return transaction(() => {
    // 文件哈希变了就换新的 video.id，让旧 generation 因 videoId 对不上而过期。
    state.video = {...video, id: video.metadata?.sha256 && video.metadata.sha256 !== metadata.sha256 ? randomUUID() : video.id, metadata};
    return publicState().video;
  });
}), {label:'检测素材'});

// 只读预检不占用任务槽，避免用户切换选项时阻塞校对或模型安装。
handle('generation:preflight', input => {
  if (!state.video?.metadata || input.videoId !== state.video.id || input.revision !== state.revision)
    throw new Error('项目已变化，请重新检查素材和歌词');
  const importedCues = importedCuesFor(state);
  return createGenerationPreflight({root, signal: AbortSignal.timeout(30000)})({
    storage, video: state.video, options: input.options, importedCues, importedInstrumental: state.importedInstrumental,
  });
});

// —— IPC：generation:start / generation:reveal ——
// 开始前核对 videoId、revision、正文，防止用过期草稿生成。
// 若已有校对稿，先归档到 reviewHistory。publish 把阶段进度推给 UI。
handle('generation:start', input => task(async signal => {
  if (!state.video || input.videoId !== state.video.id || input.revision !== state.revision || cleanText(input.text) !== state.text) throw new Error('素材或歌词已变化，请保存当前草稿后再生成');
  const options = generationOptions(input.options);
  const importedCues = importedCuesFor(state);
  const {missing}=await createGenerationPreflight({root,signal})({
    storage,video:state.video,options,importedCues,importedInstrumental:state.importedInstrumental,
  });
  if(missing.length)await ensureModels(missing.map(m=>m.id),signal);
  if(input.videoId !== state.video?.id || input.revision !== state.revision)throw new Error('素材或歌词已变化，请重新生成');
  let snapshot;
  try { snapshot = protectedReview(state,options.vocalLocation); }
  catch (error) {
    if (error.code !== 'PROTECTED_INPUT_CHANGED') throw error;
    const answer = await dialog.showMessageBox(window, {type:'warning', defaultId:0, cancelId:0,
      buttons:['取消','归档旧稿并重新生成'], message:'当前输入与已保护的校对稿不一致',
      detail:'新候选无法沿用原稿的确认与时间锁。旧稿将保留在项目历史中。'});
    if (answer.response !== 1) throw new Error('已取消生成，旧校对稿未修改');
    signal.throwIfAborted();
  }
  const result = await generateArtifacts({root, storage, previousId:previousGenerationId(state), video: structuredClone(state.video), text: state.text, options, signal, runPython, importedCues,
    onProgress:update=>progress(update.message),
    importedInstrumental: state.importedInstrumental,
    publish: async result => {
      await transaction(() => {
        if (input.videoId !== state.video?.id || input.revision !== state.revision || cleanText(input.text) !== state.text)
          throw new Error('素材或歌词已变化，已停止写入候选');
        delete state.recoveredFromBackup;
        publishReview(state, snapshot, result);
      });
      if (!window.isDestroyed()) window.webContents.send('generation:progress', publicGeneration(result));
      const current = result.phases.find(p => p.status === 'running');
      const hints={mora:'正在对齐日语音拍…',media:'正在核对素材是否变化…',readings:'正在生成平假名读音…',separation:'正在分离人声和伴奏，这一步通常最久…',alignment:'正在对齐演唱时间…',pronunciation:'正在按音频核对平假名…'};
      progress(current ? (current.message||hints[current.id]||current.label+'…') : '');
    },
  }).catch(error=>{
    // 最后一笔落盘失败也要解锁本次任务，允许用户腾出空间后重试。
    if(recoverInterrupted(state.generation) && !window.isDestroyed())
      window.webContents.send('generation:progress',publicGeneration(state.generation));
    throw error;
  });
  return publicGeneration(result);
}), {label:'生成字幕与伴奏'});
handle('generation:reveal', async input => {
  if (!state.generation || input.id !== state.generation.id) throw new Error('生成记录不存在');
  const directory = path.join(storage, 'generations', state.generation.id);
  // 防止 generation.id 含路径片段后走出 generations 目录。
  if (path.dirname(directory) !== path.join(storage, 'generations')) throw new Error('生成记录路径不正确');
  await accessResult(directory);
  shell.showItemInFolder(path.join(directory, 'result.json')); return true;
});
async function accessResult(directory) { await stat(path.join(directory, 'result.json')); }

/**
 * 执行来自命令行或 MCP 的制作命令。
 * 窗口有未保存修改或正在跑长任务时拒绝。完成后若当前打开的就是被改的项目，从磁盘重载并通知界面。
 */
async function runAgentCommand(command, args, onProgress) {
  let finishAgent;
  if (uiDirty) throw new Error('窗口里有未保存修改，请先保存再让 AI 操作');
  // Reading a timestamp or settings must not invalidate a playing video's URL.
  if (command==='review.preview' || (command==='review.settings' && args.patch===undefined)) {
    if (blockingTask() || agentBusy) throw new Error(busyMessage());
    await saving;
    return runStudioCommand(new Studio({root,base}),command,args);
  }
  const labels = {
    'video.import': '检测素材', 'video.relocate': '重新定位 MV', 'instrumental.import': '导入伴奏',
    generate: '生成字幕与伴奏', 'export.video': '导出视频', 'export.sidecar': '导出字幕或伴奏',
    'review.settings': args.patch ? '更新字幕设置' : '查看字幕设置', 'review.preview': '核对字幕显示时间',
  };
  await withTaskGate(async () => {
    await stopLayoutIfNeeded();
    if (active) throw new Error(busyMessage());
    if (agentBusy) throw new Error('正在' + agentBusy + '，请稍候');
    agentBusy = labels[command] || '执行 AI 命令';
    agentController = new AbortController();
    agentFinished = new Promise(resolve => {finishAgent = resolve;});
  });
  const notify = status => { if (window && !window.isDestroyed()) window.webContents.send('agent:status', status); };
  try {
    notify({active: true, command, message: 'AI 正在' + agentBusy});
    await saving;
    const studio = new Studio({
      root, base,
      onProgress: value => {
        onProgress?.(value);
        progress(value.message || '', value.ratio ?? null);
        notify({active: true, command, message: value.message || ('AI 正在' + agentBusy)});
      },
    });
    const result = await runStudioCommand(studio, command, args, agentController.signal);
    mediaTokens.clear();
    if (state.projectId) {
      const folder = await projectFolder(config.root, state.projectId);
      storage = folder;
      state = {...await readSong(config.root, state.projectId), profiles: config.profiles};
    }
    if (window && !window.isDestroyed()) window.webContents.send('agent:reload', publicState());
    return result;
  } catch (error) {
    mediaTokens.clear();
    if (state.projectId) {
      try {
        storage = await projectFolder(config.root, state.projectId);
        state = {...await readSong(config.root, state.projectId), profiles: config.profiles};
        if (window && !window.isDestroyed()) window.webContents.send('agent:reload', publicState());
      } catch { /* 项目可能已被移走，界面保持原样。 */ }
    } else if (window && !window.isDestroyed()) window.webContents.send('agent:reload', publicState());
    throw error;
  } finally {
    agentBusy = null;
    agentController = null;
    finishAgent();
    progress('');
    notify({active: false});
  }
}

// —— IPC：review:open / save / refine / media / export / reveal-export ——
handle('review:open', input => transaction(() => {
  // 预览排版用冻结快照，打开校对不必等它结束。
  if(blockingTask())throw new Error(busyMessage());
  if(state.review) state.reviewHistory={...state.reviewHistory,[state.review.generationId]:state.review};
  state.review=openReview(state,input.generationId);
  return state.review;
}));
handle('review:save', input => transaction(() => {
  // 保存校对只写 JSON。排版进行中也可以保存，随后再按新稿重算预览。
  if(blockingTask())throw new Error(busyMessage());
  state.review=validateReview(state,input);
  delete state.recoveredFromBackup;
  state.reviewHistory={...state.reviewHistory,[state.review.generationId]:state.review};
  return state.review;
}));
async function reviewAudioTask(input, signal, readingsOnly) {
  const generation=requireCurrentGeneration(state,input.generationId);
  if(state.review?.generationId!==generation.id||state.review.revision!==input.revision)throw new Error('请先保存当前校对');
  const {lineId:firstId, lastId=firstId} = input;
  const review = state.review, video = state.video;
  const duration = video.metadata.durationUs;
  const groups = readingsOnly ? null : planRange(review, firstId, lastId, duration);
  if (await hashFile(video.path,signal) !== video.metadata.sha256) throw new Error('视频已变化，请重新检测素材');
  await ensureModels([generation.options.model],signal);
  const directory=path.join(storage,'refinements',randomUUID());await mkdir(directory,{recursive:true});
  let audio=path.join(storage,'generations',generation.id,'stems/vocals.wav');
  if(!generation.artifacts.some(a=>a.name==='vocals.wav')) {
    audio=path.join(storage,'generations',generation.id,'prepared/audio.wav');
    try {await stat(audio);}catch{await runPython('prepare_audio.py',[state.video.path,path.join(directory,'prepared')],signal);audio=path.join(directory,'prepared/audio.wav');}
  }
  let result;
  if (readingsOnly) {
    progress('正在按演唱时间核对平假名…');
    const preparedMix=path.join(storage,'generations',generation.id,'prepared/audio.wav');
    const originalAudio=generation.artifacts.some(a=>a.name==='vocals.wav')
      ? (existsSync(preparedMix) ? preparedMix : video.path) : undefined;
    result = await checkAudioReadings({lines:review.lines, includeConfirmed:true, directory, audio, originalAudio, model:generation.options.model,
      signal, runPython, onProgress:update=>progress(update.message)});
  } else {
    const request=path.join(directory,'request.json');
    await writeFile(request,JSON.stringify({groups,audio,model:generation.options.model}),{mode:0o600});
    progress('正在校准所选区间，保留已确认和已锁定的时间…');
    await runPython('refine_line.py',[request],signal);signal.throwIfAborted();
    result = JSON.parse(await readFile(path.join(directory,'proposal.json'),'utf8'));
  }
  if (state.video !== video || state.review !== review || state.generation !== generation ||
      state.review.revision !== input.revision || await hashFile(video.path,signal) !== video.metadata.sha256)
    throw new Error('校对稿或视频已变化，请重新校准');
  signal.throwIfAborted();
  if (readingsOnly) return transaction(()=>{
    signal.throwIfAborted();
    if (state.video !== video || state.review !== review || state.generation !== generation ||
        review.revision !== input.revision) throw new Error('校对稿或视频已变化，请重新核对');
    state.reviewReadingCheck={generationId:generation.id,revision:review.revision,report:result};
    return result;
  });
  const proposal = {generationId:generation.id, revision:review.revision, firstId, lastId, cues:result};
  applyTimingProposal(review, proposal, duration);
  return proposal;
}
handle('review:mora', input=>task(async signal=>{
  const generation=requireCurrentGeneration(state,input.generationId);
  const {review,video}=state;
  if (!review || review.generationId!==generation.id || review.revision!==input.revision)
    throw new Error('请先保存当前校对');
  await ensureModels([SOFA_MODEL],signal);
  if(await hashFile(video.path,signal)!==video.metadata.sha256) throw new Error('视频已变化，请重新检测素材');
  const directory=path.join(storage,'refinements',randomUUID());
  await mkdir(directory,{recursive:true});
  const result=await moraProposal({root,storage,video,generation,directory,lines:review.lines,mode:review.moraMode,
    signal,runPython,onProgress:update=>progress(update.message)});
  if (await hashFile(video.path,signal)!==video.metadata.sha256 || state.video!==video ||
      state.generation!==generation || state.review!==review || review.revision!==input.revision)
    throw new Error('校对稿或视频已变化，请重新计算音拍');
  signal.throwIfAborted();
  return result;
},{label:'精细音拍对齐'}));
handle('review:refine', input=>task(signal=>reviewAudioTask(input,signal,false), {label:'重新校准演唱时间'}));
handle('review:check-readings', input=>task(signal=>reviewAudioTask(input,signal,true), {label:'按音频核对平假名'}));
handle('review:layout', input => task(async signal => {
  if(!state.review || input.generationId!==state.review.generationId) throw new Error('请先打开校对');
  try { requireExportable(state,{generationId:state.review.generationId,revision:state.review.revision,allowUnreviewed:true}); }
  catch { return null; }
  const frozen=await freezeSnapshot();
  const layoutPath=path.join(frozen.directory,'preview.layout.json');
  progress('正在按成片规则计算预览排版…');
  await runPython('export_review.py',[frozen.snapshotPath, path.join(frozen.directory,'preview.mp4'), '--check-only', '--layout-out', layoutPath], signal);
  return JSON.parse(await readFile(layoutPath,'utf8'));
}, {kind:'layout', label:'计算预览排版'}));
handle('review:media', async input => {
  const generation=requireCurrentGeneration(state,input.generationId);
  mediaTokens.clear();
  // 每次重新授权都换新 token，旧 URL 立即失效。页面只拿到 seiko-media://asset/<token>。
  function grant(file,type) {
    const token=randomUUID();mediaTokens.set(token,{path:file,type});
    return `seiko-media://asset/${token}`;
  }
  const result={video:grant(state.video.path,state.video.path.toLowerCase().endsWith('.mov')?'video/quicktime':'video/mp4')};
  for(const name of ['instrumental','vocals']) {
    if(generation.artifacts.some(a=>a.name===name+'.wav')) {
      const file=path.join(storage,'generations',generation.id,'stems',name+'.wav');
      await stat(file);result[name]=grant(file,'audio/wav');
    }
  }
  return result;
});
handle('review:export', input => task(async signal => {
  requireExportable(state,input);
  const suggested=(state.projectName||state.title||'seiko').replace(/[\\/:*?"<>|]/g,' ').trim()||'seiko';
  const destination=await chooseExportPath(dialog,window,path.join(app.getPath('downloads'),`${suggested}-字幕.mp4`),
    'video',[{name:'字幕视频',extensions:['mp4']}],signal);
  if(!destination)return null;
  signal.throwIfAborted();
  const frozen=await freezeSnapshot();
  progress('正在检查字幕布局，随后开始渲染成片…');
  await runPython('export_review.py',[frozen.snapshotPath,destination],signal);
  const record={generationId:frozen.generation.id,revision:frozen.review.revision,path:destination};
  await transaction(()=>{state.exportRecord=record;});
  shell.showItemInFolder(destination);
  return {generationId:frozen.generation.id,revision:frozen.review.revision,name:path.basename(destination)};
}), {label:'导出视频'});
handle('review:export-sidecar', input => task(async signal => {
  requireExportable(state,{generationId:input.generationId,revision:input.revision,allowUnreviewed:true});
  const kind=input.kind;
  if(!['ass','srt','instrumental'].includes(kind))throw new Error('请选择要导出的字幕或伴奏');
  const suggested=(state.projectName||state.title||'seiko').replace(/[\\/:*?"<>|]/g,' ').trim()||'seiko';
  const filters={ass:[{name:'ASS 字幕',extensions:['ass']}],srt:[{name:'SRT 字幕',extensions:['srt']}],instrumental:[{name:'伴奏音频',extensions:['wav']}]}[kind];
  const destination=await chooseExportPath(dialog,window,path.join(app.getPath('downloads'),`${suggested}.${filters[0].extensions[0]}`),kind,filters,signal);
  if(!destination)return null;
  if(kind==='srt'){
    await saveSidecar(destination,{text:reviewToSrt(state.review)},signal);
  }else if(kind==='instrumental'){
    const file=path.join(storage,'generations',state.generation.id,'stems/instrumental.wav');
    try{await stat(file);}catch{throw new Error('当前任务没有伴奏，请先生成或导入伴奏');}
    await saveSidecar(destination,{file},signal);
  }else{
    const frozen=await freezeSnapshot();
    const layoutPath=path.join(frozen.directory,'sidecar.layout.json');
    await runPython('export_review.py',[frozen.snapshotPath, path.join(frozen.directory,'sidecar.mp4'), '--check-only', '--layout-out', layoutPath], signal);
    await saveSidecar(destination,{file:path.join(frozen.directory,'sidecar.layout.ass')},signal);
  }
  shell.showItemInFolder(destination);
  return {kind, name:path.basename(destination)};
}), {label:'导出字幕或伴奏'});
handle('review:reveal-export', () => {
  if(!state.exportRecord)throw new Error('尚未导出视频');
  shell.showItemInFolder(state.exportRecord.path);return true;
});

// —— IPC：profile:save / profile:test ——
// 保存时用 safeStorage 加密 API key。baseUrl 没变则沿用旧密文；clearKey 可删除密钥。
handle('profile:save', input => transaction(async () => {
  const value = validateProfile(input);
  const old = state.profiles.find(p => p.id === value.id);
  if (input.id && !old) throw new Error('模型配置不存在');
  let encrypted = old?.baseUrl === value.baseUrl ? old.secret : undefined;
  if (input.apiKey) {
    const key = cleanText(input.apiKey, 8192).trim();
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('系统钥匙串不可用，密钥未保存');
    encrypted = (await safeStorage.encryptStringAsync(key)).toString('base64');
  }
  if (input.clearKey === true) encrypted = undefined;
  const profile = {...value, secret: encrypted};
  state.profiles = [...state.profiles.filter(p => p.id !== value.id), profile];
  return state.profiles.map(publicProfile);
}));
handle('profile:test',input=>task(async signal=>{
  const profile=state.profiles.find(p=>p.id===input.id);
  if(!profile)throw new Error('请先保存模型配置');
  const timeout=setTimeout(()=>active?.controller.abort(),60000);
  try {
    if(profile.kind==='text')await requestModel(profile,await secret(profile),{title:'接通测试',instructions:'请只回复 OK。',text:'OK'},{signal});
    else {
      // A one-second silent WAV exercises the actual transcription endpoint;
      // it never sends user video/audio or treats silence as a lyric candidate.
      // 手工拼 16kHz 单声道 16-bit PCM 的 1 秒静音 WAV 头和数据，只为打到真实转写接口。
      const audio=Buffer.alloc(32044);audio.write('RIFF');audio.writeUInt32LE(32036,4);audio.write('WAVEfmt ',8);audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22);audio.writeUInt32LE(16000,24);audio.writeUInt32LE(32000,28);audio.writeUInt16LE(2,32);audio.writeUInt16LE(16,34);audio.write('data',36);audio.writeUInt32LE(32000,40);
      try {await requestModel(profile,await secret(profile),{audio},{signal});}
      catch(error){if(error.message!=='音频模型没有识别出文字')throw error;}
    }
    return {message:'实际接口请求成功；此测试不代表日语歌曲识别质量'};
  } finally {clearTimeout(timeout);}
}), {label:'测试模型'});

// —— IPC：lyrics:search / lyrics:fetch ——
// 只允许 https://utaten.com/lyric/<id>/ 这种详情链接，防止把任意 URL 交给 Python 去抓。
handle('lyrics:search',input=>task(async signal=>{
  const title=cleanText(input.title,300).trim();if(!title)throw new Error('请填写歌名');
  const artist=cleanText(input.artist||'',300).trim();
  const source=input.source==='jlyric'?'jlyric':'utaten';
  const directory=path.join(storage,'sources',randomUUID());
  progress(source==='jlyric'?'正在查询 J-Lyric 歌词来源…':'正在查询 UtaTen 歌词来源…');
  const args=['--title',title,'--source',source,'--output',directory];
  if(artist)args.splice(2,0,'--artist',artist);
  await executePython(root,'lyrics_source.py',args,signal,{allowNetwork:true});
  const result=JSON.parse(await readFile(path.join(directory,'result.json'),'utf8'));
  return {status:result.status,candidates:result.candidates,provider:source};
}), {label:'搜索歌词'});
handle('lyrics:fetch',input=>task(async signal=>{
  const url=new URL(input.url);
  const utaten=url.origin==='https://utaten.com'&&/^\/lyric\/[A-Za-z0-9]+\/$/.test(url.pathname)&&!url.search&&!url.hash;
  const jlyric=url.origin==='https://j-lyric.net'&&/^\/artist\/a[0-9a-f]+\/l[0-9a-f]+\.html$/.test(url.pathname)&&!url.search&&!url.hash;
  if(!utaten&&!jlyric)throw new Error('请使用 UtaTen 或 J-Lyric 歌词详情链接');
  const directory=path.join(storage,'sources',randomUUID());progress('正在读取歌词候选…');
  await executePython(root,'lyrics_source.py',['--url',url.href,'--output',directory],signal,{allowNetwork:true});
  const result=JSON.parse(await readFile(path.join(directory,'result.json'),'utf8'));
  if(result.status!=='candidate')throw new Error('歌词来源暂时不可用，可以继续粘贴歌词或从音轨听写');
  return candidate(result.candidate.lines.map(l=>l.surface).join('\n'),'website',cleanText(input.text),{url:url.href,evidence:'website-unverified',provider:result.provider|| (jlyric?'jlyric':'utaten')});
}), {label:'读取歌词'});
handle('library:batch-generate', input => task(async signal => {
  await saving;
  await checkLibrary(config.root);
  let check=createGenerationPreflight({root,signal});
  const blocked=new Set();
  return generateBatch({
    root, libraryRoot: config.root, songs: await listSongs(config.root),
    options: generationOptions(input.options), signal, progress, runPython,
    checkModels: async request=>{
      const result=await check(request);
      const ids=result.missing.map(m=>m.id);
      if (!ids.length || ids.some(id=>blocked.has(id))) return result;
      try { await ensureModels(ids,signal); }
      catch(error) { ids.forEach(id=>blocked.add(id)); throw error; }
      check=createGenerationPreflight({root,signal});
      return check(request);
    },
  });
}), {label:'批量生成'});

// —— IPC：model:generate ——
// 文本模型结果只进入 candidates，不覆盖用户草稿。120 秒超时会 abort 当前任务。
handle('model:generate', input => task(async signal => {
  const profile = state.profiles.find(p => p.id === input.profileId && p.kind === 'text');
  if (!profile) throw new Error('请先配置文本模型');
  const text = cleanText(input.text);
  progress('正在请求文本模型…');
  const timeout = setTimeout(() => active?.controller.abort(), 120000);
  try {
    const result = await requestModel(profile, await secret(profile), {...input, text}, {signal});
    if (signal.aborted) throw new Error('任务已取消或超时');
    return await candidate(result, 'model', text, {profile: publicProfile(profile), evidence: text.trim() ? 'provided-text' : 'title-only-unverified'});
  } finally { clearTimeout(timeout); }
}), {label:'生成歌词候选'});

// —— IPC：audio:transcribe ——
// 先从视频抽出 wav。profileId==='local' 走本地 ASR；否则必须是 audio 配置且用户确认上传。
// 云端路径限制 24 MB，超时 180 秒。
handle('audio:transcribe', input => task(async signal => {
  if (!state.video || input.videoId !== state.video.id) throw new Error('请先导入视频');
  const video = {...state.video};
  const baseText = cleanText(input.text);
  if (input.profileId === 'local') {
    if (!isAsrModel(input.localModel)) throw new Error('未知本地模型');
    await ensureModels([input.localModel],signal);
  }
  const job = path.join(storage, 'jobs', randomUUID());
  await mkdir(job, {recursive: true});
  progress('正在从视频提取音频…');
  await runPython('prepare_audio.py', [video.path, path.join(job, 'prepared')]);
  const audio = path.join(job, 'prepared/audio.wav');
  if (signal.aborted) throw new Error('任务已取消');
  if (input.profileId === 'local') {
    const localModel = canonicalAsrModel(input.localModel);
    progress('本地模型正在识别日语演唱…');
    await runPython('transcribe_local.py', [audio, path.join(job, 'asr'), '--model', localModel, ...transcriptionCacheArgs(storage, video)], signal);
    const text = cleanText(await readFile(path.join(job, 'asr/lyrics.txt'), 'utf8'));
    if (signal.aborted) throw new Error('任务已取消');
    if (!text.trim()) throw new Error('本地模型没有识别出歌词，请尝试其他模型或粘贴歌词');
    const report = JSON.parse(await readFile(path.join(job, 'asr/report.json'), 'utf8'));
    return candidate(text, 'asr', baseText,
      {provider: report.provider, model: localModel, jobId: path.basename(job), videoName: video.name, videoId: video.id, fallback: report.fallback || null});
  }
  const profile = state.profiles.find(p => p.id === input.profileId && p.kind === 'audio');
  if (!profile || input.allowAudioUpload !== true) throw new Error('请明确选择音频服务并确认发送音频');
  if ((await stat(audio)).size > 24 * 1024 * 1024) throw new Error('提取的音频超过当前服务适配器 24 MB 限制，请使用本地识别');
  progress('正在发送提取的音频并等待识别…');
  const timeout = setTimeout(() => active?.controller.abort(), 180000);
  try {
    const result = await requestModel(profile, await secret(profile), {audio: new Uint8Array(await readFile(audio))}, {signal});
    if (signal.aborted) throw new Error('任务已取消或超时');
    return await candidate(result, 'asr', baseText, {profile: publicProfile(profile), videoName: video.name, videoId: video.id});
  } finally { clearTimeout(timeout); }
}), {label:'听写歌词'});

// —— IPC：job:cancel / lyrics:export ——
// cancel 只 abort 当前 AbortController；真正杀进程组在 python-runner。
handle('job:cancel', () => { active?.controller.abort(); agentController?.abort(); return true; });
handle('lyrics:export', async input => {
  const text = cleanText(input.text);
  if (!lyricLines(text).length) throw new Error('请先输入歌词');
  const destination=await chooseExportPath(dialog,window,'lyrics.txt','txt',[{name:'歌词文本',extensions:['txt']}]);
  if(!destination)return false;
  await saveSidecar(destination,{text}); return true;
});
controlServer = await startControlServer({
  base,
  dispatch: (command, args, onProgress) => runAgentCommand(command, args, onProgress),
});
await window.loadURL(uiUrl);
console.info('seiko: desktop page loaded');
// 空处理：macOS 关掉窗口后不立刻退出应用的默认行为在这里被关掉，真正退出走 window closed。
app.on('window-all-closed', () => {});
let stoppingForQuit = false;
// 有长任务时拦截退出：先问用户，确认后 abort，等 finished 再 quit。
app.on('before-quit', event => {
  if (!active && !agentBusy) return;
  event.preventDefault();
  if (stoppingForQuit) return;
  const answer = dialog.showMessageBoxSync({type: 'question', buttons: ['继续处理', '停止任务并退出'],
    defaultId: 0, cancelId: 0, message: '本地任务正在运行', detail: '停止后会保留已完成的阶段，未保存的文字请先返回工作区保存。'});
  if (answer !== 1) return;
  stoppingForQuit = true;
  const job = active;
  job?.controller.abort();
  agentController?.abort();
  const done = Promise.all([job?.finished, agentFinished, saving]);
  done.then(() => { stoppingForQuit = false; app.quit(); });
});
window.on('closed', async () => {
  const job = active;
  job?.controller.abort();
  agentController?.abort();
  await Promise.all([job?.finished, agentFinished, saving]);
  await controlServer?.close();
  app.quit();
});
}
main().catch(error => {
  console.error('seiko startup failed:', error.message);
  app.exit(1);
});
