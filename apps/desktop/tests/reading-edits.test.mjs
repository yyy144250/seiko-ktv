import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {editReading,readingStatus} from '../shared/reading-edits.mjs';
import {checkAudioReadings,correctDraft} from '../electron/reading-check.mjs';

const parts=[{start:0,end:1,reading:'ほし'},{start:1,end:2,reading:'くず'}];
const row={id:'x',surface:'星屑',startUs:0,endUs:1000000,
  readings:parts.map(r=>({...r,provider:'fugashi-unidic-lite'}))};
const change={id:'x',surface:'星屑',word:'星屑',start:0,end:2,before:'ほしくず',reading:'かけら',
  strong:true,reason:'supported',evidence:['a','b'].map(model=>({model,track:'original',vote:'candidate',
    margin:2,gain:1,candidateLogp:-.5}))};

async function check(t,line,changes=[change]){
  const directory=await mkdtemp(path.join(tmpdir(),'reading-edits-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return checkAudioReadings({lines:[line],directory,signal:new AbortController().signal,
    runPython:(_,args)=>writeFile(args[1],JSON.stringify({checkedIds:['x'],checked:1,changes}))});
}

test('whole-word corrections round trip original boundaries in a new draft and manual review',async t=>{
  const report=await check(t,row);
  const [c]=report.changes;
  assert.deepEqual(c.parts,parts);
  assert.equal(readingStatus(parts,c),'pending');
  const [draft]=correctDraft([row],report);
  assert.deepEqual(draft.readings,[{start:0,end:2,reading:'かけら',provider:'audio-kana'}]);
  const applied=editReading(parts,c);
  assert.equal(readingStatus(applied,c),'applied');
  assert.deepEqual(editReading(applied,c,true),parts);
  const manual=[{...parts[0],reading:'せい'},parts[1]];
  assert.equal(editReading(manual,c),manual);
  assert.equal(readingStatus(manual,c),'stale');
  assert.deepEqual(correctDraft([row],{changes:[{...c,strong:false}]})[0].readings,row.readings);
});

test('compound changes cannot cross locked parts, gaps, or competing proposals',async t=>{
  for(const patch of [{locked:true},{confirmed:true},{start:2,end:3}])
    await assert.rejects(check(t,{...row,readings:[parts[0],{...parts[1],...patch}]}),/不一致/);
  await assert.rejects(check(t,row,[change,{...change,start:1,before:'くず'}]),/不一致/);
});
