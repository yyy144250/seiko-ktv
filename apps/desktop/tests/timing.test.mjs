// 覆盖：字幕显示提前量（lead-in）如何把声学时间变成画面时间，以及设置范围校验。
// 这些测试不启动 Electron 窗口，只测 Node 侧共享模块。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {displayRanges,leadInMs} from '../shared/timing.mjs';

const cases=JSON.parse(await readFile(new URL('../../../tests/fixtures/subtitle-timing.json',import.meta.url),'utf8'));
// 共享夹具里的每一组样例：显示区间要和预期一致，且计算过程不能改写输入的声学时间。
for(const sample of cases) test(sample.name,()=>{
  const before=structuredClone(sample.lines);
  assert.deepEqual(displayRanges(sample.lines,sample.leadInMs),sample.expected);
  assert.deepEqual(sample.lines,before);
});
// 提前量默认 300ms；负数、过大、小数和非整数类型都要拒绝。
test('lead-in defaults to 300ms and rejects out of bounds settings',()=>{
  assert.equal(leadInMs(),300);
  for(const value of [-1,1501,.5,true,'300'])assert.throws(()=>leadInMs(value));
});
