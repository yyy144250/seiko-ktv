import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {textDigest} from '../electron/domain.mjs';
import {openReview,validateReview,reviewIssues,requireExportable} from '../electron/review.mjs';
import {fileResponse} from '../electron/media-stream.mjs';

function fixture(){
  return {text:'今日は晴れ',video:{id:'video',metadata:{durationUs:5000000}},generation:{id:'generation',videoId:'video',textDigest:textDigest('今日は晴れ'),status:'needs-review',artifacts:[],
    lines:[{id:'one',surface:'今日は晴れ',readings:[{start:0,end:2,reading:'きょう'}],timing:{startUs:0,endUs:2000000}}]}};
}
test('opening a finished generation resumes saved review without rerunning models',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  state.review=validateReview(state,{...state.review,lines:state.review.lines.map(l=>({...l,endUs:2500000,confirmed:true}))});
  const reloaded=JSON.parse(JSON.stringify(state));
  assert.equal(openReview(reloaded,'generation').lines[0].endUs,2500000);
  assert.equal(reloaded.generation.lines[0].timing.endUs,2000000);
  assert.equal(requireExportable(reloaded,{generationId:'generation',revision:1}).lines[0].confirmed,true);
});
test('lead-in setting saves independently without moving or unconfirming acoustic times',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.equal(state.review.leadInMs,300);
  state.review.lines[0].confirmed=true;
  const saved=validateReview(state,{...state.review,leadInMs:500});
  assert.deepEqual(saved.lines,state.review.lines);
  assert.equal(saved.leadInMs,500);
  assert.throws(()=>validateReview(state,{...state.review,leadInMs:-100}));
});
test('legacy review migration advances revision once and preserves old export snapshots',()=>{
  const state=fixture();state.review=openReview(state,'generation');delete state.review.leadInMs;
  const migrated=openReview(state,'generation');
  assert.equal(migrated.revision,1);assert.equal(migrated.leadInMs,300);
  state.review=migrated;assert.equal(openReview(state,'generation').revision,1);
});
test('pair layout and countdown save without changing lyric times',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.equal(state.review.layout,'pair');assert.equal(state.review.countdown,true);
  const saved=validateReview(state,{...state.review,layout:'single',countdown:false});
  assert.equal(saved.layout,'single');assert.equal(saved.countdown,false);
  assert.deepEqual(saved.lines,state.review.lines);
  assert.throws(()=>validateReview(state,{...state.review,layout:'stacked'}));
});
test('karaoke fill is on by default and can be turned off without changing lyric times',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.equal(state.review.karaoke,true);
  const saved=validateReview(state,{...state.review,karaoke:false});
  assert.equal(saved.karaoke,false);
  assert.deepEqual(saved.lines,state.review.lines);
  state.review=saved;
  assert.equal(openReview(state,'generation').karaoke,false);
  const legacy=fixture();legacy.review=openReview(legacy,'generation');delete legacy.review.karaoke;
  const migrated=openReview(legacy,'generation');
  assert.equal(migrated.karaoke,true);assert.equal(migrated.revision,1);
});
test('stale results and revision conflicts cannot mutate or export current work',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.throws(()=>validateReview(state,{...state.review,revision:4}));
  state.text='changed';assert.throws(()=>openReview(state,'generation'));
  assert.throws(()=>requireExportable(state,{generationId:'generation',revision:0,allowUnreviewed:true}));
});
test('bad timing can be saved as draft, but even explicit unreviewed acceptance cannot export it',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.throws(()=>requireExportable(state,{generationId:'generation',revision:0}));
  assert.ok(requireExportable(state,{generationId:'generation',revision:0,allowUnreviewed:true}));
  state.review=validateReview(state,{...state.review,lines:state.review.lines.map(l=>({...l,endUs:0}))});
  assert.equal(reviewIssues(state.review,5000000)[0].messages.length,1);
  assert.throws(()=>requireExportable(state,{generationId:'generation',revision:1,allowUnreviewed:true}));
});
test('reading mapping validates codepoint grapheme boundaries and hiragana',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  for(const reading of [{start:0,end:20,reading:'きょう'},{start:0,end:2,reading:'漢字'}])
    assert.throws(()=>validateReview(state,{...state.review,lines:state.review.lines.map(l=>({...l,readings:[reading]}))}));
  const changed={...state.review,lines:state.review.lines.map(l=>({...l,surface:'𠮷野',readings:[{start:0,end:2,reading:'よしの'}]}))};
  assert.equal(validateReview(state,changed).lines[0].readings[0].end,2);
});
test('ASS rounding cannot create overlapping export cues',()=>{
  const issues=reviewIssues({lines:[{id:'a',startUs:1000,endUs:2000},{id:'b',startUs:3000,endUs:9000}]},2000000);
  assert.equal(issues[1].messages.length,1);
});
test('media streaming supports byte seek, suffix, HEAD and rejects malformed ranges',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'seiko-media-'));const file={path:path.join(dir,'test.wav'),type:'audio/wav'};
  await writeFile(file.path,'0123456789');
  const request=range=>new Request('https://unused.invalid',{headers:{Range:range}});
  const r=await fileResponse(file,request('bytes=2-5'));assert.equal(r.status,206);assert.equal(await r.text(),'2345');assert.equal(r.headers.get('content-range'),'bytes 2-5/10');
  assert.equal(await(await fileResponse(file,request('bytes=-3'))).text(),'789');
  assert.equal((await fileResponse(file,request('bytes=20-'))).status,416);
  assert.equal((await fileResponse(file,request('bytes=0-1,4-5'))).status,416);
  const head=await fileResponse(file,new Request('https://unused.invalid',{method:'HEAD'}));assert.equal(head.headers.get('content-length'),'10');assert.equal(await head.text(),'');
});
