import {randomUUID} from 'node:crypto';
import {cp,lstat,mkdir,readFile,readdir,rename,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {loadWorkspace,writeWorkspace} from './workspace-files.mjs';
import {sameGenerationInput} from './generation.mjs';
import {cleanText} from './domain.mjs';

const marker='.seiko-library';
const folderMarker='.seiko-folder';
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function projectName(value){
  const name=cleanText(value,100).trim();
  if(!name || /[\x00-\x1f]/.test(name))throw new Error('请输入有效的项目名称');
  return name;
}
export function folderName(value){
  const name=projectName(value);
  if(name.startsWith('.') || /[\\/]/.test(name) || uuid.test(name))throw new Error('请输入有效的文件夹名称');
  return name;
}
export function blank(){
  return {version:1,revision:0,title:'',text:'',source:'paste',video:null,candidates:[]};
}
async function exists(file){
  try {await lstat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}
}
export async function checkLibrary(folder,create=false){
  if(create){
    await mkdir(folder,{recursive:true,mode:0o700});
    if((await readdir(folder)).every(n=>n==='.DS_Store'))
      await writeFile(path.join(folder,marker),'seiko-v1',{flag:'wx'});
  }
  if(!(await lstat(folder)).isDirectory() || await readFile(path.join(folder,marker),'utf8')!=='seiko-v1')
    throw new Error('请选择空文件夹，或已有的 seiko 项目库');
}
async function isDirectory(folder){
  try{return (await lstat(folder)).isDirectory();}catch(e){if(e.code==='ENOENT')return false;throw e;}
}
export async function collectionPath(root,name){
  if(name==null || name==='')return root;
  const folder=path.join(root,folderName(name));
  if(!await isDirectory(folder))throw new Error('文件夹不存在');
  return folder;
}
export function collectionOf(root,projectDir){
  const parent=path.dirname(projectDir);
  return parent===root?null:path.basename(parent);
}
export async function projectFolder(root,id){
  if(typeof id!=='string'||!uuid.test(id))throw new Error('项目编号无效');
  const direct=path.join(root,id);
  if(await isDirectory(direct))return direct;
  for(const name of await readdir(root)){
    if(name.startsWith('.')||uuid.test(name))continue;
    const nested=path.join(root,name,id);
    if(await isDirectory(nested))return nested;
  }
  throw new Error('无法打开项目目录');
}
export async function saveSong(folder,song){
  const {profiles,songs,projectFolder,...data}=song;
  await writeWorkspace(folder,data,'project');
}
export async function readSong(root,id){
  const folder=await projectFolder(root,id);
  const {state,recovered}=await loadWorkspace(folder,'project');
  if(state.projectId!==id || state.version!==1 || !Array.isArray(state.candidates))throw new Error('项目文件格式不正确');
  cleanText(state.text);
  if(state.generation && !uuid.test(state.generation.id))throw new Error('生成记录编号无效');
  if(recovered)await saveSong(folder,state);
  return state;
}
export async function createSong(root,song,name,source,legacy=false,folder=null){
  const projectId=randomUUID(),temp=path.join(root,'.creating-'+projectId);
  const parent=await collectionPath(root,folder);
  await mkdir(temp,{mode:0o700});
  const data={...song,projectId,projectName:projectName(name)};
  if(source){
    const files=legacy ? [] : ['cover.jpg','generations','exports'];
    if(legacy){
      for(const id of new Set([song.generation?.id,...Object.keys(song.reviewHistory??{})])){
        if(id && uuid.test(id))files.push('generations/'+id);
      }
    }
    for(const file of files){
      const from=path.join(source,file);
      if(await exists(from))await cp(from,path.join(temp,file),{recursive:true,filter:async f=>!(await lstat(f)).isSymbolicLink()});
    }
  }
  await saveSong(temp,data);
  await rename(temp,path.join(parent,projectId));
  return projectId;
}
async function songIdsIn(folder){
  const ids=[];
  for(const id of await readdir(folder)){
    if(uuid.test(id) && await isDirectory(path.join(folder,id)))ids.push(id);
  }
  return ids;
}
export async function listFolders(root){
  const items=[];
  for(const name of await readdir(root)){
    if(name.startsWith('.')||uuid.test(name))continue;
    const folder=path.join(root,name);
    if(!await isDirectory(folder))continue;
    const marked=await exists(path.join(folder,folderMarker));
    const ids=await songIdsIn(folder);
    if(!marked && !ids.length)continue;
    const edited=(await stat(folder)).mtimeMs;
    items.push({name,count:ids.length,edited});
  }
  return items.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
}
export async function createFolder(root,name){
  const folder=folderName(name);
  const dir=path.join(root,folder);
  if(await exists(dir))throw new Error('已有同名文件夹或项目');
  await mkdir(dir,{mode:0o700});
  await writeFile(path.join(dir,folderMarker),'seiko-folder',{flag:'wx'});
  return folder;
}
export async function renameFolder(root,from,to){
  const source=await collectionPath(root,from);
  if(source===root)throw new Error('不能重命名项目库根目录');
  const targetName=folderName(to);
  const target=path.join(root,targetName);
  if(source===target)return targetName;
  if(await exists(target))throw new Error('已有同名文件夹或项目');
  await rename(source,target);
  return targetName;
}
export async function moveSong(root,id,folder){
  const current=await projectFolder(root,id);
  const parent=await collectionPath(root,folder);
  const next=path.join(parent,id);
  if(current===next)return next;
  if(await exists(next))throw new Error('目标文件夹里已有这个项目');
  await rename(current,next);
  return next;
}
async function songCard(root,id,folderName){
  try{
    const folder=await projectFolder(root,id);
    const song=await readSong(root,id);
    const edited=(await stat(path.join(folder,'project.json'))).mtimeMs;
    const current=sameGenerationInput(song.generation,song.video,song.text);
    const review=current&&song.review?.generationId===song.generation.id?song.review:null;
    const lines=review?.lines??[];
    const exported=review&&song.exportRecord?.revision===review.revision&&song.exportRecord.generationId===review.generationId;
    const stage=exported?'已导出':lines.length?'校对中':current&&song.generation.lines?.length?'已生成':
      song.text?'歌词已保存':song.video?'已导入':'待导入';
    const image=path.join(folder,'cover.jpg');
    let cover;
    if(await exists(image)){
      const info=await lstat(image);
      if(info.isFile()&&info.size<500000)cover='data:image/jpeg;base64,'+(await readFile(image)).toString('base64');
    }
    return {id,name:song.projectName,video:song.video?.name,edited,stage,cover,folder:folderName,
      confirmed:lines.filter(l=>l.confirmed).length,total:lines.length};
  }catch{return {id,name:'无法读取 · '+id.slice(0,8),stage:'请检查项目文件',edited:0,broken:true,folder:folderName};}
}
export async function listSongs(root){
  const items=[];
  for(const id of await songIdsIn(root))items.push(await songCard(root,id,null));
  for(const folder of await listFolders(root)){
    for(const id of await songIdsIn(path.join(root,folder.name)))items.push(await songCard(root,id,folder.name));
  }
  return items.sort((a,b)=>b.edited-a.edited);
}

// Build the library out of sight. The original v1 workspace remains untouched.
export async function initialize(base){
  const root=path.join(base,'Projects');
  if(await exists(path.join(base,'library.json'))){
    const {state,recovered}=await loadWorkspace(base,'library');
    if(recovered)await writeWorkspace(base,state,'library');
    return state;
  }
  let old;
  if(await exists(path.join(base,'workspace.json'))){
    old=(await loadWorkspace(base)).state;
    if(old.version!==1||!Array.isArray(old.profiles)||!Array.isArray(old.candidates))throw new Error('旧工作区格式无法识别');
  }
  if(!await exists(root)){
    const temp=root+'-'+randomUUID();
    await checkLibrary(temp,true);
    if(old){
      const {profiles,songs=[],...current}=old;
      let n=0;
      for(const song of [current,...songs]){
        const name=song.title?.trim()||song.video?.name||'未命名项目 '+(++n);
        await createSong(temp,song,name.slice(0,100),base,true);
      }
    }
    await rename(temp,root);
  }
  await checkLibrary(root);
  const config={root,profiles:old?.profiles??[]};
  await writeWorkspace(base,config,'library');
  return config;
}
