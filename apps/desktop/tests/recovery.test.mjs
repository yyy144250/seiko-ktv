import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, readdir, rm, writeFile, unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {initialize, createSong, blank, readSong, saveSong, listSongs} from '../electron/library.mjs';
import {generateArtifacts, hashFile, publicGeneration} from '../electron/generation.mjs';
import {previousGenerationId, restoreGeneration, recoverInterrupted} from '../electron/recovery.mjs';
import {openReview} from '../electron/review.mjs';
import {DEFAULT_ASR_MODEL} from '../shared/models.mjs';
import {writeWorkspace} from '../electron/workspace-files.mjs';
import {chooseExportPath} from '../electron/export-dialog.mjs';

async function project(t) {
  const base = await mkdtemp(path.join(os.tmpdir(),'seiko-recovery-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const {root} = await initialize(base);
  const id = await createSong(root, {...blank(),text:'初稿'},'测试');
  const storage = path.join(root,id);
  const file = path.join(storage,'project.json');
  const song = await readSong(root,id);
  await saveSong(storage,{...song,text:'更新'});
  return {base, root, id, file, storage, song};
}

test('missing project and library files are restored, and backup recovery stays visible on reopen',async t=>{
  const {base,root,id,file}=await project(t);
  await writeWorkspace(base,{root,profiles:[]},'library');
  await unlink(path.join(base,'library.json'));
  assert.equal((await initialize(base)).root,root);
  await unlink(file);
  const [card]=await listSongs(root);
  assert.equal(card.recoveredFromBackup,true);
  assert.equal((await readSong(root,id)).text,'初稿');
  assert.equal(JSON.parse(await readFile(file)).recoveredFromBackup,true);
});

test('validate before restoring, preserve corrupt bytes, never downgrade a newer or unrelated project',async t=>{
  const {root,id,storage,file,song}=await project(t);
  await writeFile(file,'{}');
  assert.equal((await readSong(root,id)).text,'初稿');
  const copy=(await readdir(storage)).find(name=>name.startsWith('project.corrupt-'));
  assert.equal(await readFile(path.join(storage,copy),'utf8'),'{}');
  for(const value of [{...song,version:2},{...song,projectId:randomUUID()}]){
    await writeFile(file, JSON.stringify(value));
    await assert.rejects(readSong(root,id));
    assert.deepEqual(JSON.parse(await readFile(file)),value);
  }
  await writeFile(file,'broken');
  await writeFile(path.join(storage,'project.backup.json'),JSON.stringify({...song,projectId:randomUUID()}));
  await assert.rejects(readSong(root,id),/备份不可用/);
  assert.equal(await readFile(file,'utf8'),'broken');
  assert.equal((await listSongs(root))[0].broken,true);
});

test('crash recovery marks unfinished steps, keeps existing steps and does not claim a live job',async t=>{
  const {root,id,storage,song}=await project(t);
  const generation={id:randomUUID(), status:'running', phases:['succeeded','running','pending','skipped'].map(status=>({status}))};
  await saveSong(storage,{...song,generation});
  const restored=await readSong(root,id);
  assert.equal(restored.generation.status,'interrupted');
  assert.deepEqual(restored.generation.phases.map(p=>p.status),['succeeded','interrupted','interrupted','skipped']);
  assert.equal(recoverInterrupted(restored.generation),false);
  const fromAnotherProcess={...generation,ownerPid:process.ppid};
  assert.equal(recoverInterrupted(fromAnotherProcess),false);
  assert.equal(publicGeneration(fromAnotherProcess).ownerPid,undefined);
  // A rejected disk write in the current process must not leave an immortal running job.
  const video=path.join(storage,'video'); await writeFile(video,'data');
  let last;
  await assert.rejects(generateArtifacts({
    storage, text:song.text, video:{metadata:{sha256:'test',audioCodec:'aac'},path:video},
    options:{audio:'original',align:false,model:DEFAULT_ASR_MODEL},signal:new AbortController().signal,
    publish:async result=>{
      if(result.status==='running'){
        last=result;
        assert.equal(recoverInterrupted(result),false);
      }
      throw new Error('disk full');
    },
  }),/disk full/);
  assert.equal(recoverInterrupted(last),true);
});

test('two unsuccessful retries preserve the last usable result and review, restoring only matching inputs',async t=>{
  const {storage,song}=await project(t);
  const file=path.join(storage,'source.mp4'); await writeFile(file,'data');
  song.video={id:randomUUID(),path:file,metadata:{sha256:await hashFile(file),audioCodec:'aac'}};
  const signal=new AbortController().signal;
  const run = (runPython) => generateArtifacts({
    storage, signal, runPython, video:song.video, text:song.text, previousId:previousGenerationId(song),
    options:{audio:'original',align:false,model:DEFAULT_ASR_MODEL}, publish:async()=>{},
  });
  song.generation=await run(async (_, [from,to])=>writeFile(to,await readFile(from)));
  const original=song.generation.id;
  const reviewed=openReview(song,original);
  reviewed.revision=2;
  reviewed.lines[0].surface='手动修正';
  song.reviewHistory={[original]:reviewed};
  for(let n=0;n<2;n++){
    song.generation=await run(async()=>{throw new Error('failed')});
    assert.equal(song.generation.status,'partial');
    assert.equal(song.generation.previousId,original);
  }
  const retryId=song.generation.id;
  song.review=openReview(song,retryId);
  const attempt=()=>restoreGeneration(song,storage,retryId,signal);
  song.text='改动后'; await assert.rejects(attempt(),/不匹配/); song.text='初稿';
  await writeFile(file,'changed'); await assert.rejects(attempt(),/变化/);
  assert.equal(song.generation.id,retryId);
  await writeFile(file,'data');
  const dir=path.join(storage,'generations',original), result=path.join(dir,'result.json');
  const old=JSON.parse(await readFile(result));
  const stems=path.join(dir,'stems');
  await mkdir(stems);
  old.artifacts=[{name:'instrumental.wav'}];
  await writeFile(result,JSON.stringify(old));
  const track=path.join(stems,'instrumental.wav');
  await writeFile(track,'audio');
  await writeFile(path.join(stems,'report.json'),JSON.stringify({artifacts:[{file:'instrumental.wav',sha256:await hashFile(track)}]}));
  await writeFile(track,'corrupt');
  await assert.rejects(attempt(),/音轨缺失或损坏/);
  assert.equal(song.generation.id,retryId);
  await writeFile(track,'audio');
  await attempt();
  assert.equal(song.generation.id,original);
  assert.deepEqual(song.review,reviewed);
  assert.equal(song.reviewHistory[retryId].generationId,retryId);
  await assert.rejects(attempt(),/上一版/);
});

test('desktop exporter offers a new name or cancellation for a conflicting subtitle',async t=>{
  const {storage}=await project(t);
  const name=path.join(storage,'test');
  await writeFile(name+'.ass','original');
  const filters=[{name:'视频',extensions:['mp4']}];
  for(const response of [0,1]){
    const dialog={
      showSaveDialog:async(_, {defaultPath})=>({filePath:defaultPath}),
      showMessageBox:async(_, {detail})=>{assert.match(detail,/test\.ass/);return {response};},
    };
    const result=await chooseExportPath(dialog,null,name,'video',filters);
    assert.equal(result,response===0?name+'-副本.mp4':null);
  }
  assert.equal(await readFile(name+'.ass','utf8'),'original');
});
