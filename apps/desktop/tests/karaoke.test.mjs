import test from 'node:test';
import assert from 'node:assert/strict';
import {countdownState,karaokeOn,visibleIndexes} from '../shared/karaoke.mjs';

const lines=[
  {startUs:4_000_000,endUs:6_000_000},
  {startUs:8_500_000,endUs:9_500_000},
  {startUs:10_000_000,endUs:12_000_000},
];
const ranges=lines.map(line=>({...line}));

test('pair layout keeps the earlier line on the left and the next line on the right',()=>{
  assert.deepEqual(visibleIndexes(lines,ranges,4_200_000,'pair'),[0,1]);
  assert.deepEqual(visibleIndexes(lines,ranges,8_700_000,'pair'),[0,1]);
  assert.deepEqual(visibleIndexes(lines,ranges,10_200_000,'pair'),[2]);
  assert.deepEqual(visibleIndexes(lines,ranges,4_200_000,'single'),[0]);
  assert.deepEqual(visibleIndexes(lines,ranges,7_000_000,'single'),[]);
});

test('a line can stay alone instead of pairing with the next line',()=>{
  const solo=lines.map((line,index)=>index===0?{...line,pairWithNext:false}:line);
  assert.deepEqual(visibleIndexes(solo,ranges,4_200_000,'pair'),[0]);
  assert.deepEqual(visibleIndexes(solo,ranges,8_700_000,'pair'),[1,2]);
});

test('countdown shows lyrics early and only before the first line or a new section',()=>{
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
  assert.deepEqual(countdownState(section,9_000_000,true),{index:1,remaining:3,side:'left'});
  assert.deepEqual(visibleIndexes(section,sectionRanges,9_000_000,'pair',true),[1,2]);
});

test('karaoke fill stays on unless it is explicitly turned off',()=>{
  assert.equal(karaokeOn(),true);
  assert.equal(karaokeOn({}),true);
  assert.equal(karaokeOn({karaoke:true}),true);
  assert.equal(karaokeOn({karaoke:false}),false);
});
