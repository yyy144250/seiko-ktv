import test from 'node:test';
import assert from 'node:assert/strict';
import {planRange, applyTimingProposal, editLine, validateAnchors} from '../shared/review-anchors.mjs';
import {splitLine, mergeLine, deleteLine} from '../shared/review-edit.mjs';
import {validateReview, openReview, protectedReview, rebaseReview, publishReview} from '../electron/review.mjs';
import {textDigest} from '../electron/domain.mjs';

function stateWithReview() {
  const text='空\n空\n海\n空', lines=text.split('\n').map((surface,i)=>({surface,id:'a'+i,
    timing:{startUs:1000000*i,endUs:1000000*i+800000}}));
  const state={video:{id:'v',metadata:{durationUs:4000000,sha256:'source'}},text,
    generation:{id:'g',videoId:'v',textDigest:textDigest(text),videoSha256:'source',lines,status:'needs-review',artifacts:[]}};
  state.review=openReview(state,'g');
  return state;
}

test('legacy confirmations are independent on edit, locking alone does not confirm',()=>{
  const row={...stateWithReview().review.lines[0],confirmed:true};
  const changed=editLine(row,{readings:[{start:0,end:1,reading:'そら'}]});
  assert.equal(changed.textConfirmed,true);
  assert.equal(changed.timingConfirmed,true);
  assert.equal(changed.confirmed,false);
  assert.equal(editLine(changed,{readingsConfirmed:true}).confirmed,true);
  const locked=editLine(changed,{startLocked:true});
  assert.equal(locked.confirmed,false);
  assert.throws(()=>editLine(locked,{startUs:2}),/解锁/);
  assert.equal(editLine(editLine(locked,{startLocked:false}),{startUs:2}).startUs,2);
});

test('locks roundtrip and reject missing, overlapping or silently removed anchors',()=>{
  const state=stateWithReview();
  const draft=structuredClone(state.review);
  draft.lines[0]=editLine(draft.lines[0],{endLocked:true,textConfirmed:true});
  state.review=validateReview(state,draft);
  const saved=openReview(JSON.parse(JSON.stringify(state)),'g');
  assert.ok(saved.lines[0].endLocked && saved.lines[0].textConfirmed);
  const changed=structuredClone(saved);
  changed.lines[0].endUs=900000;
  assert.throws(()=>validateReview(state,changed),/解锁/);
  delete changed.lines[0].endLocked;
  assert.throws(()=>validateReview(state,changed),/解锁/);
  changed.lines[0].endLocked=false;
  assert.equal(validateReview(state,changed).lines[0].endUs,900000);
  assert.throws(()=>validateAnchors([{startUs:null,startLocked:true}],1),/冲突/);
  assert.throws(()=>validateAnchors([{endUs:7,endLocked:true},{startUs:6,startLocked:true}],10),/冲突/);
  assert.throws(()=>validateAnchors([{endLocked:'true'}],1),/标记/);
  assert.throws(()=>deleteLine(saved,0),/解锁/);
  assert.throws(()=>mergeLine(saved,0),/解锁/);
  assert.throws(()=>splitLine(saved,0,1,1,'new'),/解锁/);
});

test('range recomputation respects partial endpoints, repeated lyrics and confirmed islands',()=>{
  const {review}=stateWithReview();
  review.lines[0].startLocked=true;
  review.lines[1].endLocked=true;
  review.lines[1].readingsConfirmed=true;
  review.lines[2].confirmed=true;
  const groups=planRange(review,'a0','a3',4000000);
  assert.deepEqual(groups.map(g=>[g.startUs,g.endUs,g.lines.map(l=>l.id)]),
    [[0,1800000,['a0','a1']],[2800000,4000000,['a3']]]);
  const proposal={generationId:'g',revision:0,firstId:'a0',lastId:'a3',
    cues:[0,1,3].map(i=>({id:'a'+i,surface:'空',startUs:i*1000000+100000,endUs:i*1000000+700000}))};
  const before=structuredClone(review);
  const preview=applyTimingProposal(review,proposal,4000000);
  assert.deepEqual(review,before);
  assert.equal(preview.lines[0].startUs,0);
  assert.equal(preview.lines[0].endUs,700000);
  assert.equal(preview.lines[1].endUs,1800000);
  assert.equal(preview.lines[1].readingsConfirmed,true);
  assert.equal(preview.lines[2],review.lines[2]);
  assert.equal(preview.lines[3].startUs,3100000);
  for (const patch of [{revision:1},{generationId:'other'},{cues:[]},{cues:proposal.cues.toReversed()}])
    assert.throws(()=>applyTimingProposal(review,{...proposal,...patch},4000000));
  proposal.cues[0].endUs=1500000;
  assert.throws(()=>applyTimingProposal(review,proposal,4000000),/重叠/);
  assert.throws(()=>planRange(review,'a2','a2',4000000),/已确认/);
});

test('regeneration rebases by occurrence and never copies anchors to changed video or text',()=>{
  const state=stateWithReview();
  state.review.lines[1].startLocked=true;
  state.review.lines[2].confirmed=true;
  const prior=protectedReview(state);
  const generation=structuredClone(state.generation);
  generation.id='new';
  for (const line of generation.lines) line.id='new-'+line.id;
  const saved=rebaseReview(prior,generation);
  assert.equal(saved.generationId,'new');
  assert.deepEqual(saved.lines[1].sourceIds,['new-a1']);
  assert.ok(saved.lines[1].startLocked && saved.lines[2].confirmed);
  assert.equal(saved.lines[0].startLocked,undefined);
  assert.equal(validateReview({...state,generation,review:saved},saved).lines[1].startUs,1000000);
  state.video.metadata.sha256='changed';
  assert.throws(()=>protectedReview(state),/改变/);
  state.video.metadata.sha256='source';
  state.text+='追加';
  assert.throws(()=>protectedReview(state),/改变/);
});

test('a crash after first publish leaves the protected draft accessible on the interrupted generation',()=>{
  const state=stateWithReview();
  state.review.lines[0].endLocked=true;
  const snapshot=protectedReview(state);
  const current={...state.generation,id:'new',status:'running'};
  publishReview(state,snapshot,current);
  assert.equal(state.review,null);
  assert.ok(state.reviewHistory.g.lines[0].endLocked);
  const interrupted=JSON.parse(JSON.stringify(state));
  interrupted.generation.status='interrupted';
  assert.ok(openReview(interrupted,'new').lines[0].endLocked);
  publishReview(state,snapshot,{...current,status:'needs-review'});
  assert.ok(state.review.lines[0].endLocked);
});

test('manual reading edits survive regeneration before confirmation',()=>{
  const state=stateWithReview();
  assert.equal(protectedReview(state),null);
  state.review.lines[0].readings=[{start:0,end:1,reading:'そら'}];
  const next={...state.generation,id:'next',lines:state.generation.lines.map((line,i)=>({...line,id:'b'+i}))};
  const review=rebaseReview(protectedReview(state),next);
  assert.equal(review.lines[0].id,'b0');
  assert.equal(review.lines[0].readings[0].reading,'そら');
  assert.equal(review.lines[0].confirmed,false);
});

test('regeneration refreshes recovered phrases and supported readings without replacing manual work',()=>{
  const state=stateWithReview();
  const original=[{start:0,end:1,reading:'くう'}];
  state.generation.lines[0].readings=original;
  state.review.lines[0].readings=structuredClone(original);
  state.review.lines[1].readings=[{start:0,end:1,reading:'そら'}];
  state.review.lines[3].startLocked=true;
  const next=structuredClone(state.generation);
  next.id='repaired';
  next.lines[0].readingChanges=[{start:0,end:1,before:'くう',reading:'そら',strong:true,reason:'supported'}];
  for (const line of next.lines) Object.assign(line.timing,{valid:true});
  for (const line of next.lines.slice(1)) {
    line.timing.recovered=true;
    line.timing.startUs+=50000;
  }
  const draft=rebaseReview(protectedReview(state),next);
  assert.equal(draft.lines[0].readings[0].reading,'そら');
  assert.equal(draft.lines[1].readings[0].reading,'そら');
  assert.deepEqual(draft.lines.map(l=>l.startUs),[0,1000000,2050000,3000000]);
  next.lines[2].timing.endUs=3100000;
  assert.equal(rebaseReview(protectedReview(state),next).lines[2].endUs,2800000);
});

test('a corrected shared window can join a previously drifted ending across alignment modes',()=>{
  const state=stateWithReview();
  state.review.lines[0].readings=[{start:0,end:1,reading:'そら'}];
  const next=structuredClone(state.generation);
  state.generation.lines[3].timing.issues=['outside-coarse-window'];
  next.id='global';
  next.alignmentReport={mode:'global-repaired'};
  next.lines[2].timing={valid:true,recovered:true,startUs:2400000,endUs:3200000,issues:[]};
  next.lines[3].timing={valid:true,startUs:3400000,endUs:3900000,issues:[]};
  const snapshot=protectedReview(state);
  assert.deepEqual(rebaseReview(snapshot,next).lines.map(l=>l.startUs),[0,1000000,2400000,3400000]);
  next.lines[3].timing.issues=['unmatched-lyric'];
  assert.deepEqual(rebaseReview(snapshot,next).lines.map(l=>l.startUs),[0,1000000,2000000,3000000]);
});

import {previewVocalLocations} from '../shared/review-anchors.mjs';

test('old confirmed imports have an explicit timing preview, preserving manual edits and locks',()=>{
  const state=stateWithReview(),{review,generation}=state;
  review.lines.forEach(l=>l.confirmed=true);
  review.lines[1].startLocked=true;
  review.lines[2].endUs-=100000;
  review.lines[3].surface='改';
  const located=generation.lines.map(l=>({...l,timing:{...l.timing,valid:true,startUs:l.timing.startUs+100000,
    location:{original:l.timing},words:[{text:l.surface,startUs:l.timing.startUs+100000,endUs:l.timing.endUs}]}}));
  const next=previewVocalLocations(review,located,4000000);
  assert.equal(next.lines[0].startUs,100000);
  assert.equal(next.lines[0].confirmed,false);
  assert.equal(next.lines[0].readingsConfirmed,true);
  assert.equal(next.lines[0].textConfirmed,true);
  assert.equal(next.lines[0].timingConfirmed,false);
  assert.equal(review.lines[0].startUs,0);
  assert.equal(review.lines[0].confirmed,true);
  for(let i=1;i<4;i++)assert.equal(next.lines[i],review.lines[i]);
  assert.equal(previewVocalLocations(next,located,4000000),null);
  located[0].timing.endUs=1100000;
  assert.equal(previewVocalLocations(review,located,4000000),null);
});
