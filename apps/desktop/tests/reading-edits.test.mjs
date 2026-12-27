import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {applyReadingChoice,editReading,readingStatus} from '../shared/reading-edits.mjs';
import {checkAudioReadings,correctDraft} from '../electron/reading-check.mjs';

const parts=[{start:0,end:1,reading:'ほし'},{start:1,end:2,reading:'くず'}];
const row={id:'x',surface:'星屑',startUs:0,endUs:1000000,
  readings:parts.map(r=>({...r,provider:'fugashi-unidic-lite'}))};
const change={id:'x',surface:'星屑',word:'星屑',start:0,end:2,before:'ほしくず',reading:'かけら',
  strong:true,reason:'supported',evidence:['a','b'].map(model=>({model,track:'original',vote:'candidate',
    margin:2,gain:1,candidateLogp:-.5}))};

async function check(t,line,changes=[change],includeConfirmed=false){
  const directory=await mkdtemp(path.join(tmpdir(),'reading-edits-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return checkAudioReadings({lines:[line],directory,includeConfirmed,signal:new AbortController().signal,
    runPython:async (_,args)=>{
      const [input]=JSON.parse(await readFile(args[0],'utf8'));
      assert.equal(input.confirmed,includeConfirmed?false:line.confirmed);
      assert.equal(input.readingsConfirmed,includeConfirmed?false:line.readingsConfirmed);
      assert.deepEqual(input.readings,line.readings);
      await writeFile(args[1],JSON.stringify({checkedIds:['x'],checked:1,changes}));
    }});
}

test('manual recheck listens to confirmed rows without changing confirmations or bypassing span locks',async t=>{
  for(const flags of [{confirmed:true},{readingsConfirmed:true}]){
    const line={...row,...flags};
    await assert.rejects(check(t,line),/不一致/);
    const report=await check(t,line,[change],true);
    assert.equal(report.checked,1);
    assert.deepEqual(line,{...row,...flags});
    assert.equal(correctDraft([line],report)[0],line);
    assert.equal(applyReadingChoice([line],{kind:'batch',changes:report.changes})[0],line);
    await assert.rejects(check(t,{...line,readings:[parts[0],{...parts[1],locked:true}]},[change],true),/不一致/);
  }
});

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

test('manual adoption and restore only reopen the selected reading, including legacy confirmations',()=>{
  const candidate={...change,parts,strong:false,reason:'no-word-time'};
  const other={...row,id:'y',confirmed:true};
  for(const flags of [{confirmed:true},{confirmed:false,readingsConfirmed:true,textConfirmed:true,timingConfirmed:true}]){
    const line={...row,...flags,readings:parts,startLocked:true,endLocked:true,mora:{timings:[]}};
    const [adopted,untouched]=applyReadingChoice([line,other],{kind:'adopt',change:candidate});
    assert.equal(untouched,other);
    assert.equal(readingStatus(adopted.readings,candidate),'applied');
    assert.equal(adopted.mora,undefined);
    assert.equal(adopted.confirmed,false);
    assert.equal(adopted.readingsConfirmed,false);
    assert.equal(adopted.textConfirmed,true);
    assert.equal(adopted.timingConfirmed,true);
    assert.equal(adopted.startLocked,true);
    assert.equal(adopted.endLocked,true);
    const [restored]=applyReadingChoice([{...adopted,confirmed:true,readingsConfirmed:true}],{kind:'restore',change:candidate});
    assert.deepEqual(restored,{...adopted,readings:parts});
  }
});

test('batch adoption never reopens a confirmed reading even for a single candidate',()=>{
  const candidate={...change,parts};
  const batch=changes=>applyReadingChoice([row],{kind:'batch',changes})[0];
  for(const flags of [{confirmed:true},{readingsConfirmed:true}]){
    const line={...row,...flags};
    assert.equal(applyReadingChoice([line],{kind:'batch',changes:[candidate]})[0],line);
  }
  for(const patch of [{strong:false},{reason:'original'},{retain:true}]){
    assert.equal(batch([{...candidate,...patch}]),row);
  }
  assert.equal(readingStatus(batch([candidate]).readings,candidate),'applied');
});

test('manual choices still reject stale lyrics, edited readings and individually locked spans',()=>{
  const candidate={...change,parts,strong:false,retain:true,reason:'original'};
  const adopt=line=>applyReadingChoice([line],{kind:'adopt',change:candidate})[0];
  assert.equal(readingStatus(adopt({...row,readingsConfirmed:true}).readings,candidate),'applied');
  for(const patch of [{surface:'新詞'}, ...[{reading:'せい'},{locked:true},{confirmed:true}].map(r=>({
    readings:[{...parts[0],...r},parts[1]]
  }))]){
    const line={...row,...patch,confirmed:true};
    assert.equal(adopt(line),line);
  }
});
