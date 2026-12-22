// 覆盖：项目库（library）的迁移、读写、艺术家文件夹分组，以及路径安全。
// 这些测试不启动 Electron 窗口，只测 Node 侧项目库。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,readFile,symlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {initialize,checkLibrary,projectFolder,createSong,blank,readSong,saveSong,listSongs,listFolders,projectName,createFolder,renameFolder,moveSong} from '../electron/library.mjs';

const folder=()=>mkdtemp(path.join(os.tmpdir(),'seiko-library-'));
// 从旧 workspace.json 迁到项目库时：原文不动、账号配置不进歌曲、空项目有名字、生成音轨按内容复制。
test('migration preserves original, separates profiles, names empty songs and copies generated tracks',async()=>{
  const base=await folder(),id=randomUUID();
  const old={...blank(),profiles:[{secret:'private'}],songs:[blank()],generation:{id}};
  const raw=JSON.stringify(old);
  await writeFile(path.join(base,'workspace.json'),raw);
  await mkdir(path.join(base,'generations',id),{recursive:true});
  await writeFile(path.join(base,'generations',id,'track'),'music');
  const {root}=await initialize(base);
  assert.equal(await readFile(path.join(base,'workspace.json'),'utf8'),raw);
  assert.equal((await initialize(base)).root,root);
  const items=await listSongs(root);
  assert.equal(items.length,2);
  assert.notEqual(items[0].name,items[1].name);
  const key=items.find(x=>x.name==='未命名项目 1').id;
  const dir=await projectFolder(root,key);
  const song=await readSong(root,key);
  assert.equal(song.profiles,undefined);
  assert.equal(song.songs,undefined);
  const copy=await createSong(root,song,'副本',dir);
  await writeFile(path.join(dir,'generations',id,'track'),'changed');
  assert.equal(await readFile(path.join(root,copy,'generations',id,'track'),'utf8'),'music');
});
// 改项目名不能改歌曲标题；project.json 损坏时要从上次完好的自动保存恢复。
test('project rename leaves song title intact and recovers from a damaged autosave',async()=>{
  const {root}=await initialize(await folder());
  const id=await createSong(root,{...blank(),title:'original'},'first');
  const dir=await projectFolder(root,id);
  const song=await readSong(root,id);
  await saveSong(dir,{...song,projectName:'renamed'});
  assert.equal((await readSong(root,id)).title,'original');
  await writeFile(path.join(dir,'project.json'),'{');
  assert.equal((await readSong(root,id)).projectName,'first');
  assert.equal((await readSong(root,id)).projectName,'first');
});
// 歌曲可以按艺术家分到文件夹；移动或重命名文件夹后，项目 ID 保持不变。
test('songs can be grouped into artist folders without changing project ids',async()=>{
  const {root}=await initialize(await folder());
  await createFolder(root,'米津玄師');
  const first=await createSong(root,blank(),'Lemon',undefined,false,'米津玄師');
  const second=await createSong(root,blank(),'Peace Sign');
  assert.equal((await listFolders(root))[0].name,'米津玄師');
  assert.equal((await listFolders(root))[0].count,1);
  assert.equal((await listSongs(root)).find(item=>item.id===first).folder,'米津玄師');
  assert.equal((await listSongs(root)).find(item=>item.id===second).folder,null);
  await moveSong(root,second,'米津玄師');
  assert.equal((await readSong(root,second)).projectName,'Peace Sign');
  assert.equal((await listFolders(root))[0].count,2);
  await renameFolder(root,'米津玄師','米津');
  assert.equal((await listSongs(root)).find(item=>item.id===first).folder,'米津');
  assert.equal(await projectFolder(root,first),path.join(root,'米津',first));
});
// 空名字、无关目录、符号链接和路径穿越都不能当作合法项目库位置。
test('reject blank names, unrelated directories, symlinks and traversal',async()=>{
  const base=await folder(),id=randomUUID();
  assert.throws(()=>projectName('  '));
  await symlink(await folder(),path.join(base,id));
  await assert.rejects(projectFolder(base,id));
  await assert.rejects(projectFolder(base,'..'));
  await assert.rejects(checkLibrary(base,true));
});
