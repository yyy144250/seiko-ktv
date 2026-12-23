// 覆盖：生成流水线的读音-only、对齐失败、取消、选项校验、导入字幕时间，以及人声分离结果的复用。
// 这些测试不启动 Electron 窗口，用假的 Python 步骤代替真实模型。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { generateArtifacts, generationOptions, publicGeneration, sameGenerationInput } from '../electron/generation.mjs';

async function fixture() {
  const storage = await mkdtemp(path.join(os.tmpdir(), 'seiko-generation-'));
  const file = path.join(storage, 'video.mp4'); await writeFile(file, 'fixture');
  return {root: storage, storage, video: {id:'video-1',name:'mv.mp4',path:file,metadata:{audioCodec:'aac',durationUs:5000000,sha256:createHash('sha256').update('fixture').digest('hex')}},
    text:'今日は晴れ\n\n今日は晴れ', options:{align:false,audio:'original',model:'mlx-community/whisper-large-v3-turbo'}, signal:new AbortController().signal, publish:async()=>{}};
}
async function readings(script, args) {
  assert.equal(script, 'generate_readings.py');
  const lines = JSON.parse(await readFile(args[0], 'utf8'));
  await writeFile(args[1], JSON.stringify(lines.map(l=>({...l,readings:[]}))));
}
// 只生成读音时跳过音频阶段；重复歌词仍是两条独立出现，结果落盘且输入指纹可复用判断。
test('readings-only skips all audio work, keeps repeated occurrences and persists results', async () => {
  const input = await fixture();
  const result = await generateArtifacts({...input,runPython:readings});
  assert.equal(result.status, 'needs-review');
  assert.notEqual(result.lines[0].id, result.lines[1].id);
  assert.equal(result.lines[1].paragraphBreakBefore, true);
  assert.equal(result.phases[2].status, 'skipped');
  assert.equal(result.phases[3].status, 'skipped');
  assert.equal(sameGenerationInput(result,input.video,input.text), true);
  assert.equal(sameGenerationInput(result,input.video,input.text+'changed'), false);
  assert.equal(sameGenerationInput(result,{...input.video,id:'new'},input.text), false);
  assert.equal('directory' in publicGeneration(result), false);
  assert.equal(JSON.parse(await readFile(path.join(result.directory,'result.json'))).status,'needs-review');
});
// 对齐给出零时长时记为部分失败，已经生成的读音必须保留。
test('zero-duration alignment remains a partial failure while preserving readings', async () => {
  const input = await fixture(); input.options.align = true;
  const result = await generateArtifacts({...input, runPython:async (script,args)=>{
    if (script==='generate_readings.py') return readings(script,args);
    if (script==='prepare_audio.py') { await mkdir(args[1]); return; }
    assert.equal(script,'align_local.py');
    const lines = JSON.parse(await readFile(args[1],'utf8'));
    await mkdir(args[2]);
    await writeFile(path.join(args[2],'report.json'),JSON.stringify({status:'needs-review'}));
    await writeFile(path.join(args[2],'candidates.json'),JSON.stringify(lines.map(l=>({...l,startUs:0,endUs:0,issues:[]}))));
  }});
  assert.equal(result.status,'partial');
  assert.equal(result.phases[1].status,'succeeded');
  assert.equal(result.phases[3].status,'failed');
  assert.equal(result.lines[0].timing.valid,false);
});
// 媒体文件被改过就不能开始计算；中途取消不能发布成成功完成。
test('changed media blocks computation and abort never publishes successful completion', async () => {
  const input = await fixture(); await writeFile(input.video.path,'changed');
  const failed = await generateArtifacts({...input,runPython:()=>assert.fail('must not compute')});
  assert.equal(failed.status,'failed');
  const next = await fixture(), controller = new AbortController(); next.signal = controller.signal;
  const cancelled = await generateArtifacts({...next,runPython:async(script,args)=>{await readings(script,args);controller.abort();}});
  assert.equal(cancelled.status,'cancelled');
  assert.equal(cancelled.phases[1].status,'cancelled');
});
// 生成选项只接受目录内的模型和音频模式，未知模型必须拒绝。
test('generation options reject unsupported models and audio modes', () => {
  assert.throws(()=>generationOptions({align:true,audio:'upload',model:'untrusted'}));
  assert.equal(generationOptions({align:true,audio:'imported',model:'whisper-large-v3-turbo'}).audio,'imported');
});
test('imported instrumental requires a matching local file', async () => {
  const input = await fixture();
  input.options.audio = 'imported';
  await assert.rejects(() => generateArtifacts({...input, runPython: readings}), /导入自备伴奏/);
});
// 导入字幕自带时间时跳过对齐，但仍保留重复出现的每一句。
test('imported cue times bypass alignment without dropping repeated occurrences',async()=>{
  const input=await fixture();
  const importedCues=[{surface:'今日は晴れ',startUs:0,endUs:1000000},{surface:'今日は晴れ',startUs:2000000,endUs:3000000}];
  const result=await generateArtifacts({...input,importedCues,runPython:readings});
  assert.equal(result.phases[3].status,'needs-review');assert.equal(result.lines[1].timing.startUs,2000000);
});
// 只改歌词时，校验通过的人声分离音轨可以复用；音轨损坏后必须重新计算，不能继续复用。
test('correcting lyrics reuses verified stems, while corrupt stems force recomputation',async()=>{
  const input=await fixture();input.options.audio='separate';
  const model='UVR-MDX-NET-Inst_HQ_3.onnx',hash=value=>createHash('sha256').update(value).digest('hex');
  await mkdir(path.join(input.root,'.local/models/separator'),{recursive:true});await writeFile(path.join(input.root,'.local/models/separator',model),'model');
  const previous=path.join(input.storage,'generations/previous');await mkdir(path.join(previous,'stems'),{recursive:true});
  const assets=[];for(const name of ['instrumental.wav','vocals.wav']){await writeFile(path.join(previous,'stems',name),'audio');assets.push({file:name,sha256:hash('audio'),samples:240000,sampleRate:48000,channels:2});}
  await writeFile(path.join(previous,'stems/report.json'),JSON.stringify({model,modelFiles:{[model]:hash('model')},artifacts:assets}));
  await writeFile(path.join(previous,'result.json'),JSON.stringify({id:'previous',videoSha256:input.video.metadata.sha256,phases:[{id:'separation',status:'succeeded'}]}));
  const result=await generateArtifacts({...input,text:'明日は晴れ',runPython:readings});assert.equal(result.reusedSeparationFrom,'previous');assert.equal(result.artifacts.length,2);
  await writeFile(path.join(previous,'stems/vocals.wav'),'corrupt');
  await writeFile(path.join(result.directory,'stems/vocals.wav'),'corrupt');
  let prepared=false;
  const failed=await generateArtifacts({...input,runPython:async(script,args)=>{if(script==='generate_readings.py')return readings(script,args);prepared=true;throw new Error('recompute reached');}});
  assert.equal(prepared,true);assert.equal(failed.reusedSeparationFrom,undefined);
});
