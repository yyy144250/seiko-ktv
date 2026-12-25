/**
 * 本文件负责工作区 JSON 的原子写入、损坏恢复，以及可清理的临时缓存统计。
 *
 * 在应用中的位置：
 * - library.mjs 用 writeWorkspace / loadWorkspace 读写 library.json 和每个项目的 project.json；
 * - main.mjs 的 cache:info / cache:clear 调用 temporaryCache。
 *
 * 给 Go/Node 读者的概念：
 * - Node 的 fs/promises 与 Go 的 os 包类似，但 rename 在同一文件系统上是原子替换：
 *   先写临时文件再 rename 到目标名，进程中途崩溃时目标文件要么是旧完整内容，要么是新完整内容。
 * - mode: 0o600 表示仅当前用户可读写，避免同机其他账户读到项目草稿。
 * - 这里不引入 Electron API，纯 Node 文件操作，主进程和测试都可以直接调用。
 */

import {mkdir,readFile,writeFile,rename,readdir,stat,rm,lstat} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// 临时文件与正式文件放在同一目录。写入或刷新失败时，旧文件仍然可读。
async function atomicWrite(file, bytes) {
  const temp = path.join(path.dirname(file), 'state-' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, bytes, {mode: 0o600, flag: 'wx', flush: true});
    await rename(temp, file);
  } finally {
    await rm(temp, {force:true}).catch(() => {});
  }
}

export async function writeWorkspace(storage,state,name='workspace') {
  await mkdir(storage,{recursive:true});
  const file=path.join(storage,`${name}.json`);
  const bytes=JSON.stringify(state,null,2);
  let previous;
  try { previous=await readFile(file); }
  catch(error){if(error.code!=='ENOENT')throw error;}
  if(previous){
    JSON.parse(previous.toString());
    await atomicWrite(path.join(storage,`${name}.backup.json`),previous);
  }
  await atomicWrite(file,bytes);
}

// 只有缺失、语法损坏或校验明确返回 false 才尝试备份。权限、版本和项目身份错误必须报出。
// 先验证备份，再保留原始字节并原子恢复主文件，避免第二次启动时主文件和备份同时丢失。
export async function loadWorkspace(storage,name='workspace',{
  validate=()=>true, onRestore=()=>{}, readOnly=false,
}={}) {
  const file=path.join(storage,`${name}.json`);
  let original;
  try {original=await readFile(file);}
  catch(error){if(error.code!=='ENOENT')throw error;}
  if(original){
    let parsed;
    try {parsed=JSON.parse(original.toString());}
    catch(error){if(!(error instanceof SyntaxError))throw error;}
    if(parsed!==undefined && validate(parsed))return {state:parsed,recovered:false};
  }
  let state;
  try {
    state=JSON.parse(await readFile(path.join(storage,`${name}.backup.json`),'utf8'));
    if(!validate(state))throw new Error('备份格式不正确');
  } catch(error) {
    throw new Error(`${name}.json 损坏或缺失，备份不可用，已保留现有文件`,{cause:error});
  }
  if(!readOnly){
    onRestore(state);
    if(original)await writeFile(path.join(storage,`${name}.corrupt-${randomUUID()}.json`),original,{mode:0o600,flag:'wx',flush:true});
    await atomicWrite(file,JSON.stringify(state,null,2));
  }
  return {state,recovered:true};
}

/**
 * 递归统计目录字节数。跳过符号链接，避免跟随到项目外或形成环。
 * 输入：directory 绝对路径。输出：普通文件大小之和。
 */
async function bytes(directory) {
  let size=0;
  for(const entry of await readdir(directory,{withFileTypes:true})) {
    if(entry.isSymbolicLink())continue;
    const file=path.join(directory,entry.name);
    size+=entry.isDirectory()?await bytes(file):(await stat(file)).size;
  }
  return size;
}

/**
 * 统计（可选清理）当前项目里的临时缓存。
 *
 * 输入：storage 为当前项目目录；clear 为 true 时删除这些临时目录。
 * 输出：{bytes, folders, cleared}。folders 是实际存在的临时目录个数。
 *
 * 为什么只动 jobs / sources / refinements：
 * - jobs：听写中间音频；sources：歌词网站抓取页面；refinements：尚未应用的单句微调提案。
 * - generations、校对、导出成片、模型都不在这里，避免用户点「清理缓存」丢掉成果。
 * - 若某个临时目录本身是符号链接则跳过，防止 rm 跟到项目外。
 */
// Keep generations/reviews/exports/models. Only ephemeral source fetches,
// transcription jobs and unapplied refinement proposals are removable here.
export async function temporaryCache(storage,clear=false) {
  let total=0,count=0;
  for(const name of ['jobs','sources','refinements']) {
    const folder=path.join(storage,name);
    try {if((await lstat(folder)).isSymbolicLink())continue;total+=await bytes(folder);count++;if(clear)await rm(folder,{recursive:true});}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return {bytes:total,folders:count,cleared:clear};
}
