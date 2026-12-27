// 覆盖：生成流水线的读音-only、对齐失败、取消、选项校验、导入字幕时间，以及人声分离结果的复用。
// 这些测试不启动 Electron 窗口，用假的 Python 步骤代替真实模型。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { generateArtifacts, generationOptions, publicGeneration, sameGenerationInput } from '../electron/generation.mjs';
import { createGenerationPreflight, requireAsrModel } from '../electron/generation-preflight.mjs';
import { DEFAULT_ASR_MODEL, SEPARATOR_MODEL } from '../shared/models.mjs';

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
  assert.equal(result.phases[4].status, 'skipped');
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
test('correcting lyrics reuses verified stems, while corrupt stems force recomputation',async t=>{
  const input=await fixture();input.options.audio='separate';
  const model='UVR-MDX-NET-Inst_HQ_3.onnx',hash=value=>createHash('sha256').update(value).digest('hex');
  t.mock.method(input,'publish',async()=>{});
  const original=process.env.KANA_MODEL_DIR;
  process.env.KANA_MODEL_DIR=path.join(input.root,'.local/models');
  t.after(()=>{if(original===undefined)delete process.env.KANA_MODEL_DIR;else process.env.KANA_MODEL_DIR=original;});
  const previous=path.join(input.storage,'generations/previous');await mkdir(path.join(previous,'stems'),{recursive:true});
  const assets=[];for(const name of ['instrumental.wav','vocals.wav']){await writeFile(path.join(previous,'stems',name),'audio');assets.push({file:name,sha256:hash('audio'),samples:240000,sampleRate:48000,channels:2});}
  await writeFile(path.join(previous,'stems/report.json'),JSON.stringify({model,modelFiles:{[model]:hash('model')},artifacts:assets}));
  await writeFile(path.join(previous,'result.json'),JSON.stringify({id:'previous',videoSha256:input.video.metadata.sha256,phases:[{id:'separation',status:'succeeded'}]}));
  const check=createGenerationPreflight({...input,run:async()=>JSON.stringify({models:[]})});
  const cached=await check(input);
  assert.equal(cached.reuseStems,true);
  assert.deepEqual(cached.missing,[]);
  assert.equal(input.publish.mock.calls.length,0);
  const result=await generateArtifacts({...input,text:'明日は晴れ',runPython:readings});assert.equal(result.reusedSeparationFrom,'previous');assert.equal(result.artifacts.length,2);
  const modelFile=path.join(process.env.KANA_MODEL_DIR,'separator',model);
  await mkdir(path.dirname(modelFile),{recursive:true});await writeFile(modelFile,'different model');
  assert.equal((await check(input)).reuseStems,false);
  await writeFile(modelFile,'model');
  assert.equal((await check(input)).reuseStems,true);
  await writeFile(path.join(previous,'stems/vocals.wav'),'corrupt');
  await writeFile(path.join(result.directory,'stems/vocals.wav'),'corrupt');
  assert.equal((await check(input)).missing[0].id,model);
  let prepared=false;
  const failed=await generateArtifacts({...input,runPython:async(script,args)=>{if(script==='generate_readings.py')return readings(script,args);prepared=true;throw new Error('recompute reached');}});
  assert.equal(prepared,true);assert.equal(failed.reusedSeparationFrom,undefined);
});

test('preflight requests only selected models, accepts legacy IDs and refreshes after installation',async()=>{
  const input=await fixture();
  let calls=0;
  let installed=false;
  const run=async(root,script,args,signal)=>{
    calls++;
    assert.equal(root,input.root);
    assert.equal(script,'manage_models.py');
    assert.deepEqual(args,['list']);
    assert.equal(signal,input.signal);
    return JSON.stringify({models:[{id:DEFAULT_ASR_MODEL,installed},{id:'whisper-large-v3',installed:true}]});
  };
  const check=createGenerationPreflight({...input,run});
  assert.deepEqual((await check(input)).required,[]);
  input.options.align=true;
  const timed=await check({...input,importedCues:[{startUs:0,endUs:1}]});
  assert.equal(timed.useImportedTiming,true);
  assert.deepEqual(timed.required,[]);
  assert.equal(calls,0);
  input.options.audio='separate';
  assert.deepEqual((await check(input)).missing.map(m=>m.id),[SEPARATOR_MODEL,DEFAULT_ASR_MODEL]);
  input.options.model='Systran/faster-whisper-large-v3';
  assert.deepEqual((await check(input)).missing.map(m=>m.id),[SEPARATOR_MODEL]);
  assert.equal(calls,1);
  await assert.rejects(requireAsrModel({...input,model:DEFAULT_ASR_MODEL,run}),/large-v3-turbo/);
  installed=true;
  await requireAsrModel({...input,model:DEFAULT_ASR_MODEL,run});
  assert.equal(calls,3);
});

test('preflight validates an imported track offline and respects cancellation',async()=>{
  const input=await fixture();
  const controller=new AbortController();
  const check=createGenerationPreflight({...input,signal:controller.signal,run:()=>assert.fail('no models required')});
  input.options.audio='imported';
  await assert.rejects(check(input),/导入自备伴奏/);
  input.importedInstrumental={path:path.join(input.storage,'instrumental.wav'),durationUs:5000000};
  await assert.rejects(check(input),/重新导入/);
  await writeFile(input.importedInstrumental.path,'fixture');
  assert.deepEqual((await check(input)).required,[]);
  input.importedInstrumental.sha256='0'.repeat(64);
  await assert.rejects(check(input),/文件已变化/);
  input.importedInstrumental.durationUs+=51000;
  await assert.rejects(check(input),/时长不一致/);
  controller.abort();
  await assert.rejects(check(input),{name:'AbortError'});
});

async function diagnosticFixture(transcribe) {
  const input = await fixture();
  input.diagnoseAlignment = true;
  input.options.align = true;
  const controller = new AbortController();
  input.signal = controller.signal;
  const calls = [];
  input.runPython = async (script, args, signal) => {
    calls.push({script, args});
    assert.equal(signal, input.signal);
    if (script === 'generate_readings.py') return readings(script, args);
    if (script === 'prepare_audio.py') return mkdir(args[1]);
    if (script === 'transcribe_local.py') return transcribe(args, controller);
    assert.equal(script, 'align_local.py');
    const lines = JSON.parse(await readFile(args[1], 'utf8'));
    await mkdir(args[2]);
    await writeFile(path.join(args[2], 'report.json'), JSON.stringify({status:'needs-review'}));
    await writeFile(path.join(args[2], 'candidates.json'), JSON.stringify(lines.map((line, i) =>
      ({...line, startUs:i*1000000, endUs:(i+1)*1000000}))));
  };
  return {input, calls};
}

test('diagnostic ASR is local, reuses verified vocals and keeps global alignment on original audio', async () => {
  const {input, calls} = await diagnosticFixture(async args => {
    await mkdir(args[1]);
    await writeFile(path.join(args[1], 'report.json'), JSON.stringify({segments:1, coarseCache:{hit:true}}));
  });
  const previous = path.join(input.storage, 'generations/previous');
  const stems = path.join(previous, 'stems');
  await mkdir(stems, {recursive:true});
  const artifacts = [];
  for (const file of ['vocals.wav', 'instrumental.wav']) {
    await writeFile(path.join(stems, file), 'fixture');
    artifacts.push({file, channels:2, samples:80000, sampleRate:16000, sha256:input.video.metadata.sha256});
  }
  await writeFile(path.join(previous, 'result.json'), JSON.stringify({videoSha256:input.video.metadata.sha256,
    phases:[{id:'separation',status:'succeeded'}]}));
  await writeFile(path.join(stems, 'report.json'), JSON.stringify({artifacts, model:SEPARATOR_MODEL,
    modelFiles:{[SEPARATOR_MODEL]:input.video.metadata.sha256}}));
  const result = await generateArtifacts(input);
  assert.equal(result.status, 'needs-review');
  assert.equal(result.coarse.cacheHit, true);
  const asr = calls.find(c => c.script === 'transcribe_local.py').args;
  assert.equal(asr[0], path.join(stems, 'vocals.wav'));
  assert.equal(asr.at(-1), input.video.metadata.sha256);
  assert.equal(asr.includes('--download-model'), false);
  assert.equal(calls.at(-1).args[0], path.join(result.directory, 'prepared/audio.wav'));
  assert.equal(calls.at(-1).args[1], path.join(result.directory, 'readings.json'));
  assert.deepEqual(calls.at(-1).args.slice(-2), ['--coarse-candidates', path.join(result.directory, 'coarse/candidates.json')]);
  assert.deepEqual(result.lines.map(l => l.surface), ['今日は晴れ', '今日は晴れ']);
});

test('diagnostic failure records reason and still runs global alignment, cancellation stops it', async () => {
  for (const abort of [false, true]) {
    const {input, calls} = await diagnosticFixture(async (args, controller) => {
      if (abort) controller.abort();
      throw new Error('ASR unavailable');
    });
    const result = await generateArtifacts(input);
    assert.equal(result.status, abort ? 'cancelled' : 'needs-review');
    assert.equal(calls.some(c => c.script === 'align_local.py'), !abort);
    assert.equal(calls[2].args[0], path.join(result.directory, 'prepared/audio.wav'));
    if (!abort) assert.equal(result.coarse.fallback, 'ASR unavailable');
  }
});

test('diagnostics do not run on imported cue timing', async () => {
  const {input, calls} = await diagnosticFixture(() => assert.fail());
  input.importedCues = [0,1].map(i => ({surface:'今日は晴れ',startUs:i*1000000,endUs:(i+1)*1000000}));
  assert.equal((await generateArtifacts(input)).status, 'needs-review');
  assert.deepEqual(calls.map(c => c.script), ['generate_readings.py']);
});

test('smart mode is opt-in and supplies a matched input to the worker without requiring separation', async () => {
  const {input, calls} = await diagnosticFixture(async args => {
    await mkdir(args[1]);
    await writeFile(path.join(args[1], 'report.json'), JSON.stringify({segments:2}));
  });
  input.diagnoseAlignment = false;
  input.options.smartAlignment = true;
  const result = await generateArtifacts(input);
  assert.equal(result.status, 'needs-review');
  assert.deepEqual(calls.map(c=>c.script), ['generate_readings.py','prepare_audio.py','transcribe_local.py','align_local.py']);
  assert.equal(result.coarse.source,'original');
  assert.equal(result.options.smartAlignment,true);
  assert.equal(calls.at(-1).args.at(-1),'--smart');
  assert.equal(calls.at(-1).args.includes('--asr-windows'), false);
  assert.equal(calls.at(-1).args.includes('--alternate-audio'), false);
});

const evidence = [DEFAULT_ASR_MODEL,'whisper-large-v3'].map(model=>({
  model,track:'original',vote:'candidate',margin:1.3,gain:1.1,candidateLogp:-.9,
}));

async function pronunciationFixture(check, {imported=false, installed=true, publish=async()=>{}}={}) {
  const input = await fixture();
  input.options.align = true;
  input.text = '明日は雨です\n明日は雨です';
  const controller = new AbortController();
  const importedCues = imported ? input.text.split('\n').map((surface,i)=>
    ({surface,startUs:i*2000000,endUs:i*2000000+1500000})) : undefined;
  return generateArtifacts({...input, importedCues, publish, signal:controller.signal, smartAlignment:false, diagnoseAlignment:false,
    runPython:async (script, args)=>{
      if (script==='manage_models.py') {
        assert.deepEqual(args,['list']);
        return JSON.stringify({models:[{id:DEFAULT_ASR_MODEL,installed}]});
      }
      if (script==='prepare_audio.py') return mkdir(args[1]);
      if (script==='align_local.py') {
        const lines = JSON.parse(await readFile(args[1],'utf8'));
        await mkdir(args[2]);
        await writeFile(path.join(args[2],'report.json'),JSON.stringify({status:'needs-review'}));
        return writeFile(path.join(args[2],'candidates.json'), JSON.stringify(lines.map((line,i)=>
          ({...line,startUs:i*2000000,endUs:i*2000000+1500000}))));
      }
      assert.equal(script,'generate_readings.py');
      const lines = JSON.parse(await readFile(args[0],'utf8'));
      if (!args.includes('--check-audio')) return writeFile(args[1],JSON.stringify(lines.map(line=>({...line,
        readings:[{start:0,end:2,reading:'あす',provider:'fugashi-unidic-lite'}]}))));
      assert.equal(args.at(-1),DEFAULT_ASR_MODEL);
      assert.equal(path.basename(args[3]),imported?'video.mp4':'audio.wav');
      const report = check(lines,controller);
      await writeFile(args[1],JSON.stringify(report));
    }});
}

test('timed audio check applies only strong variants and keeps proposals by occurrence',async()=>{
  const stages=[];
  const result = await pronunciationFixture(lines=>{
    assert.deepEqual(lines.map(l=>l.startUs),[0,2000000]);
    return {checked:2,checkedIds:lines.map(l=>l.id),changes:lines.map(({id,surface},i)=>({id,surface,word:'明日',start:0,end:2,
      before:'あす',reading:'あした',strong:i===0,reason:i===0?'supported':'incomplete',evidence:i===0?evidence:[]}))};
  },{publish:async generation=>{
    const running=generation.phases.find(p=>p.status==='running');
    if(running) stages.push(running.id);
    if(running?.id==='pronunciation') {
      assert.ok(generation.lines.every(line=>line.timing.valid));
      assert.equal(generation.lines[0].readings[0].reading,'あす');
    }
  }});
  assert.deepEqual(stages,['media','readings','separation','alignment','pronunciation']);
  assert.equal(result.phases.at(-1).status,'needs-review');
  assert.match(result.phases.at(-1).message,/自动修正 1 处，待试听 1 处/);
  assert.equal(result.status,'needs-review');
  assert.deepEqual(result.readingCheck,{checked:2,checkedIds:result.lines.map(l=>l.id),corrected:1,pending:1,retained:0});
  assert.deepEqual(result.lines.map(l=>l.readings[0].reading),['あした','あす']);
  assert.equal(result.lines[0].readings[0].provider,'audio-kana');
  assert.equal(result.lines[1].readingChanges[0].strong,false);
  const dictionary = JSON.parse(await readFile(path.join(result.directory,'readings.json'),'utf8'));
  assert.equal(dictionary[0].readings[0].reading,'あす');
});

test('imported times allow optional local kana verification without alignment or downloads',async()=>{
  for (const installed of [true,false]) {
    let checks=0;
    const result=await pronunciationFixture(lines=>{
      checks++;
      const {id,surface}=lines[0];
      return {checked:2,checkedIds:lines.map(l=>l.id),changes:[
        {id,surface,word:'明日',start:0,end:2,before:'あす',reading:'あした',strong:false,reason:'no-word-time',evidence}]};
    },{imported:true,installed});
    assert.equal(result.status,'needs-review');
    assert.equal(checks,installed?1:0);
    assert.equal(result.phases.at(-1).status,installed?'needs-review':'skipped');
    assert.equal(result.lines[0].readings[0].reading,'あす');
    assert.deepEqual(result.lines.map(l=>[l.timing.startUs,l.timing.endUs]),[[0,1500000],[2000000,3500000]]);
  }
});

test('audio failure or stale suggestions keep dictionary readings and timing',async()=>{
  for(const check of [()=>{throw Error('offline')},()=>({checked:2,changes:[{id:'stale'}]})]) {
    const result = await pronunciationFixture(check);
    assert.equal(result.status,'needs-review');
    assert.ok(result.readingCheck.error);
    assert.equal(result.phases[3].status,'needs-review');
    assert.match(result.phases[4].message,/已保留词典注音/);
    assert.equal(result.lines[0].readings[0].reading,'あす');
    assert.ok(result.lines[0].timing.valid);
  }
});

test('abort during kana check stops generation without applying changes',async()=>{
  const result = await pronunciationFixture((lines,controller)=>{
    controller.abort();
    return {checked:2,changes:[]};
  });
  assert.equal(result.status,'cancelled');
  assert.equal(result.phases.at(-1).status,'cancelled');
  assert.equal(result.phases[3].status,'needs-review');
  assert.equal(result.lines[0].readings[0].reading,'あす');
});

test('a strong flag without distinct acoustic checks cannot edit the draft',async()=>{
  const result = await pronunciationFixture(lines=>({
    checked:2, checkedIds:lines.map(line=>line.id), changes:[{
      id:lines[0].id,surface:lines[0].surface,word:'明日',start:0,end:2,before:'あす',reading:'あした',
      strong:true, reason:'supported',evidence:[evidence[0],evidence[0]]
    }]
  }));
  assert.match(result.readingCheck.error,/依据/);
  assert.equal(result.lines[0].readings[0].reading,'あす');
});

test('evidence supporting the original is shown separately from pending suggestions',async()=>{
  const result = await pronunciationFixture(lines=>({
    checked:2,checkedIds:lines.map(line=>line.id),changes:[{
      id:lines[0].id,surface:lines[0].surface,word:'明日',start:0,end:2,before:'あす',reading:'あした',
      strong:false,reason:'original',retain:true,evidence:evidence.map(row=>({...row,vote:'original',margin:-2}))
    }]
  }));
  assert.equal(result.readingCheck.retained,1);
  assert.equal(result.readingCheck.pending,0);
  assert.equal(result.readingCheck.corrected,0);
  assert.equal(result.lines[0].readings[0].reading,'あす');
});

test('whole-track alignment checks suspicious gaps locally and keeps the global pass on failure',async()=>{
  for (const fail of [true,false]) {
    const {input}=await diagnosticFixture(async args=>{
      await mkdir(args[1]);
      await writeFile(path.join(args[1],'report.json'),JSON.stringify({segments:2}));
    });
    const run=input.runPython;
    input.smartAlignment=input.diagnoseAlignment=false;
    let checked=false;
    input.runPython=async(script,args,signal)=>{
      const result=await run(script,args,signal);
      if(script!=='align_local.py') return result;
      const retry=args.includes('--recover-from');
      if(retry){
        checked=true;
        assert.ok(args.includes('--coarse-candidates'));
        if(fail) throw new Error('unavailable');
      }
      await writeFile(path.join(args[2],'report.json'),JSON.stringify({
        status:'needs-review',mode:retry?'global-repaired':'global-known-text',needsLocalCheck:!retry}));
    };
    const generation=await generateArtifacts(input);
    assert.ok(checked);
    assert.equal(generation.alignmentReport.mode,fail?'global-known-text':'global-repaired');
    assert.equal(generation.status,'needs-review');
  }
});

test('mora preflight works independently of Whisper for imported timestamps', async () => {
  const input=await fixture();
  const check=createGenerationPreflight({...input,run:async()=>JSON.stringify({models:[]})});
  const options={...input.options,moraAlignment:true};
  assert.throws(()=>generationOptions({...options,moraAlignment:'yes'}),/moraAlignment/);
  assert.deepEqual((await check({...input,options})).required,[]);
  const timed=await check({...input,options,importedCues:[{}]});
  assert.deepEqual(timed.missing.map(m=>m.id),['akm_ja_v001']);
});

test('fine timing runs after readings, retains partial and cancelled results',async()=>{
  for(const mode of ['partial','failed','cancelled']){
    const input=await fixture();
    const ctrl=new AbortController();
    const importedCues=[0,1].map(i=>({surface:'今日は晴れ',startUs:i*1000000,endUs:(i+1)*1000000}));
    const steps=[];
    const result=await generateArtifacts({...input,importedCues,signal:ctrl.signal,
      options:{...input.options,moraAlignment:true},runPython:async(script,args)=>{
        steps.push(script);
        if(script==='generate_readings.py')return readings(script,args);
        if(script==='prepare_audio.py')return;
        if(mode==='failed')throw new Error('missing model');
        if(mode==='cancelled'){ctrl.abort();ctrl.signal.throwIfAborted();}
        const {lines}=JSON.parse(await readFile(args[0],'utf8'));
        await writeFile(args[1],JSON.stringify([{id:lines[0].id,stable:4,count:5,
          curves:Array.from({length:5},(_,i)=>[[i*20,i*20+20,1]])}]));
      }});
    assert.deepEqual(steps,['generate_readings.py','prepare_audio.py','align_mora.py']);
    assert.equal(result.phases.at(-1).id,'mora');
    assert.equal(result.phases.at(-1).status,mode==='cancelled'?'cancelled':'needs-review');
    assert.equal(result.status,mode==='cancelled'?'cancelled':'needs-review');
    assert.equal(!!result.lines[0].mora,mode==='partial');
    assert.equal(result.lines[1].mora,undefined);
    assert.equal(result.lines[1].timing.startUs,1000000);
  }
});

test('automatic alignment reuses normalized audio and isolates malformed mora rows', async()=>{
  const {input,calls}=await diagnosticFixture(()=>assert.fail('unexpected diagnostic ASR'));
  input.diagnoseAlignment=false;
  input.options.moraAlignment=true;
  const steps=input.runPython;
  let audio;
  const result=await generateArtifacts({...input,runPython:async(script,args,signal)=>{
    if(script!=='align_mora.py') return steps(script,args,signal);
    const request=JSON.parse(await readFile(args[0],'utf8'));
    audio=request.audio;
    await writeFile(args[1],JSON.stringify(request.lines.map(({id},index)=>({
      id,stable:4,count:5,curves:index ? [] : Array.from({length:5},(_,i)=>[[20*i,20*i+20,1]])
    }))));
  }});
  assert.equal(calls.filter(c=>c.script==='prepare_audio.py').length,1);
  assert.equal(audio,path.join(result.directory,'prepared','normalized.wav'));
  assert.equal(result.lines[0].mora.stable,4);
  assert.equal(result.lines[1].mora,undefined);
  assert.equal(result.phases.at(-1).status,'needs-review');
});

import {parseLrc} from '../shared/lrc.mjs';
import {openReview} from '../electron/review.mjs';
import {reviewToSrt} from '../shared/sidecar.mjs';

test('local LRC refinement stays within each occurrence and feeds reading check, SOFA and SRT',async()=>{
  const input=await fixture();
  const {text,cues}=parseLrc('[00:00]空\n[00:00]天空\n[00:01]\n[00:02]空\n[00:03]\n[00:04]<00:04>星<00:04.9>',5_000_000);
  const options={...input.options,align:true,moraAlignment:true};
  const check=await createGenerationPreflight({...input,run:async()=>JSON.stringify({models:[]})})({...input,options,importedCues:cues});
  assert.equal(check.canRefineLrc,true);
  assert.equal(check.required.length,1);
  const steps=[];
  let windows,verified,mora;
  const generation=await generateArtifacts({...input,text,options,importedCues:cues,runPython:async(script,args)=>{
    steps.push(script);
    if(script==='manage_models.py')return JSON.stringify({models:[{id:DEFAULT_ASR_MODEL,installed:true}]});
    if(script==='prepare_audio.py')return;
    if(script==='align_local.py'){
      assert.ok(args.includes('--lrc-windows'));
      windows=JSON.parse(await readFile(args[1],'utf8'));
      await mkdir(args[2]);
      await writeFile(path.join(args[2],'candidates.json'),JSON.stringify(windows.map((w,i)=>{
        const startUs=w.startUs+100000, endUs=w.endUs+(i?100000:-100000);
        return {...w,startUs,endUs,words:[{text:w.surface,startUs,endUs}]};
      })));
      return;
    }
    const data=JSON.parse(await readFile(args[0],'utf8'));
    if(script==='align_mora.py'){
      mora=data.lines;
      await writeFile(args[1],'[]');
    }else if(args.includes('--check-audio')){
      verified=data;
      await writeFile(args[1],JSON.stringify({checked:data.length,checkedIds:data.map(l=>l.id),changes:[]}));
    }else await writeFile(args[1],JSON.stringify(data.map(l=>({...l,readings:[{start:0,end:1,reading:'そら'}]}))));
  }});
  assert.equal(generation.status,'needs-review');
  assert.deepEqual(steps,['generate_readings.py','manage_models.py','align_local.py','generate_readings.py','prepare_audio.py','align_mora.py']);
  assert.equal(windows.length,2);
  assert.ok(generation.lines[1].timing.issues.includes('lrc-refinement-unreliable'));
  assert.ok(!generation.lines[2].timing.issues.includes('lrc-refinement-unreliable'));
  assert.equal(windows[0].endUs,1_000_000);
  assert.notEqual(windows[0].id,windows[1].id);
  for(const rows of [verified,mora]){
    assert.deepEqual(rows.map(l=>[l.startUs,l.endUs]),[[100000,900000],[2000000,3000000],[4000000,4900000]]);
    assert.deepEqual(rows[2].words,cues[2].words);
    assert.equal(rows[0].words[0].startUs,100000);
    assert.equal(rows[1].words,undefined);
  }
  const review=openReview({generation,text,video:input.video,importedSubtitles:{videoId:input.video.id,text,cues}},generation.id);
  assert.throws(()=>openReview({generation,text,video:input.video,importedSubtitles:{videoId:input.video.id,text,cues:[{...cues[0],endUs:800000},...cues.slice(1)]}},generation.id),/时间轴已改变/);
  assert.equal(review.lines[0].confirmed,false);
  assert.equal(review.lines[0].translation,'天空');
  assert.equal(review.lines[1].paragraphBreakBefore,true);
  assert.match(reviewToSrt(review),/00:00:00,100 --> 00:00:00,900\n空\n\n2/);
  assert.match(reviewToSrt({...review,showTranslation:true}),/空\n天空/);
  assert.equal(cues[0].startUs,0);
});

test('LRC times survive missing models, failed refinement, opt-out and cancellation',async()=>{
  for(const mode of ['missing','failed','off','cancel']){
    const input=await fixture();
    const {text,cues}=parseLrc('[00:01]空\n[00:03]',5000000);
    const ctrl=new AbortController();
    const calls=[];
    const result=await generateArtifacts({...input,text,signal:ctrl.signal,importedCues:cues,
      options:{...input.options,align:mode!=='off'},runPython:async(script,args)=>{
        if(script==='generate_readings.py')return readings(script,args);
        calls.push(script);
        if(script==='manage_models.py')return JSON.stringify({models:[{id:DEFAULT_ASR_MODEL,installed:mode!=='missing'}]});
        if(mode==='cancel')ctrl.abort();
        throw new Error('alignment failed');
      }});
    assert.deepEqual(calls,mode==='off'?[]:mode==='missing'?['manage_models.py']:['manage_models.py','align_local.py']);
    assert.equal(result.status,mode==='cancel'?'cancelled':'needs-review');
    assert.equal(result.lines[0].timing.endUs,3000000);
    if(mode==='failed')assert.match(result.phases[3].message,/未完成/);
  }
});

import {applyVocalLocations} from '../electron/lrc-alignment.mjs';

test('opt-in imported SRT location uses full audio before local calibration, then readings',async()=>{
  const input=await fixture(),steps=[];
  const cues=[{surface:'今日は晴れ',startUs:2200000,endUs:3000000},{surface:'今日は晴れ',startUs:3100000,endUs:4200000}];
  const options={...input.options,align:true,vocalLocation:true};
  const preflight=await createGenerationPreflight({...input,run:async(_root,script,args)=>{
    assert.equal(script,'manage_models.py');
    assert.deepEqual(args,['list']);
    return JSON.stringify({models:[]});
  }})({...input,options,importedCues:cues});
  assert.equal(preflight.locationModel.installed,false);
  assert.deepEqual(preflight.missing,[]);
  assert.equal(preflight.canLocateVocals,true);
  assert.equal(preflight.canRefineLrc,undefined);
  assert.throws(()=>generationOptions({...options,vocalLocation:'on'}),/vocalLocation/);
  let seen;
  const result=await generateArtifacts({...input,options,importedCues:cues,runPython:async(script,args)=>{
    steps.push(script);
    if(script==='manage_models.py')return JSON.stringify({models:[{id:DEFAULT_ASR_MODEL,installed:true}]});
    if(script==='transcribe_local.py'){
      assert.equal(args[0],input.video.path);
      assert.ok(args.includes('--trim-quiet-edges') && args.includes('--coarse-cache'));
      await mkdir(args[1]);
      await writeFile(path.join(args[1],'report.json'),JSON.stringify({segments:2}));
      return;
    }
    if(script==='align_local.py'){
      assert.ok(args.includes('--locate-imported'));
      const lines=JSON.parse(await readFile(args[1]));
      await mkdir(args[2]);
      const startUs=100000,endUs=1200000;
      const rows=[{...lines[0],startUs,endUs,words:[{text:lines[0].surface,startUs,endUs}],score:.99,
        search:{startUs:0,endUs:1300000}}, {id:lines[1].id,surface:lines[1].surface}];
      return writeFile(path.join(args[2],'candidates.json'),JSON.stringify(rows));
    }
    const rows=JSON.parse(await readFile(args[0]));
    if(args.includes('--check-audio')){
      seen=rows;
      return writeFile(args[1],JSON.stringify({checked:0,checkedIds:[],changes:[]}));
    }
    return writeFile(args[1],JSON.stringify(rows.map(l=>({...l,readings:[{start:0,end:2,reading:'きょう'}]}))));
  }});
  assert.deepEqual(steps,['generate_readings.py','manage_models.py','transcribe_local.py','align_local.py','generate_readings.py']);
  assert.deepEqual(result.vocalLocation,{count:1,moved:1,retained:1});
  assert.equal(seen[0].startUs,100000);
  assert.equal(seen[0].words.length,1);
  assert.equal(result.lines[0].timing.location.original.startUs,2200000);
  assert.equal(seen[1].startUs,3100000);
  assert.ok(result.lines[1].timing.issues.includes('vocal-location-uncertain'));
});

test('failed or cancelled whole-song location keeps existing time and never downloads a model',async()=>{
  for(const mode of ['off','missing','failed','cancel']){
    const input=await fixture(),ctrl=new AbortController(),calls=[];
    const importedCues=[0,1].map(i=>({surface:'今日は晴れ',startUs:1000000*i,endUs:1000000*(i+1)}));
    const result=await generateArtifacts({...input,signal:ctrl.signal,importedCues,
      options:{...input.options,vocalLocation:true,align:mode!=='off'},
      runPython:async(script,args)=>{
        if(script==='generate_readings.py')return readings(script,args);
        calls.push(script);
        if(script==='manage_models.py')return JSON.stringify({models:[{id:DEFAULT_ASR_MODEL,installed:mode!=='missing'}]});
        if(mode==='cancel')ctrl.abort();
        throw new Error('failed');
      }});
    assert.deepEqual(calls,mode==='off'?[]:mode==='missing'?['manage_models.py']:['manage_models.py','transcribe_local.py']);
    assert.equal(result.lines[0].timing.endUs,1000000);
    assert.equal(result.status,mode==='cancel'?'cancelled':'needs-review');
    if(mode==='failed')assert.match(result.phases[3].message,/沿用导入时间轴/);
  }
});

test('location refuses collisions with word timestamps and resolves small edge overlaps without mutating input',()=>{
  const cues=[0,1,2].map(i=>({surface:'はれ',startUs:i*1000000,endUs:(i+1)*1000000}));
  cues[0].words=[{text:'はれ',startUs:0,endUs:1000000}];
  const lines=cues.map((c,i)=>({id:String(i),surface:c.surface,timing:{...c,issues:[]}}));
  const make=(i,startUs,endUs)=>({id:String(i),surface:'はれ',startUs,endUs,score:1,
    search:{startUs,endUs},words:[{text:'はれ',startUs,endUs}]});
  const candidates=[make(0,0,800000),make(1,940000,1700000),make(2,2000000,2900000)];
  const updated=applyVocalLocations(lines,cues,candidates,3000000);
  assert.equal(updated.count,2);
  assert.equal(updated.lines[0],lines[0]);
  assert.equal(updated.lines[1].timing.words[0].startUs,1000000);
  assert.equal(candidates[1].words[0].startUs,940000);
  const conflicts=applyVocalLocations(lines,cues,[candidates[0],make(1,400000,1400000),make(2,1500000,2700000)],3000000);
  assert.equal(conflicts.count,0);
  assert.equal(conflicts.retained,2);
});

test('recovered pickup yields a small overlap to the next measured onset and keeps bigger conflicts for review',()=>{
  const cues=[{startUs:5000000,endUs:6000000},{startUs:6000000,endUs:7000000}];
  const lines=cues.map((c,i)=>({id:String(i),surface:'はれ',timing:{...c,issues:[]}}));
  const candidates=lines.map(({id,surface},i)=>{
    const startUs=i?5940000:1000000,endUs=cues[i].endUs;
    return {id,surface,startUs,endUs,score:1,search:{startUs,endUs},pickup:!i,gapUs:i?0:4000000,
      words:[{text:surface,startUs,endUs}]};
  });
  const result=applyVocalLocations(lines,cues,candidates,7000000);
  assert.equal(result.pickups,1);
  assert.equal(result.lines[0].timing.words[0].endUs,5940000);
  assert.equal(candidates[0].endUs,6000000);
  candidates[1].startUs=candidates[1].search.startUs=candidates[1].words[0].startUs=5600000;
  const rejected=applyVocalLocations(lines,cues,candidates,7000000);
  assert.equal(rejected.gaps,1);
  assert.equal(rejected.lines[0].timing.startUs,5000000);
  assert.ok(rejected.lines[0].timing.issues.includes('vocal-gap-review'));
});
