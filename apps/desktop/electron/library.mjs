/**
 * 本文件管理磁盘上的「项目库」：库根目录、分组文件夹、单个项目的创建/读取/列表/移动。
 *
 * 在应用中的位置：
 * - main.mjs 启动时 initialize，之后 library:list / library:action 调用这里的函数；
 * - 每个项目是一个以 UUID 命名的目录，内含 project.json；库根本身用 .seiko-library 标记。
 *
 * 给 Go/Node 读者的概念：
 * - 项目 id 必须是 UUID，目录名也是 UUID，避免把用户起的中文名直接当路径。
 * - lstat 不跟随符号链接，用来拒绝把链接目录当成项目。
 * - 创建项目先写到 .creating-<uuid> 再 rename 到最终位置，属于 atomic 目录切换：
 *   中途失败不会留下半个正式项目目录。
 * - 复制项目时 filter 掉符号链接，防止把库外文件拷进来。
 */

import {randomUUID} from 'node:crypto';
import {cp,lstat,mkdir,readFile,readdir,rename,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {loadWorkspace,writeWorkspace} from './workspace-files.mjs';
import {sameGenerationInput} from './generation.mjs';
import {cleanText} from './domain.mjs';
import {recoverInterrupted} from './recovery.mjs';

/** 库根标记文件。内容必须是 seiko-v1，用来区分「空文件夹」和「已有的 seiko 项目库」。 */
const marker='.seiko-library';
/** 用户分组文件夹的标记。即使文件夹暂时没有项目，有这个文件也会出现在列表里。 */
const folderMarker='.seiko-folder';
/** 项目目录名必须是小写 UUID。 */
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

/**
 * 规范化项目显示名。
 * 输入：用户输入。输出：trim 后的名字，最长 100。
 * 为什么拒绝控制字符：名字会进对话框和 project.json，不能含换行或 NUL。
 */
export function projectName(value){
  const name=cleanText(value,100).trim();
  if(!name || /[\x00-\x1f]/.test(name))throw new Error('请输入有效的项目名称');
  return name;
}

/**
 * 规范化分组文件夹名。
 * 输入：用户输入。输出：合法文件夹名。
 * 为什么额外限制：不能以点开头（避免隐藏目录），不能含路径分隔符，也不能长得像 UUID
 * （UUID 目录被保留给项目本身）。
 */
export function folderName(value){
  const name=projectName(value);
  if(name.startsWith('.') || /[\\/]/.test(name) || uuid.test(name))throw new Error('请输入有效的文件夹名称');
  return name;
}

/**
 * 新建空白项目的初始 state。
 * 输出：version 1、revision 0、无视频、无候选的草稿对象。
 */
export function blank(){
  return {version:1,revision:0,title:'',text:'',source:'paste',video:null,candidates:[]};
}

/** 路径是否存在。ENOENT 返回 false，其它错误继续抛出。 */
async function exists(file){
  try {await lstat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}
}

/**
 * 确认 folder 是可用的项目库；create 为 true 时允许把空目录初始化成库。
 *
 * 输入：folder 路径；create 表示「用户刚选了一个目录，若为空则写成新库」。
 * 输出：无。不合法则抛错。
 *
 * 为什么这些检查存在：
 * - 创建时只接受空目录（忽略 .DS_Store），并用 flag:'wx' 写入标记，避免覆盖已有文件。
 * - 无论是否新建，最终都必须是目录且标记内容为 seiko-v1。
 */
export async function checkLibrary(folder,create=false){
  if(create){
    await mkdir(folder,{recursive:true,mode:0o700});
    if((await readdir(folder)).every(n=>n==='.DS_Store'))
      await writeFile(path.join(folder,marker),'seiko-v1',{flag:'wx'});
  }
  if(!(await lstat(folder)).isDirectory() || await readFile(path.join(folder,marker),'utf8')!=='seiko-v1')
    throw new Error('请选择空文件夹，或已有的 seiko 项目库');
}

/** 路径存在且为目录。ENOENT 视为 false。 */
async function isDirectory(folder){
  try{return (await lstat(folder)).isDirectory();}catch(e){if(e.code==='ENOENT')return false;throw e;}
}

/**
 * 把分组名解析成绝对路径。null/空字符串表示库根。
 * 输入：root、name。输出：目录路径。文件夹不存在则抛错。
 */
export async function collectionPath(root,name){
  if(name==null || name==='')return root;
  const folder=path.join(root,folderName(name));
  if(!await isDirectory(folder))throw new Error('文件夹不存在');
  return folder;
}

/**
 * 由项目目录反推它所属的分组名。
 * 输入：库根、项目目录。输出：分组名；若项目直接在库根下则 null。
 */
export function collectionOf(root,projectDir){
  const parent=path.dirname(projectDir);
  return parent===root?null:path.basename(parent);
}

/**
 * 按项目 id 查找目录。先看库根下的 <id>，再扫各分组文件夹。
 * 输入：root、id。输出：项目目录绝对路径。
 * 为什么先校验 UUID：防止 id 里带 ../ 走出库根。
 */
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

/**
 * 把当前歌曲 state 写入项目目录的 project.json。
 * 会剥掉 profiles / songs / projectFolder 这些不属于单曲文件的字段。
 * 实际落盘走 writeWorkspace 的原子写入和备份。
 */
export async function saveSong(folder,song){
  const {profiles,songs,projectFolder,...data}=song;
  await writeWorkspace(folder,data,'project');
}

/**
 * 读取并校验一个项目。
 * 输入：库根、项目 id。输出：project state。
 * 为什么检查 projectId/version/candidates/generation.id：防止打开损坏或被替换的 JSON。
 * 只恢复同项目的有效备份。未知版本或文件身份不符时拒绝降级覆盖。
 */
export async function readSong(root,id){
  const folder=await projectFolder(root,id);
  const {state}=await loadWorkspace(folder,'project',{
    validate(song) {
      if (song?.version != null && song.version !== 1) throw new Error('不支持此项目版本');
      if (song?.projectId != null && song.projectId !== id) throw new Error('项目编号不匹配');
      if (song?.projectId !== id || song.version !== 1 || !Array.isArray(song.candidates)) return false;
      if (song.generation && !uuid.test(song.generation.id)) return false;
      try { cleanText(song.text); } catch { return false; }
      return true;
    },
    onRestore(song) {song.recoveredFromBackup=true;},
  });
  // 列出项目也会经过这里。仅在内存中标记，避免扫描项目库时覆盖并发保存。
  recoverInterrupted(state.generation);
  return state;
}

/**
 * 创建一个新项目目录。
 *
 * 输入：
 * - root：库根。
 * - song：要写入的 state。
 * - name：显示名。
 * - source：若提供，则从该目录复制封面/生成结果/导出记录（复制项目或迁移旧工作区）。
 * - legacy：旧版单工作区迁移时，只复制仍被引用的 generations/<id>。
 * - folder：目标分组，null 表示库根。
 *
 * 输出：新 projectId。
 *
 * 为什么先写 .creating-<id> 再 rename：创建失败时不会在库里留下空 UUID 目录。
 */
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

/** 列出某目录下名字为 UUID 的项目子目录。 */
async function songIdsIn(folder){
  const ids=[];
  for(const id of await readdir(folder)){
    if(uuid.test(id) && await isDirectory(path.join(folder,id)))ids.push(id);
  }
  return ids;
}

/**
 * 列出库根下的分组文件夹。
 * 输出：[{name, count, edited}, ...]，按中文名称排序。
 * 没有 folderMarker 且内部也没有项目的普通目录会被忽略，避免把用户误放的文件夹当成组。
 */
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

/**
 * 在库根下新建空分组。
 * 输入：root、name。输出：规范化后的文件夹名。
 * 同名已存在则拒绝。写入 .seiko-folder 标记，空文件夹也能出现在列表中。
 */
export async function createFolder(root,name){
  const folder=folderName(name);
  const dir=path.join(root,folder);
  if(await exists(dir))throw new Error('已有同名文件夹或项目');
  await mkdir(dir,{mode:0o700});
  await writeFile(path.join(dir,folderMarker),'seiko-folder',{flag:'wx'});
  return folder;
}

/**
 * 重命名分组文件夹。
 * 不能重命名库根。目标名已存在则拒绝。source===target 时直接返回。
 */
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

/**
 * 把项目目录移动到另一分组（或库根）。
 * 输入：root、项目 id、目标 folder（null 表示库根）。输出：新路径。
 * 目标已有同 id 目录则拒绝，避免覆盖。
 */
export async function moveSong(root,id,folder){
  const current=await projectFolder(root,id);
  const parent=await collectionPath(root,folder);
  const next=path.join(parent,id);
  if(current===next)return next;
  if(await exists(next))throw new Error('目标文件夹里已有这个项目');
  await rename(current,next);
  return next;
}

/**
 * 生成项目列表里的一张卡片。读失败时返回 broken 卡片，避免整个列表因一个坏项目而失败。
 * stage 按导出 > 校对中 > 已生成 > 歌词已保存 > 已导入 > 待导入 的优先级显示。
 * 封面仅在普通文件且小于 500KB 时内联成 data URL，避免把巨大图片塞进 IPC。
 */
async function songCard(root,id,folderName){
  try{
    const folder=await projectFolder(root,id);
    const song=await readSong(root,id);
    const edited=(await stat(path.join(folder,'project.json'))).mtimeMs;
    const current=sameGenerationInput(song.generation,song.video,song.text);
    const review=current&&song.review?.generationId===song.generation.id?song.review:null;
    const lines=review?.lines??[];
    const exported=review&&song.exportRecord?.revision===review.revision&&song.exportRecord.generationId===review.generationId;
    const problem=current&&({partial:'部分失败',failed:'生成失败',cancelled:'已取消',interrupted:'已中断',running:'生成中'})[song.generation.status];
    const stage=exported?'已导出':problem?problem:lines.length?'校对中':current&&song.generation.lines?.length?'已生成':
      song.text?'歌词已保存':song.video?'已导入':'待导入';
    const image=path.join(folder,'cover.jpg');
    let cover;
    if(await exists(image)){
      const info=await lstat(image);
      if(info.isFile()&&info.size<500000)cover='data:image/jpeg;base64,'+(await readFile(image)).toString('base64');
    }
    return {id,name:song.projectName,video:song.video?.name,edited,stage,cover,folder:folderName,
      confirmed:lines.filter(l=>l.confirmed).length,total:lines.length,recoveredFromBackup:song.recoveredFromBackup===true};
  }catch{return {id,name:'无法读取 · '+id.slice(0,8),stage:'请检查项目文件',edited:0,broken:true,folder:folderName};}
}

/**
 * 列出库根和各分组下的全部项目卡片，按最近编辑时间倒序。
 * 输入：库根。输出：songCard 数组。
 */
export async function listSongs(root){
  const items=[];
  for(const id of await songIdsIn(root))items.push(await songCard(root,id,null));
  for(const folder of await listFolders(root)){
    for(const id of await songIdsIn(path.join(root,folder.name)))items.push(await songCard(root,id,folder.name));
  }
  return items.sort((a,b)=>b.edited-a.edited);
}

/**
 * 启动时准备项目库配置。
 *
 * 输入：base 为应用数据根（开发态 .local/desktop，打包后 appData/seiko）。
 * 输出：library.json 中的 {root, profiles}。
 *
 * 流程：
 * - 已有 library.json 则加载（必要时从 backup 恢复并写回）。
 * - 否则若存在旧版 workspace.json，先读出来做迁移。
 * - 若 Projects 尚不存在，在临时目录建库；有旧工作区则把当前歌曲和 songs 列表迁成独立项目。
 * - 最后写出 library.json。
 *
 * 旧 workspace.json 本身不会被改写，迁移失败时用户数据仍在原处。
 */
// Build the library out of sight. The original v1 workspace remains untouched.
export async function initialize(base){
  const root=path.join(base,'Projects');
  if(await exists(path.join(base,'library.json')) || await exists(path.join(base,'library.backup.json'))){
    const {state}=await loadWorkspace(base,'library',{
      validate: value => typeof value?.root==='string' && path.isAbsolute(value.root) && Array.isArray(value.profiles),
    });
    return state;
  }
  let old;
  if(await exists(path.join(base,'workspace.json')) || await exists(path.join(base,'workspace.backup.json'))){
    old=(await loadWorkspace(base,'workspace',{readOnly:true})).state;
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
