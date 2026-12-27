/**
 * `timing.mjs` 的 TypeScript 声明。`displayRanges` 的 `limited` 表示提前量被上一句截断。
 * 本文件不调用 `window.kana`。
 */

export const DEFAULT_LEAD_IN_MS: number;
export const DEFAULT_HOLD_MS: number;
export const DEFAULT_FILL_LEAD_MS: number;
export function fillLeadMs(value?: number): number;
export function holdMs(value?: number): number;
export function leadInMs(value?: number): number;
export function displayRanges(lines: {startUs:number|null;endUs:number|null}[], setting?:number): {startUs:number|null;endUs:number|null;limited:boolean}[];
export function timingHint(line:{surface:string;startUs:number|null;endUs:number|null},timing?:{startUs:number|null;endUs:number|null;issues:string[]}):string;
