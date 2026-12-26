import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {applyNativeRuntime, nativeBinary} from '../electron/runtime.mjs';
import {workerFailure} from '../electron/python-runner.mjs';

test('source startup resolves tools independently and does not override explicit paths', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'seiko-runtime-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const install = (folder,name) => {
    const dir = path.join(root,'.local',folder);
    mkdirSync(dir,{recursive:true});
    const file = path.join(dir,nativeBinary(name));
    writeFileSync(file,'fixture',{mode:0o755});
    return file;
  };
  const ffmpeg = install('native','ffmpeg');
  const env = applyNativeRuntime(root,{PATH:'original'});
  assert.equal(env.KANA_FFMPEG,ffmpeg);
  assert.equal(env.KANA_FFPROBE,undefined);
  const probe = install('bin','ffprobe');
  assert.equal(applyNativeRuntime(root,env).KANA_FFPROBE,probe);
  assert.deepEqual(env.PATH.split(path.delimiter),[path.dirname(ffmpeg),path.dirname(probe),'original']);
  const nativeProbe = install('native','ffprobe');
  assert.equal(applyNativeRuntime(root,{}).KANA_FFPROBE,nativeProbe);
  assert.equal(applyNativeRuntime(root,{KANA_FFPROBE:'custom'}).KANA_FFPROBE,'custom');
});

test('media diagnostics identify missing tools and avoid exposing raw paths or suggesting model installation', () => {
  for (const name of ['ffprobe','ffmpeg']) {
    const stderr = 'kana_engine.errors.EngineError: Missing '+name+'; set KANA_'+name.toUpperCase();
    assert.match(workerFailure('inspect_media.py',stderr),new RegExp(name+'.*local/bin'));
    assert.match(workerFailure('prepare_audio.py',stderr,true),/安装包缺少/);
  }
  assert.match(workerFailure('inspect_media.py','S0 requires explicit single-audio input'),/多条音轨/);
  assert.doesNotMatch(workerFailure('inspect_media.py','/private/example.mp4: invalid data'),/example|模型/);
  assert.match(workerFailure('align_local.py','LocalEntryNotFoundError'),/模型尚未安装/);
});

test('a denied process-group signal rejects the job without crashing the host', {skip:process.platform==='win32'}, async t=>{
  const {runPython}=await import('../electron/python-runner.mjs');
  const root=mkdtempSync(path.join(tmpdir(),'seiko-stop-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(path.join(root,'seiko-worker'));
  writeFileSync(path.join(root,'seiko-worker','seiko-worker'),'#!/bin/sh\nexit 0\n',{mode:0o755});
  const controller=new AbortController();
  t.mock.method(process,'kill',()=>{throw Object.assign(new Error('denied'),{code:'EPERM'});});
  const result=runPython(root,'generate_readings.py',[],controller.signal);
  controller.abort();
  await assert.rejects(result,/无法停止/);
});

test('audio check progress resets the idle limit before the next scoring pass', {skip:process.platform==='win32'}, async t=>{
  const {runPython}=await import('../electron/python-runner.mjs');
  const root=mkdtempSync(path.join(tmpdir(),'seiko-progress-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(path.join(root,'seiko-worker'));
  writeFileSync(path.join(root,'seiko-worker','seiko-worker'),`#!/bin/sh
echo '{"progress":{"message":"scoring"}}' >&2
echo complete
`,{mode:0o755});
  let tick;
  const timer={};
  const intervals=t.mock.method(global,'setInterval',(fn,delay)=>{
    assert.equal(delay,30000);
    tick=fn;
    return timer;
  });
  let cleared=false;
  t.mock.method(global,'clearInterval',id=>{if(id===timer) cleared=true;});
  const result=runPython(root,'generate_readings.py',['--check-audio'],new AbortController().signal,{
    onProgress:()=>{for(let i=0;i<39;i++)tick();}
  });
  assert.equal(intervals.mock.callCount(),1);
  for(let i=0;i<39;i++)tick();
  assert.equal((await result).trim(),'complete');
  assert.ok(cleared);
});
