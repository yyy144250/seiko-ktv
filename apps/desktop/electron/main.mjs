import { app, nativeImage, BrowserWindow, ipcMain, dialog, safeStorage, shell, Menu, protocol } from 'electron';
import { readFile, writeFile, mkdir, rename, stat } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runPython as executePython } from './python-runner.mjs';
import { generateArtifacts, generationOptions, publicGeneration } from './generation.mjs';
import { cleanText, lyricLines, validateProfile, publicProfile, textDigest } from './domain.mjs';
import { requestModel } from './model-client.mjs';
import { openReview, validateReview, requireExportable, requireCurrentGeneration } from './review.mjs';
import { fileResponse } from './media-stream.mjs';
import { parseSubtitles } from './subtitle-import.mjs';
import {writeWorkspace,temporaryCache} from './workspace-files.mjs';

import {initialize,checkLibrary,projectFolder,createSong,blank,readSong,saveSong,listSongs,listFolders,projectName,createFolder,renameFolder,moveSong,collectionPath,collectionOf} from './library.mjs';
import {attachVideos,songTitle} from './projects.mjs';
import {applyNativeRuntime} from './runtime.mjs';
import {SEPARATOR_MODEL, canonicalAsrModel, isAsrModel} from '../shared/models.mjs';
import {trashName} from '../shared/platform.mjs';

protocol.registerSchemesAsPrivileged([{scheme:'seiko-media',privileges:{standard:true,secure:true,stream:true,supportFetchAPI:true,corsEnabled:true}}]);
const mediaTokens = new Map();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = app.isPackaged ? process.resourcesPath : path.resolve(here, '../../..');
let storage = path.resolve(process.env.KANA_DESKTOP_DATA || (app.isPackaged?path.join(app.getPath('appData'),'seiko'):path.join(root, '.local/desktop')));
process.env.KANA_MODEL_DIR ||= app.isPackaged?path.join(storage,'models'):path.join(root,'.local/models');
process.env.KANA_WORK_DIR=storage;
if(app.isPackaged)process.env.PATH=path.join(root,'seiko-worker','_internal','native')+path.delimiter+process.env.PATH;
else applyNativeRuntime(root);
mkdirSync(storage, {recursive: true, mode: 0o700});
app.setPath('userData', storage);
const base=storage;
let config;
const uiUrl = pathToFileURL(path.join(here, '../ui/index.html')).href;
let window, state = {version: 1, revision: 0, title: '', text: '', source: 'paste', video: null, profiles: [], candidates: []};
let active = null, saving = Promise.resolve();
const publicState = () => ({...state, songs:undefined,  reviewHistory:undefined, video: state.video ? {id: state.video.id, name: state.video.name, metadata: state.video.metadata} : null,
  profiles: state.profiles.map(publicProfile), generation: publicGeneration(state.generation),
  exportRecord: state.exportRecord ? {generationId:state.exportRecord.generationId,revision:state.exportRecord.revision,name:path.basename(state.exportRecord.path)} : null});
async function persist() {
  if(!state.projectId)throw new Error('请先打开项目');
  if(config.profiles!==state.profiles){
    const next={...config,profiles:state.profiles};
    await writeWorkspace(base,next,'library');
    config=next;
  }
  await saveSong(storage,state);
}
function transaction(fn) {
  const next = saving.then(async () => {
    const previous = structuredClone(state);
    try { const result = await fn(); await persist(); return result; }
    catch (e) { state = previous; throw e; }
  });
  saving = next.catch(() => {});
  return next;
}
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, value) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== uiUrl) throw new Error('非法窗口请求');
    try { return {ok: true, value: await fn(value)}; }
    catch (error) { return {ok: false, error: error.message || '操作失败'}; }
  });
}
function progress(message, ratio=null) { if (window && !window.isDestroyed()) window.webContents.send('job:progress', {message, ratio}); }
async function runPython(script, args, signal = active.controller.signal, options) {
  return executePython(root, script, args, signal, options);
}
async function task(fn) {
  if (active) throw new Error('请等待当前任务完成或取消');
  let finish;
  active = {controller: new AbortController(), finished: new Promise(resolve => { finish = resolve; })};
  try { return await fn(active.controller.signal); }
  finally { active = null; progress(''); finish(); }
}
async function secret(profile) {
  if (!profile.secret) return '';
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('系统钥匙串不可用');
  return (await safeStorage.decryptStringAsync(Buffer.from(profile.secret, 'base64'))).result;
}
async function candidate(text, source, baseText, details) {
  const result = {id: randomUUID(), text, source, baseDigest: textDigest(baseText), createdAt: new Date().toISOString(), details};
  await transaction(() => { state.candidates = [...state.candidates.slice(-9), result]; });
  return result;
}

// Electron must finish evaluating the ES module before emitting ready.
// Do not await app.whenReady() at module scope: that blocks startup.
function applyAppIcon() {
  if (process.platform !== 'darwin' || !app.dock) return;
  // nativeImage only loads PNG/JPEG. The .icns file is for the packaged app bundle.
  const iconPath = app.isPackaged ? path.join(process.resourcesPath, 'seiko.png') : path.join(root, 'resources/macos/seiko.png');
  const image = nativeImage.createFromPath(iconPath);
  if (!image.isEmpty()) app.dock.setIcon(image);
}

async function main() {
await app.whenReady();
app.setName('seiko');
applyAppIcon();
protocol.handle('seiko-media', async request => {
  const url=new URL(request.url);
  const file=url.hostname==='asset' && !url.search && !url.hash ? mediaTokens.get(url.pathname.slice(1)) : null;
  if(!file)return new Response(null,{status:404});
  try { return await fileResponse(file,request); } catch { return new Response(null,{status:404}); }
});
// Preserve the historical Electron app identity for existing safeStorage keys.
Menu.setApplicationMenu(Menu.buildFromTemplate([{label: 'seiko', submenu: [{label: '退出 seiko', role: 'quit'}]}, {label: '编辑', submenu: [{role: 'undo'}, {role: 'redo'}, {type: 'separator'}, {role: 'cut'}, {role: 'copy'}, {role: 'paste'}, {role: 'selectAll'}]}, {label: '窗口', submenu: [{role: 'minimize'}, {role: 'close'}]}]));
try {
  config=await initialize(base);
  state.profiles=config.profiles;
} catch(e){
  dialog.showErrorBox('项目库无法读取',e.message);
  app.exit(1);return;
}
window = new BrowserWindow({width: 1260, height: 860, minWidth: 950, minHeight: 660,
  title: 'seiko', backgroundColor: '#f7f8fa', icon: path.join(root, 'resources/macos/seiko.png'),
  webPreferences: {preload: path.join(here, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true}});
window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
window.webContents.on('will-navigate', (event, url) => { if (url !== uiUrl) event.preventDefault(); });
window.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
window.webContents.on('will-prevent-unload', event => {
  const answer = dialog.showMessageBoxSync(window, {type: 'question', buttons: ['返回工作区', '关闭并放弃未保存修改'],
    defaultId: 0, cancelId: 0, message: '有未保存的修改或正在运行的任务', detail: '返回工作区可保存草稿或取消任务。'});
  if (answer === 1) event.preventDefault();
});
handle('workspace:load', publicState);
handle('library:list',async()=>{
  await saving;
  await checkLibrary(config.root);
  return {root:config.root,items:await listSongs(config.root),folders:await listFolders(config.root)};
});
handle('library:action',input=>task(async()=>{
  await saving;
  const {action,id,name}=input;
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
  if(action==='copy'){
    const song=await readSong(root,id);
    const source=await projectFolder(root,id);
    await createSong(root,{...song,exportRecord:null},name,source,false,collectionOf(root,source));
    return;
  }
  if(!['new','open'].includes(action))throw new Error('未知项目操作');
  const key=action==='new'?await createSong(root,blank(),name,undefined,false,input.folder??null):id;
  const song=await readSong(root,key);
  storage=await projectFolder(root,key);
  state={...song,profiles:config.profiles};
  mediaTokens.clear();
  if(state.generation?.status==='running'){
    state.generation.status='interrupted';
    for(const phase of state.generation.phases)if(['running','pending'].includes(phase.status))phase.status='interrupted';
    await persist();
  }
}));
async function thumbnail(folder,video){
  try{
    const image=await nativeImage.createThumbnailFromPath(video.path,{width:480,height:270});
    await writeFile(path.join(folder,'cover.jpg'),image.toJPEG(78));
  }catch{/* A missing Quick Look preview must not prevent import. */}
}
handle('cache:info',()=>temporaryCache(storage));
handle('cache:clear',()=>task(async()=>{
  const info=await temporaryCache(storage);
  const answer=await dialog.showMessageBox(window,{type:'question',buttons:['保留','清理临时缓存'],defaultId:0,cancelId:0,message:`清理 ${(info.bytes/1024**2).toFixed(1)} MB 临时缓存？`,detail:'保留歌词、校对、生成音轨、导出视频与模型。清理已完成听写的中间音频、网站页面和局部对齐临时文件。'});
  return answer.response===1?temporaryCache(storage,true):{...info,cleared:false};
}));
handle('models:list', ()=>task(signal=>executePython(root,'manage_models.py',['list'],signal).then(value=>JSON.parse(value))));
handle('models:install', input=>task(async signal=>{
  if(!isAsrModel(input.id) && input.id!==SEPARATOR_MODEL)throw new Error('未知模型');
  const modelId=input.id===SEPARATOR_MODEL?input.id:canonicalAsrModel(input.id);
  progress('正在下载并检查本地模型，首次下载可能需要几分钟…');
  const value=await executePython(root,'manage_models.py',['install','--model',modelId],signal,{allowNetwork:true});
  return JSON.parse(value.trim().split('\n').at(-1));
}));
handle('draft:save', input => transaction(() => {
  if (input.revision !== state.revision) throw new Error('工作区已更新，请重新载入后再保存');
  state.text = cleanText(input.text); state.title = cleanText(input.title, 300);
  state.source = ['paste', 'model', 'asr','website'].includes(input.source) ? input.source : 'paste';
  if(state.importedSubtitles?.text!==state.text)state.importedSubtitles=null;
  state.revision += 1;
  return publicState();
}));
handle('lyrics:import', async () => {
  const result = await dialog.showOpenDialog(window, {properties: ['openFile'], filters: [{name: '歌词文本', extensions: ['txt']} ]});
  if (result.canceled) return null;
  if ((await stat(result.filePaths[0])).size > 400000) throw new Error('歌词文件过大');
  return cleanText(await readFile(result.filePaths[0], 'utf8'));
});
handle('subtitles:import', async () => {
  if(active || !state.video?.metadata)throw new Error('请先检测视频并等待当前任务完成');
  const selected=await dialog.showOpenDialog(window,{properties:['openFile'],filters:[{name:'时间轴字幕',extensions:['srt','lrc','ass']}]});
  if(selected.canceled)return null;
  if((await stat(selected.filePaths[0])).size>400000)throw new Error('字幕文件过大');
  const parsed=parseSubtitles(await readFile(selected.filePaths[0],'utf8'),path.extname(selected.filePaths[0]).toLowerCase(),state.video.metadata.durationUs);
  return transaction(()=>{state.importedSubtitles={...parsed,videoId:state.video.id};state.text=parsed.text;state.source='paste';state.revision+=1;return publicState();});
});
let pendingVideos=null;
handle('video:pick', async () => {
  if (active) throw new Error('请先完成或取消正在运行的任务');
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
  });
});

handle('video:inspect', () => task(async signal => {
  if (!state.video) throw new Error('请先导入 MV');
  const video = {...state.video};
  progress('正在检测 '+video.name, 0);
  const metadata = JSON.parse(await runPython('inspect_media.py', [video.path], signal, {onProgress:update=>{
    progress((update.message||'正在检测素材')+' · '+video.name, typeof update.ratio==='number'?update.ratio:null);
  }}));
  signal.throwIfAborted();
  return transaction(() => {
    state.video = {...video, id: video.metadata?.sha256 && video.metadata.sha256 !== metadata.sha256 ? randomUUID() : video.id, metadata};
    return publicState().video;
  });
}));
handle('generation:start', input => task(async signal => {
  if (!state.video || input.videoId !== state.video.id || input.revision !== state.revision || cleanText(input.text) !== state.text) throw new Error('素材或歌词已变化，请保存当前草稿后再生成');
  const options = generationOptions(input.options);
  const importedCues=state.importedSubtitles?.videoId===state.video.id && state.importedSubtitles.text===state.text ? state.importedSubtitles.cues : undefined;
  if(state.review)await transaction(()=>{state.reviewHistory={...state.reviewHistory,[state.review.generationId]:state.review};});
  const result = await generateArtifacts({root, storage, video: structuredClone(state.video), text: state.text, options, signal, runPython, importedCues,
    publish: async result => {
      await transaction(() => { state.generation = result; });
      if (!window.isDestroyed()) window.webContents.send('generation:progress', publicGeneration(result));
      const current = result.phases.find(p => p.status === 'running');
      const hints={media:'正在核对素材是否变化…',readings:'正在生成平假名读音…',separation:'正在分离人声和伴奏，这一步通常最久…',alignment:'正在对齐演唱时间…'};
      progress(current ? (hints[current.id]||current.label+'…') : '');
    },
  });
  return publicGeneration(result);
}));
handle('generation:reveal', async input => {
  if (!state.generation || input.id !== state.generation.id) throw new Error('生成记录不存在');
  const directory = path.join(storage, 'generations', state.generation.id);
  if (path.dirname(directory) !== path.join(storage, 'generations')) throw new Error('生成记录路径不正确');
  await accessResult(directory);
  shell.showItemInFolder(path.join(directory, 'result.json')); return true;
});
async function accessResult(directory) { await stat(path.join(directory, 'result.json')); }

handle('review:open', input => transaction(() => {
  if(active)throw new Error('请等待当前任务完成');
  if(state.review) state.reviewHistory={...state.reviewHistory,[state.review.generationId]:state.review};
  state.review=openReview(state,input.generationId);
  return state.review;
}));
handle('review:save', input => transaction(() => {
  if(active)throw new Error('请等待当前任务完成');
  state.review=validateReview(state,input);
  state.reviewHistory={...state.reviewHistory,[state.review.generationId]:state.review};
  return state.review;
}));
handle('review:refine', input=>task(async signal=>{
  const generation=requireCurrentGeneration(state,input.generationId);
  if(!state.review||state.review.revision!==input.revision)throw new Error('请先保存当前校对');
  const index=state.review.lines.findIndex(line=>line.id===input.lineId),line=state.review.lines[index];
  if(!line||line.startUs===null||line.endUs===null||line.startUs>=line.endUs)throw new Error('请先填写本句大致起止时间');
  // Search the whole gap between neighbors. A start that is several seconds late
  // cannot be recovered if the window only looks one second before the current time.
  const previousEnd=state.review.lines[index-1]?.endUs;
  const nextStart=state.review.lines[index+1]?.startUs;
  const startUs=Math.max(0,Number.isSafeInteger(previousEnd)?previousEnd:line.startUs-1_000_000);
  const endUs=Math.min(state.video.metadata.durationUs,Number.isSafeInteger(nextStart)?nextStart:line.endUs+1_000_000);
  if(startUs>=endUs||endUs-startUs>60_000_000)throw new Error('请先将本句大致时间调整到 60 秒以内，且不与邻句重叠');
  const directory=path.join(storage,'refinements',randomUUID());await mkdir(directory,{recursive:true});
  let audio=path.join(storage,'generations',generation.id,'stems/vocals.wav');
  if(!generation.artifacts.some(a=>a.name==='vocals.wav')) {
    audio=path.join(storage,'generations',generation.id,'prepared/audio.wav');
    try {await stat(audio);}catch{await runPython('prepare_audio.py',[state.video.path,path.join(directory,'prepared')],signal);audio=path.join(directory,'prepared/audio.wav');}
  }
  const request=path.join(directory,'request.json');
  await writeFile(request,JSON.stringify({line,startUs,endUs,audio,model:generation.options.model}),{mode:0o600});
  progress('正在复用已有音轨，只校准选中句子的时间…');
  await runPython('refine_line.py',[request],signal);signal.throwIfAborted();
  return JSON.parse(await readFile(path.join(directory,'proposal.json'),'utf8'));
}));
handle('review:media', async input => {
  const generation=requireCurrentGeneration(state,input.generationId);
  mediaTokens.clear();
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
  const review=structuredClone(requireExportable(state,input));
  const generation=structuredClone(state.generation), video=structuredClone(state.video);
  const suggested=(state.projectName||state.title||'seiko').replace(/[\\/:*?"<>|]/g,' ').trim()||'seiko';
  const selected=await dialog.showSaveDialog(window,{defaultPath:path.join(app.getPath('downloads'),`${suggested}-字幕.mp4`),filters:[{name:'字幕视频',extensions:['mp4']}]});
  if(selected.canceled||!selected.filePath)return null;
  const destination=selected.filePath.toLowerCase().endsWith('.mp4')?selected.filePath:selected.filePath+'.mp4';
  signal.throwIfAborted();
  const directory=path.join(storage,'exports',randomUUID());await mkdir(directory,{recursive:true});
  const snapshot={video,review,generation:{id:generation.id,lines:generation.lines},title:state.title};
  if(review.audio==='instrumental') {
    snapshot.instrumental=path.join(storage,'generations',generation.id,'stems/instrumental.wav');
    const report=JSON.parse(await readFile(path.join(storage,'generations',generation.id,'stems/report.json'),'utf8'));
    snapshot.instrumentalSha256=report.artifacts.find(a=>a.file==='instrumental.wav')?.sha256;
    if(!snapshot.instrumentalSha256)throw new Error('伴奏校验记录缺失，请重新生成');
  }
  const snapshotPath=path.join(directory,'snapshot.json');await writeFile(snapshotPath,JSON.stringify(snapshot,null,2),{mode:0o600});
  progress('正在检查字幕布局，随后开始渲染成片…');
  await runPython('export_review.py',[snapshotPath,destination,'--replace'],signal);
  const record={generationId:generation.id,revision:review.revision,path:destination};
  await transaction(()=>{state.exportRecord=record;});
  shell.showItemInFolder(destination);
  return {generationId:generation.id,revision:review.revision,name:path.basename(destination)};
}));
handle('review:reveal-export', () => {
  if(!state.exportRecord)throw new Error('尚未导出视频');
  shell.showItemInFolder(state.exportRecord.path);return true;
});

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
      const audio=Buffer.alloc(32044);audio.write('RIFF');audio.writeUInt32LE(32036,4);audio.write('WAVEfmt ',8);audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22);audio.writeUInt32LE(16000,24);audio.writeUInt32LE(32000,28);audio.writeUInt16LE(2,32);audio.writeUInt16LE(16,34);audio.write('data',36);audio.writeUInt32LE(32000,40);
      try {await requestModel(profile,await secret(profile),{audio},{signal});}
      catch(error){if(error.message!=='音频模型没有识别出文字')throw error;}
    }
    return {message:'实际接口请求成功；此测试不代表日语歌曲识别质量'};
  } finally {clearTimeout(timeout);}
}));
handle('lyrics:search',input=>task(async signal=>{
  const title=cleanText(input.title,300).trim();if(!title)throw new Error('请填写歌名');
  const directory=path.join(storage,'sources',randomUUID());
  progress('正在查询 UtaTen 歌词来源…');
  await executePython(root,'lyrics_source.py',['--title',title,'--output',directory],signal,{allowNetwork:true});
  const result=JSON.parse(await readFile(path.join(directory,'result.json'),'utf8'));
  return {status:result.status,candidates:result.candidates};
}));
handle('lyrics:fetch',input=>task(async signal=>{
  const url=new URL(input.url);
  if(url.origin!=='https://utaten.com'||!/^\/lyric\/[A-Za-z0-9]+\/$/.test(url.pathname)||url.search||url.hash)throw new Error('请使用 UtaTen 歌词详情链接');
  const directory=path.join(storage,'sources',randomUUID());progress('正在读取歌词候选…');
  await executePython(root,'lyrics_source.py',['--url',url.href,'--output',directory],signal,{allowNetwork:true});
  const result=JSON.parse(await readFile(path.join(directory,'result.json'),'utf8'));
  if(result.status!=='candidate')throw new Error('歌词来源暂时不可用，可以继续粘贴歌词或从音轨听写');
  return candidate(result.candidate.lines.map(l=>l.surface).join('\n'),'website',cleanText(input.text),{url:url.href,evidence:'website-unverified'});
}));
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
}));
handle('audio:transcribe', input => task(async signal => {
  if (!state.video || input.videoId !== state.video.id) throw new Error('请先导入视频');
  const video = {...state.video};
  const baseText = cleanText(input.text);
  const job = path.join(storage, 'jobs', randomUUID());
  await mkdir(job, {recursive: true});
  progress('正在从视频提取音频…');
  await runPython('prepare_audio.py', [video.path, path.join(job, 'prepared')]);
  const audio = path.join(job, 'prepared/audio.wav');
  if (signal.aborted) throw new Error('任务已取消');
  if (input.profileId === 'local') {
    if (!isAsrModel(input.localModel)) throw new Error('未知本地模型');
    const localModel = canonicalAsrModel(input.localModel);
    progress('本地模型正在识别日语演唱…');
    await runPython('transcribe_local.py', [audio, path.join(job, 'asr'), '--model', localModel]);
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
}));
handle('job:cancel', () => { active?.controller.abort();  return true; });
handle('lyrics:export', async input => {
  const text = cleanText(input.text);
  if (!lyricLines(text).length) throw new Error('请先输入歌词');
  const result = await dialog.showSaveDialog(window, {defaultPath: 'lyrics.txt', filters: [{name: '歌词文本', extensions: ['txt']}]});
  if (result.canceled) return false;
  await writeFile(result.filePath, text, 'utf8'); return true;
});
await window.loadURL(uiUrl);
console.info('seiko: desktop page loaded');
app.on('window-all-closed', () => {});
let stoppingForQuit = false;
app.on('before-quit', event => {
  if (!active) return;
  event.preventDefault();
  if (stoppingForQuit) return;
  const answer = dialog.showMessageBoxSync({type: 'question', buttons: ['继续处理', '停止任务并退出'],
    defaultId: 0, cancelId: 0, message: '本地任务正在运行', detail: '停止后会保留已完成的阶段，未保存的文字请先返回工作区保存。'});
  if (answer !== 1) return;
  stoppingForQuit = true;
  const job = active; job.controller.abort();
  job.finished.then(() => { stoppingForQuit = false; app.quit(); });
});
window.on('closed', async () => {
  const job = active;
  job?.controller.abort();
  if (job) await job.finished;
  app.quit();
});
}
main().catch(error => {
  console.error('seiko startup failed:', error.message);
  app.exit(1);
});
