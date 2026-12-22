// 覆盖：审阅稿的拆行、合并、删行，以及这些编辑经过保存/导出后的 Unicode 注音与来源约束。
// 这些测试不启动 Electron 窗口，只测 Node 侧审阅编辑。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {splitLine,mergeLine,deleteLine} from '../shared/review-edit.mjs';
import {openReview,validateReview,requireExportable} from '../electron/review.mjs';
import {textDigest} from '../electron/domain.mjs';
function fixture(){
  const state={text:'𠮷野へ行く',video:{id:'v',metadata:{durationUs:5000000}},generation:{id:'g',videoId:'v',textDigest:textDigest('𠮷野へ行く'),status:'needs-review',artifacts:[],lines:[{id:'l1',surface:'𠮷野へ行く',readings:[{start:0,end:2,reading:'よしの'},{start:3,end:4,reading:'い'}],timing:{startUs:0,endUs:4000000}}]}};
  state.review=openReview(state,'g');return state;
}
// 拆行/合并后，注音偏移、来源 ID 和可编辑时间都要能保存并导出，原始生成结果不能被改写。
test('split/merge keep Unicode ruby offsets, provenance and editable times through save/export',()=>{
  const state=fixture(), original=structuredClone(state.generation);
  const split=splitLine(state.review,0,3,2000000,'new-id');
  assert.equal(split.lines[1].surface,'行く');assert.equal(split.lines[1].readings[0].start,0);
  state.review=validateReview(state,split);
  assert.equal(requireExportable(state,{generationId:'g',revision:1,allowUnreviewed:true}).lines.length,2);
  const merged=mergeLine(state.review,0);assert.equal(merged.lines[0].readings[1].start,4);
  state.review=validateReview(state,merged);assert.equal(state.review.lines.length,1);
  assert.deepEqual(state.generation,original);
});
// 删光所有行可以存草稿，但不能导出；重复 ID 或伪造来源必须在保存时失败。
test('deleting all rows saves a draft but cannot export; duplicate IDs and false provenance fail',()=>{
  const state=fixture();
  assert.throws(()=>validateReview(state,{...state.review,lines:[state.review.lines[0],state.review.lines[0]]}));
  assert.throws(()=>validateReview(state,{...state.review,lines:[{...state.review.lines[0],sourceIds:['missing']}]}));
  state.review=validateReview(state,deleteLine(state.review,0));
  assert.throws(()=>requireExportable(state,{generationId:'g',revision:1,allowUnreviewed:true}));
});
// 拆行位置不能切进注音中间、不能落在组合字形内部，拆分时间也必须落在该行范围内。
test('splits reject partial ruby, non-grapheme positions and out-of-range times',()=>{
  const {review}=fixture();
  assert.throws(()=>splitLine(review,0,1,2000000,'new'));
  assert.throws(()=>splitLine(review,0,3,4000000,'new'));
  const emoji={...review,lines:[{...review.lines[0],surface:'👨‍👩‍👧家族',readings:[]}]};
  assert.throws(()=>splitLine(emoji,0,1,2000000,'new'));
});
