/**
 * `waveform.mjs` 的 TypeScript 声明：波形峰值、视口、字幕块拖动。
 * 本文件不调用 `window.kana`。
 */

export const MIN_CUE_US: number;
export const MIN_WINDOW_US: number;
export const DEFAULT_WINDOW_US: number;

export function peaksFromSamples(samples: ArrayLike<number>, peakCount: number): Float32Array;
export function mixToMono(buffer: {length: number; numberOfChannels: number; getChannelData(channel: number): Float32Array}): Float32Array;
export function clampView(startUs: number, windowUs: number, durationUs: number): {startUs: number; durationUs: number};
export function timeToX(timeUs: number, viewStartUs: number, viewDurationUs: number, width: number): number;
export function xToTime(x: number, viewStartUs: number, viewDurationUs: number, width: number): number;
export function neighborBounds(
  lines: {startUs: number | null; endUs: number | null}[],
  index: number,
  durationUs: number,
): {minStartUs: number; maxEndUs: number};
export function applyCueDrag(input: {
  mode: 'move' | 'start' | 'end';
  startUs: number;
  endUs: number;
  deltaUs: number;
  minStartUs?: number;
  maxEndUs: number;
}): {startUs: number; endUs: number};
export function hitTestCue(
  x: number,
  cues: {index: number; left: number; right: number}[],
  handlePx?: number,
): {index: number; mode: 'move' | 'start' | 'end'} | null;
export function visibleCues(
  lines: {id: string; surface: string; startUs: number | null; endUs: number | null}[],
  viewStartUs: number,
  viewDurationUs: number,
  width: number,
): {index: number; id: string; surface: string; left: number; right: number}[];
