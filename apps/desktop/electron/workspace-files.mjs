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

/**
 * 把 state 原子写入 storage/<name>.json。
 *
 * 输入：
 * - storage：目录，例如项目文件夹或应用数据根。
 * - state：可 JSON 序列化的对象。
 * - name：文件名前缀，默认 'workspace'；项目用 'project'，项目库索引用 'library'。
 *
 * 输出：无返回值；失败抛错。
 *
 * 为什么这样写：
 * - 若已有主文件且能 JSON.parse，先把它备份成 <name>.backup.json，再写新内容。
 *   备份同样走「临时文件 + rename」，避免备份写到一半。
 * - 主文件不存在（ENOENT）是首次写入，跳过备份；其它读错误直接抛出，避免把坏文件当不存在。
 * - 新内容写到 state-<uuid>.tmp 再 rename 成正式名，这就是 atomic save。
 */
export async function writeWorkspace(storage,state,name='workspace') {
  await mkdir(storage,{recursive:true});
  const file=path.join(storage,`${name}.json`),temp=path.join(storage,`state-${randomUUID()}.tmp`);
  try {
    const previous=await readFile(file);
    JSON.parse(previous.toString());
    const backup=path.join(storage,`${name}.backup.tmp`);
    await writeFile(backup,previous,{mode:0o600});await rename(backup,path.join(storage,`${name}.backup.json`));
  } catch(error){if(error.code!=='ENOENT')throw error;}
  await writeFile(temp,JSON.stringify(state,null,2),{mode:0o600});await rename(temp,file);
}

/**
 * 读取 storage/<name>.json；主文件损坏时回退到备份。
 *
 * 输入：storage 目录；name 默认 'workspace'。
 * 输出：{state, recovered}。recovered 为 true 表示本次是从 backup 读出来的。
 *
 * 为什么这样检查：
 * - 主文件 ENOENT 表示从未写过，直接抛给调用方（initialize / readSong 各自处理）。
 * - 主文件存在但 JSON 坏了，才读 backup。
 * - 损坏的主文件改名为 <name>.corrupt-<uuid>.json 而不是覆盖，方便事后人工恢复。
 */
export async function loadWorkspace(storage,name='workspace') {
  try {return {state:JSON.parse(await readFile(path.join(storage,`${name}.json`),'utf8')),recovered:false};}
  catch(error) {
    if(error.code==='ENOENT')throw error;
    const state=JSON.parse(await readFile(path.join(storage,`${name}.backup.json`),'utf8'));
    // Preserve the corrupt bytes for recovery rather than overwrite them.
    await rename(path.join(storage,`${name}.json`),path.join(storage,`${name}.corrupt-${randomUUID()}.json`));
    return {state,recovered:true};
  }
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
