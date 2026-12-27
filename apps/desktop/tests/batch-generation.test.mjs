// 在隔离项目库运行真实批量编排与落盘，只模拟 Python 读音和模型查询。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {generateBatch} from '../electron/batch-generation.mjs';
import {initialize, blank, createSong, listSongs, readSong} from '../electron/library.mjs';
import {hashFile} from '../electron/generation.mjs';
import {textDigest} from '../electron/domain.mjs';
import {createGenerationPreflight} from '../electron/generation-preflight.mjs';
import {DEFAULT_ASR_MODEL} from '../shared/models.mjs';

async function readings(script, [input, output]) {
  assert.equal(script, 'generate_readings.py');
  await writeFile(output, await readFile(input));
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'seiko-batch-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const {root: libraryRoot} = await initialize(root);
  const file = path.join(root, 'video.mp4');
  await writeFile(file, 'fixture');
  const video = {id: 'video', path: file, metadata: {audioCodec: 'aac', sha256: await hashFile(file), durationUs: 5000000}};
  const text = '静かな朝';
  const options = {align: false, audio: 'original', model: DEFAULT_ASR_MODEL};
  const songs = [];
  async function add(name, status, extra = {}) {
    const generation = status ? {id: randomUUID(), videoId: video.id, textDigest: textDigest(text),
      lines: [{surface: text}], options, status} : null;
    const overrides = typeof extra === 'function' ? extra(generation) : extra;
    const id = await createSong(libraryRoot, {...blank(), video, text, generation, ...overrides}, name);
    songs.push({id, name});
    return () => readSong(libraryRoot, id);
  }
  function batch(overrides = {}) {
    const signal = overrides.signal || new AbortController().signal;
    return generateBatch({root, libraryRoot, songs, options, runPython: readings, signal, progress: () => {},
      checkModels: createGenerationPreflight({root, signal, run: async () => '{"models":[]}'}), ...overrides});
  }
  return {libraryRoot, add, batch, options, text};
}

test('retry unfinished projects with their own options, including stale running records, only once', async t => {
  const {libraryRoot, add, batch, options} = await fixture(t);
  for (const status of ['partial','cancelled','failed','interrupted','running','needs-review']) await add(status, status);
  const cards = await listSongs(libraryRoot);
  assert.equal(cards.find(item => item.name === 'partial').stage, '部分失败');
  assert.equal(cards.find(item => item.name === 'running').stage, '已中断');
  const result = await batch({options: {...options, align: true}});
  assert.equal(result.generated, 5);
  assert.equal(result.summary.at(-1).status, 'skipped');
  assert.ok((await batch()).summary.every(item => item.status === 'skipped'));
});

test('edited, confirmed, exported, recovered and active projects are not replaced on retry', async t => {
  const {libraryRoot, add, batch} = await fixture(t);
  const edited = await add('edited','partial', g => ({review:{generationId:g.id,revision:1,lines:[]}}));
  await add('confirmed','cancelled', g => ({review:{generationId:g.id,revision:0,lines:[{confirmed:true}]}}));
  await add('exported','partial', g => ({exportRecord:{generationId:g.id}}));
  await add('recovered','failed',{recoveredFromBackup:true});
  await add('active','running', g => ({generation:{...g,ownerPid:process.ppid}}));
  const before = await edited();
  const result = await batch();
  assert.equal(result.generated, 0);
  assert.ok(result.summary.every(item => item.status === 'skipped' && item.reason));
  assert.deepEqual(await edited(), before);
  assert.equal((await listSongs(libraryRoot)).find(item => item.name === 'recovered').recoveredFromBackup, true);
});

test('missing models do not modify projects or prevent importing existing timing for the next song', async t => {
  const {add, batch, options, text} = await fixture(t);
  const pending = await add('pending','partial',g => ({generation:{...g,options:{...options,align:true}}}));
  const before = await pending();
  const timed = await add('timed', null, {importedSubtitles:{videoId:'video',text,cues:[{surface:text,startUs:0,endUs:1000000}]}});
  const result = await batch({options:{...options,align:true}});
  assert.equal(result.generated, 1);
  assert.equal(result.summary[0].status, 'failed');
  assert.match(result.summary[0].reason, /Whisper/);
  assert.deepEqual(await pending(), before);
  assert.equal((await timed()).generation.lines[0].timing.endUs, 1000000);
});

test('isolate exceptions and report failed phases without counting partial results as complete', async t => {
  const {add, batch} = await fixture(t);
  await add('bad option','failed',g => ({generation:{...g,options:{audio:'unknown'}}}));
  await add('phase failure');
  await add('ok');
  let count = 0;
  const result = await batch({runPython: async (...args) => {
    if (++count === 1) throw new Error('词典不可用');
    await readings(...args);
  }});
  assert.equal(result.generated, 1);
  assert.deepEqual(result.summary.map(item => item.status), ['failed','partial','needs-review']);
  assert.match(result.summary[1].reason,/词典不可用/);
  assert.equal((await batch()).generated, 1);
});

test('cancelling during a song preserves the finished project and leaves unstarted projects untouched', async t => {
  const {add, batch} = await fixture(t);
  await add('first');
  const stopped = await add('second');
  const last = await add('third');
  const controller = new AbortController();
  let count = 0;
  const result = await batch({signal:controller.signal, runPython:async (...args) => {
    await readings(...args);
    if (++count === 2) controller.abort();
  }});
  assert.equal(result.generated, 1);
  assert.deepEqual(result.summary.map(item => item.status), ['needs-review','cancelled','not-started']);
  assert.equal((await stopped()).generation.status,'cancelled');
  assert.equal((await last()).generation,null);
  assert.equal((await batch()).generated,2);
});

test('same lyrics with a new subtitle timeline reuse the new cues without reprocessing them twice', async t=>{
  const {add, batch, text} = await fixture(t);
  const read = await add('new time','needs-review',{
    importedSubtitles:{videoId:'video',text,cues:[{surface:text,startUs:500000,endUs:2400000}]},
  });
  assert.equal((await batch()).generated,1);
  assert.equal((await read()).generation.lines[0].timing.startUs,500000);
  assert.equal((await batch()).generated,0);
});

test('partial timing protection blocks batch even in a revision-zero snapshot',async t=>{
  const {add,batch}=await fixture(t);
  for(const flag of ['startLocked','endLocked','timingConfirmed','readingsConfirmed','textConfirmed'])
    await add(flag,'partial',g=>({reviewHistory:{[g.id]:{revision:0,lines:[{[flag]:true}]}}}));
  const result=await batch();
  assert.equal(result.summary.length,5);
  assert.ok(result.summary.every(item=>item.status==='skipped'));
});

test('refined LRC timing is current until the imported timestamps change',async t=>{
  const {add,batch,text}=await fixture(t);
  const cues=[{surface:text,lrc:true,startUs:0,endUs:2000000}];
  for(const changed of [false,true])await add('lrc-'+changed,'needs-review',generation=>({
    generation:{...generation,importedTimingDigest:textDigest(JSON.stringify(cues)),lines:[{surface:text,timing:{startUs:100000,endUs:1700000}}]},
    importedSubtitles:{text,format:'lrc',videoId:'video',cues:changed?[{...cues[0],endUs:3000000}]:cues}
  }));
  const result=await batch();
  assert.equal(result.summary[0].status,'skipped');
  assert.equal(result.generated,1);
});
