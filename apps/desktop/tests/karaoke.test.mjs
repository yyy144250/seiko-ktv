// 覆盖：卡拉 OK 预览的成对排版、倒计时，以及 karaoke 填色默认开启。
// 这些测试不启动 Electron 窗口，只测 Node 侧共享模块。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {countdownState,effectiveFillLeadMs,karaokeOn,subtitleWindows,visibleIndexes} from '../shared/karaoke.mjs';

const lines=[
  {startUs:4_000_000,endUs:6_000_000},
  {startUs:8_500_000,endUs:9_500_000},
  {startUs:10_000_000,endUs:12_000_000},
];
const ranges=lines.map(line=>({...line}));

// 成对排版时，当前行在左、下一行在右；单行模式只显示正在唱的那一行。
test('pair layout keeps the earlier line on the left and the next line on the right',()=>{
  assert.deepEqual(visibleIndexes(lines,ranges,4_200_000,'pair'),[0,1]);
  assert.deepEqual(visibleIndexes(lines,ranges,8_700_000,'pair'),[0,1]);
  assert.deepEqual(visibleIndexes(lines,ranges,10_200_000,'pair'),[2]);
  assert.deepEqual(visibleIndexes(lines,ranges,4_200_000,'single'),[0]);
  assert.deepEqual(visibleIndexes(lines,ranges,7_000_000,'single'),[]);
});

// 某一行关掉 pairWithNext 后必须单独显示，不能再和下行绑在一起。
test('a line can stay alone instead of pairing with the next line',()=>{
  const solo=lines.map((line,index)=>index===0?{...line,pairWithNext:false}:line);
  assert.deepEqual(visibleIndexes(solo,ranges,4_200_000,'pair'),[0]);
  assert.deepEqual(visibleIndexes(solo,ranges,8_700_000,'pair'),[1,2]);
});

// 倒计时只出现在全曲第一句之前，并提前把即将唱的歌词露出来。
test('countdown shows lyrics early and only before the first line',()=>{
  assert.deepEqual(countdownState(lines,1_000_000,true),{index:0,remaining:3,side:'left'});
  assert.equal(countdownState(lines,4_000_000,true),null);
  assert.equal(countdownState(lines,7_000_000,true),null);
  assert.deepEqual(visibleIndexes(lines,ranges,1_000_000,'pair',true),[0,1]);
  assert.deepEqual(visibleIndexes(lines,ranges,1_000_000,'pair',false),[]);
  const section=[
    {startUs:4_000_000,endUs:6_000_000},
    {startUs:12_000_000,endUs:14_000_000,paragraphBreakBefore:true},
    {startUs:15_000_000,endUs:17_000_000},
  ];
  const sectionRanges=section.map(line=>({...line}));
  assert.equal(countdownState(section,9_000_000,true),null);
  assert.deepEqual(visibleIndexes(section,sectionRanges,9_000_000,'pair',true),[]);
  assert.deepEqual(visibleIndexes(section,sectionRanges,12_000_000,'pair',true),[1,2]);
  assert.equal(countdownState([{startUs:1_999_999}],0,true),null);
  assert.equal(countdownState(lines,0,false),null);
});

// 卡拉 OK 填色默认开启；只有显式写成 karaoke:false 才关闭。
test('karaoke fill stays on unless it is explicitly turned off',()=>{
  assert.equal(karaokeOn(),true);
  assert.equal(karaokeOn({}),true);
  assert.equal(karaokeOn({karaoke:true}),true);
  assert.equal(karaokeOn({karaoke:false}),false);
});

test('hold keeps the whole pair until the next lead-in, without a blank frame or overlap',()=>{
  const display=ranges.map(r=>({...r,startUs:r.startUs-300000}));
  assert.deepEqual(visibleIndexes(lines,display,9_699_999,'pair'),[0,1]);
  assert.deepEqual(visibleIndexes(lines,display,9_700_000,'pair'),[2]);
  assert.deepEqual(visibleIndexes(lines,display,9_500_000,'pair',true,{holdMs:0}),[]);
  assert.deepEqual(visibleIndexes(lines,display,6_599_999,'single'),[0]);
  assert.deepEqual(visibleIndexes(lines,display,6_600_000,'single'),[]);
  assert.deepEqual(visibleIndexes(lines,display,12_800_000,'pair',false,{holdMs:1000}),[2]);
  assert.deepEqual(visibleIndexes(lines,display,12_800_000,'pair',false,{holdMs:1000,durationUs:12_800_000}),[]);
});

test('fill advance is limited by group visibility, including a countdown and a paired line',()=>{
  const [pair]=subtitleWindows(lines,ranges,'pair');
  assert.equal(effectiveFillLeadMs(lines[0],pair,100),0);
  assert.equal(effectiveFillLeadMs(lines[1],pair,100),100);
  assert.equal(effectiveFillLeadMs(lines[0],subtitleWindows(lines,ranges,'pair',true)[0],100),100);
  assert.equal(effectiveFillLeadMs(lines[0],{...pair,appearUs:3_954_000},150),50);
  assert.equal(effectiveFillLeadMs(lines[0],{...pair,appearUs:3_956_000},150),40);
  assert.equal(effectiveFillLeadMs(lines[0],pair,0),0);
  assert.equal(effectiveFillLeadMs({startUs:null,endUs:null},pair,200),0);
});

test('delayed fill respects the next group, paired display, hold and video end',()=>{
  const display=ranges.map(r=>({...r,startUs:r.startUs-420000}));
  const [pair,last]=subtitleWindows(lines,display,'pair',false,{durationUs:12_045_000});
  assert.equal(effectiveFillLeadMs(lines[0],pair,-200),-200);
  assert.equal(effectiveFillLeadMs(lines[1],pair,-200),-80);
  assert.equal(effectiveFillLeadMs(lines[2],last,-200),-50);
  const [solo]=subtitleWindows(lines,display,'single',false,{holdMs:0});
  assert.equal(effectiveFillLeadMs(lines[0],solo,-100),0);
  assert.equal(effectiveFillLeadMs(lines[0],undefined,-100),0);
});
