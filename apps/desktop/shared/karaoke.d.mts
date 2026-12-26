/**
 * `karaoke.mjs` 的 TypeScript 声明：pair layout、karaoke 开关、倒计时。
 * 本文件不调用 `window.kana`。
 */

export const COUNTDOWN_DOTS: number;
export const COUNTDOWN_MIN_GAP_US: number;
export const COUNTDOWN_DOT_US: number;
export const COUNTDOWN_SECTION_GAP_US: number;
export function stageLayout(review?: {layout?: string} | null): 'single' | 'pair';
export function countdownOn(review?: {countdown?: boolean} | null): boolean;
export function karaokeOn(review?: {karaoke?: boolean} | null): boolean;
export function startsSection(lines: {startUs?: number | null; endUs?: number | null; paragraphBreakBefore?: boolean}[], index: number): boolean;
export function countdownEligible(lines: {startUs?: number | null; endUs?: number | null; paragraphBreakBefore?: boolean}[], index: number): boolean;
export function pairsWithNext(lines: {pairWithNext?: boolean; paragraphBreakBefore?: boolean; startUs?: number | null; endUs?: number | null}[], index: number, layout: 'single' | 'pair'): boolean;
export function pairGroups(lines: {pairWithNext?: boolean; paragraphBreakBefore?: boolean; startUs?: number | null; endUs?: number | null}[], layout: 'single' | 'pair'): number[][];
export function groupAppearUs(lines: {startUs:number|null;endUs:number|null}[], ranges: {startUs:number|null}[], group:number[], countdownEnabled:boolean):number|null;
export function effectiveFillLeadMs(startUs:number|null,appearUs:number|null,setting?:number):number;
export function visibleIndexes(
  lines: {startUs: number | null; endUs: number | null; paragraphBreakBefore?: boolean; pairWithNext?: boolean}[],
  ranges: {startUs: number | null; endUs: number | null}[],
  positionUs: number,
  layout: 'single' | 'pair',
  countdownEnabled?: boolean,
  options?: {holdMs?: number; durationUs?: number},
): number[];
export function countdownState(
  lines: {startUs: number | null; endUs: number | null; pairWithNext?: boolean; paragraphBreakBefore?: boolean}[],
  positionUs: number,
  enabled: boolean,
  layout?: 'single' | 'pair',
): {index: number; remaining: number; side: 'left' | 'right' | 'center'} | null;
