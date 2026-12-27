// 覆盖：审阅（review）的打开、保存、导出闸门，以及媒体按 Range 流式读取。
// 这些测试不启动 Electron 窗口，只测 Node 侧审阅与媒体模块。运行：在 apps/desktop 目录执行 npm test。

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
// 重新打开已完成的生成结果时，应恢复已保存的审阅稿，而不是重跑模型或改回原始时间。
test('opening a finished generation resumes saved review without rerunning models',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  state.review=validateReview(state,{...state.review,lines:state.review.lines.map(l=>({...l,endUs:2500000,confirmed:true}))});
  const reloaded=JSON.parse(JSON.stringify(state));
  assert.equal(openReview(reloaded,'generation').lines[0].endUs,2500000);
  assert.equal(reloaded.generation.lines[0].timing.endUs,2000000);
  assert.equal(requireExportable(reloaded,{generationId:'generation',revision:1}).lines[0].confirmed,true);
});
// 提前量（lead-in）是显示设置，保存时不能挪动声学时间，也不能把已确认行改回未确认。
test('lead-in setting saves independently without moving or unconfirming acoustic times',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.equal(state.review.leadInMs,300);
  state.review.lines[0].confirmed=true;
  const saved=validateReview(state,{...state.review,leadInMs:500});
  assert.deepEqual(saved.lines,state.review.lines);
  assert.equal(saved.leadInMs,500);
  assert.throws(()=>validateReview(state,{...state.review,leadInMs:-100}));
});
// 旧审阅稿缺 leadInMs 时只迁移一次：补默认值并升 revision，重复打开不能再升。
test('legacy review migration advances revision once and preserves old export snapshots',()=>{
  const state=fixture();state.review=openReview(state,'generation');delete state.review.leadInMs;
  const migrated=openReview(state,'generation');
  assert.equal(migrated.revision,1);assert.equal(migrated.leadInMs,300);
  state.review=migrated;assert.equal(openReview(state,'generation').revision,1);
});
// 成对排版和倒计时是显示选项，保存后歌词时间保持不变，非法 layout 必须拒绝。
test('pair layout and countdown save without changing lyric times',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.equal(state.review.layout,'pair');assert.equal(state.review.countdown,true);
  const saved=validateReview(state,{...state.review,layout:'single',countdown:false});
  assert.equal(saved.layout,'single');assert.equal(saved.countdown,false);
  assert.deepEqual(saved.lines,state.review.lines);
  assert.throws(()=>validateReview(state,{...state.review,layout:'stacked'}));
});
// 卡拉 OK 填色默认开启，可单独关闭且不改歌词时间；旧稿缺字段时补默认并只升一次 revision。
test('karaoke fill is on by default and can be turned off without changing lyric times',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.equal(state.review.karaoke,true);
  assert.equal(state.review.style.fontSizePx,80);
  assert.equal(state.review.showRomaji,false);
  const saved=validateReview(state,{...state.review,karaoke:false});
  assert.equal(saved.karaoke,false);
  assert.deepEqual(saved.lines,state.review.lines);
  state.review=saved;
  assert.equal(openReview(state,'generation').karaoke,false);
  const legacy=fixture();legacy.review=openReview(legacy,'generation');delete legacy.review.karaoke;
  const migrated=openReview(legacy,'generation');
  assert.equal(migrated.karaoke,true);assert.equal(migrated.revision,1);
});
// 旧稿缺画面宽高时补「跟随原视频」，只升一次 revision。
test('legacy review without frame size migrates once',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  delete state.review.style.frame;delete state.review.style.frameWidth;delete state.review.style.frameHeight;
  const migrated=openReview(state,'generation');
  assert.equal(migrated.style.frame,'source');assert.equal(migrated.style.frameWidth,1920);assert.equal(migrated.style.frameHeight,1080);
  assert.equal(migrated.revision,1);
  state.review=migrated;assert.equal(openReview(state,'generation').revision,1);
});
// 过期 revision、歌词被改过的生成结果，都不能再保存或导出当前工作。
test('stale results and revision conflicts cannot mutate or export current work',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.throws(()=>validateReview(state,{...state.review,revision:4}));
  state.text='changed';assert.throws(()=>openReview(state,'generation'));
  assert.throws(()=>requireExportable(state,{generationId:'generation',revision:0,allowUnreviewed:true}));
});
// 坏时间轴可以存成草稿；即便显式允许未审阅导出，非法时间也不能放行。
test('bad timing can be saved as draft, but even explicit unreviewed acceptance cannot export it',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  assert.throws(()=>requireExportable(state,{generationId:'generation',revision:0}));
  assert.ok(requireExportable(state,{generationId:'generation',revision:0,allowUnreviewed:true}));
  state.review=validateReview(state,{...state.review,lines:state.review.lines.map(l=>({...l,endUs:0}))});
  assert.equal(reviewIssues(state.review,5000000)[0].messages.length,1);
  assert.throws(()=>requireExportable(state,{generationId:'generation',revision:1,allowUnreviewed:true}));
});
// 注音区间必须落在 Unicode 码点/字形边界上，读音本身只能是平假名。
test('reading mapping validates codepoint grapheme boundaries and hiragana',()=>{
  const state=fixture();state.review=openReview(state,'generation');
  for(const reading of [{start:0,end:20,reading:'きょう'},{start:0,end:2,reading:'漢字'}])
    assert.throws(()=>validateReview(state,{...state.review,lines:state.review.lines.map(l=>({...l,readings:[reading]}))}));
  const changed={...state.review,lines:state.review.lines.map(l=>({...l,surface:'𠮷野',readings:[{start:0,end:2,reading:'よしの'}]}))};
  assert.equal(validateReview(state,changed).lines[0].readings[0].end,2);
});
// ASS 字幕按厘秒取整后，原本不相邻的两条 cue 也不能变成重叠。
test('ASS rounding cannot create overlapping export cues',()=>{
  const issues=reviewIssues({lines:[{id:'a',startUs:1000,endUs:2000},{id:'b',startUs:3000,endUs:9000}]},2000000);
  assert.equal(issues[1].messages.length,1);
});
// 本地媒体流要支持按字节定位、后缀范围和 HEAD；非法 Range 必须拒绝。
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

test('subtitle hold migrates once and can be disabled without affecting reviewed times',()=>{
  const state=fixture();
  state.review=openReview(state,'generation');
  assert.equal(state.review.holdMs,600);
  state.review.lines[0].confirmed=true;
  delete state.review.holdMs;
  const before=structuredClone(state.review.lines);
  state.review=openReview(state,'generation');
  assert.equal(state.review.holdMs,600);
  assert.equal(state.review.revision,1);
  assert.equal(openReview(state,'generation').revision,1);
  for(const holdMs of [-1,1501,true,'600',.25]) assert.throws(()=>validateReview(state,{...state.review,holdMs}));
  state.review=validateReview(state,{...state.review,holdMs:0});
  assert.equal(openReview(state,'generation').holdMs,0);
  assert.deepEqual(state.review.lines,before);
});

test('mora curves survive save, source toggles, and locks, and expire on edits',async()=>{
  const {fillPlan,fillProgress,moraKey}=await import('../shared/karaoke-fill.mjs');
  const {editLine}=await import('../shared/review-anchors.mjs');
  const state=fixture(), line=openReview(state,'generation').lines[0];
  const mora={key:moraKey(line),stable:3,count:5,curves:[
    [[0,20,2],[50,100,1]],[[100,130,1]],[[130,160,1]],[[160,200,1]]]};
  state.generation.lines[0].mora=mora;
  state.review=openReview(state,'generation');
  const current=state.review.lines[0];
  assert.equal(fillPlan(current).source,'mora');
  assert.equal(fillPlan(current,false).source,'estimated');
  const window=fillPlan(current).windows[0];
  assert.equal(fillProgress(window,200000),2/3);
  assert.equal(fillProgress(window,490000),2/3);
  assert.equal(fillProgress(window,1000000),1);
  assert.equal(editLine(current,{readings:[]}).mora,undefined);
  assert.equal(editLine(current,{endUs:1999000}).mora,undefined);
  const saved=validateReview(state,{...state.review,moraEnabled:false,lines:[{...current,confirmed:true,startLocked:true}]});
  assert.equal(saved.moraEnabled,false);
  assert.deepEqual(saved.lines[0].mora,mora);
  assert.ok(saved.lines[0].confirmed&&saved.lines[0].startLocked);
  for(const bad of [{readings:[]},{endUs:1990000},{mora:{...mora,curves:[[[0,201,1]],[],[],[]]}}]){
    assert.equal(validateReview(state,{...state.review,lines:[{...current,...bad}]}).lines[0].mora,undefined);
  }
});

test('fill timing defaults to sync, migrates once and preserves acoustic times',()=>{
  const state=fixture();
  state.review=openReview(state,'generation');
  assert.equal(state.review.fillLeadMs,0);
  state.review.lines[0].confirmed=true;
  for(const fillLeadMs of [-210,-5,201,10.1,105,null,true,'100'])
    assert.throws(()=>validateReview(state,{...state.review,fillLeadMs}),/变色时机/);
  const delayed=validateReview(state,{...state.review,fillLeadMs:-200});
  assert.equal(delayed.fillLeadMs,-200);
  assert.deepEqual(delayed.lines,state.review.lines);
  const saved=validateReview(state,{...state.review,fillLeadMs:150,karaoke:false});
  assert.deepEqual(saved.lines,state.review.lines);
  state.review=saved;
  assert.equal(openReview(state,'generation').fillLeadMs,150);
  delete state.review.fillLeadMs;
  assert.equal(requireExportable(state,{generationId:'generation',revision:1}).fillLeadMs,0);
  state.review=openReview(state,'generation');
  assert.equal(state.review.fillLeadMs,0);
  assert.equal(state.review.revision,2);
  assert.equal(openReview(state,'generation').revision,2);
});

import {fillPlan, moraKey} from '../shared/karaoke-fill.mjs';
import {confirmationLabel, editLine} from '../shared/review-anchors.mjs';

test('direct mode survives save, keeps the guarded alternative and falls back by line',()=>{
  const state=fixture();
  state.review=openReview(state,'generation');
  const row=state.review.lines[0];
  const curves=[[[0,20,2],[50,100,1]],[[100,130,1]],[[130,160,1]],[[160,200,1]]];
  const directCurves=structuredClone(curves);
  directCurves[0][0][0]=10;
  row.mora={curves,directCurves,key:moraKey(row),stable:2,count:5};
  row.words=[{text:row.surface,startUs:0,endUs:2000000}];
  const saved=validateReview(state,{...state.review,moraMode:'direct'});
  const line=saved.lines[0];
  assert.equal(fillPlan(line,true,saved.moraMode).source,'direct');
  assert.equal(fillPlan(line,true,'direct').windows[0].curve[0][0],10);
  assert.equal(fillPlan(line).windows[0].curve[0][0],0);
  assert.equal(fillPlan(line,false,'direct').source,'words');
  delete line.mora.directCurves;
  assert.equal(fillPlan(line,true,'direct').source,'words');
  delete line.words;
  assert.equal(fillPlan(line,true,'direct').source,'estimated');
  assert.throws(()=>validateReview(state,{...state.review,moraMode:'auto'}),/音拍模式/);
});

test('review confirmation origins are per field, trusted at save and unknown for legacy rows',()=>{
  const state=fixture();
  state.review=openReview(state,'generation');
  const row=state.review.lines[0];
  row.textConfirmed=true;
  const changed=editLine(row,{readingsConfirmed:true});
  assert.equal(confirmationLabel(changed,'textConfirmed'),'已确认（来源未知）');
  assert.equal(confirmationLabel(changed,'readingsConfirmed'),'手动确认');
  state.review=validateReview(state,{...state.review,lines:[changed]});
  const automated=editLine(state.review.lines[0],{timingConfirmed:true});
  const saved=validateReview(state,{...state.review,lines:[automated]},'automation').lines[0];
  assert.equal(saved.confirmed,true);
  assert.deepEqual(saved.confirmationSources,{readingsConfirmed:'manual',timingConfirmed:'automation'});
  assert.equal(confirmationLabel(saved,'timingConfirmed'),'工具确认');
  assert.equal(confirmationLabel(saved),'多种来源');
  assert.deepEqual(editLine(saved,{startUs:10000}).confirmationSources,{readingsConfirmed:'manual'});
  assert.equal(editLine(saved,{confirmed:false}).confirmationSources,undefined);
});
