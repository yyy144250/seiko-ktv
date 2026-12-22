import test from 'node:test';
import assert from 'node:assert/strict';
import {applyCueDrag, clampView, hitTestCue, neighborBounds, peaksFromSamples, timeToX, visibleCues, xToTime} from '../shared/waveform.mjs';

test('waveform peaks keep the loudest sample in each bucket', () => {
  const samples = Float32Array.from([0, 0.2, -0.8, 0.1, 0.4, -0.3]);
  const peaks = peaksFromSamples(samples, 3);
  assert.equal(peaks.length, 3);
  assert.ok(Math.abs(peaks[0] - 0.2) < 1e-6);
  assert.ok(Math.abs(peaks[1] - 0.8) < 1e-6);
  assert.ok(Math.abs(peaks[2] - 0.4) < 1e-6);
});

test('timeline mapping stays reversible inside the visible window', () => {
  const view = clampView(2_000_000, 8_000_000, 20_000_000);
  assert.deepEqual(view, {startUs: 2_000_000, durationUs: 8_000_000});
  const x = timeToX(6_000_000, view.startUs, view.durationUs, 400);
  assert.equal(x, 200);
  assert.equal(Math.round(xToTime(x, view.startUs, view.durationUs, 400)), 6_000_000);
  assert.deepEqual(clampView(-1_000_000, 30_000_000, 20_000_000), {startUs: 0, durationUs: 20_000_000});
});

test('cue drag moves and resizes without crossing neighbors or collapsing', () => {
  const moved = applyCueDrag({mode: 'move', startUs: 2_000_000, endUs: 4_000_000, deltaUs: 3_004_000, minStartUs: 1_000_000, maxEndUs: 6_000_000});
  assert.deepEqual(moved, {startUs: 4_000_000, endUs: 6_000_000});
  const start = applyCueDrag({mode: 'start', startUs: 2_000_000, endUs: 4_000_000, deltaUs: -2_000_000, minStartUs: 1_500_000, maxEndUs: 6_000_000});
  assert.deepEqual(start, {startUs: 1_500_000, endUs: 4_000_000});
  const end = applyCueDrag({mode: 'end', startUs: 2_000_000, endUs: 4_000_000, deltaUs: -3_000_000, minStartUs: 0, maxEndUs: 8_000_000});
  assert.equal(end.startUs, 2_000_000);
  assert.equal(end.endUs, 2_080_000);
});

test('neighbor bounds and hit testing prefer handles over the cue body', () => {
  const lines = [
    {id: 'a', surface: '前', startUs: 0, endUs: 1_000_000},
    {id: 'b', surface: '中', startUs: 1_200_000, endUs: 2_400_000},
    {id: 'c', surface: '后', startUs: 3_000_000, endUs: 4_000_000},
  ];
  assert.deepEqual(neighborBounds(lines, 1, 5_000_000), {minStartUs: 1_000_000, maxEndUs: 3_000_000});
  const cues = visibleCues(lines, 0, 5_000_000, 500);
  assert.equal(cues.length, 3);
  assert.deepEqual(hitTestCue(cues[1].left + 2, cues), {index: 1, mode: 'start'});
  assert.deepEqual(hitTestCue((cues[1].left + cues[1].right) / 2, cues), {index: 1, mode: 'move'});
  assert.equal(hitTestCue(270, cues), null);
});
