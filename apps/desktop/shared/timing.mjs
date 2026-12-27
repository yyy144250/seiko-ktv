/**
 * 字幕显示时间计算。声学时间（演唱 startUs/endUs）保持不变，只把画面上的
 * 出现时间往前挪。渲染进程预览和导出共用；不调用 `window.kana`，不含 React。
 */

/** 默认字幕提前量：300 毫秒。 */
export const DEFAULT_LEAD_IN_MS = 300;
export const DEFAULT_HOLD_MS = 600;
export const DEFAULT_FILL_LEAD_MS = 0;

// 保留旧稿正值的含义。负值延后，0 跟随原始对齐结果。
export function fillLeadMs(value = DEFAULT_FILL_LEAD_MS) {
  if (!Number.isInteger(value) || value < -200 || value > 200 || value % 10)
    throw new Error('变色时机须在 -200 到 200 毫秒之间，步长 10 毫秒');
  return value;
}

/** 唱完后最多停留的毫秒数。只延长整组字幕的可见时间。 */
export function holdMs(value = DEFAULT_HOLD_MS) {
  if (!Number.isInteger(value) || value < 0 || value > 1500) throw new Error('字幕停留须为 0–1500 毫秒的整数');
  return value;
}
/** 校验并返回提前量。`undefined` 回落到默认值；非法值抛错。 */
export function leadInMs(value) {
  if (value === undefined) return DEFAULT_LEAD_IN_MS;
  if (!Number.isInteger(value) || value < 0 || value > 1500) throw new Error('字幕提前量须为 0–1500 毫秒的整数');
  return value;
}

// Acoustic times remain immutable. Only the derived display start moves.
// Keep previous ends intact and avoid collisions at ASS centisecond precision.
/**
 * 由演唱时间推导画面显示区间。`startUs` 可能被提前，但不会早于上一句结束，
 * 也不会在 ASS 百分之一秒精度上与上一句重叠。`limited` 表示提前量被缩短。
 */
export function displayRanges(lines, setting) {
  const lead = leadInMs(setting) * 1000;
  let previousEnd = 0, previousAssEnd = 0;
  return lines.map(line => {
    const {startUs, endUs} = line;
    if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) || startUs < 0 || startUs >= endUs)
      return {startUs, endUs, limited: false};
    const desired = Math.max(0, startUs - lead);
    const start = Math.min(startUs, Math.max(desired, previousEnd, previousAssEnd * 10000));
    const assStart = Math.floor((start + 5000) / 10000);
    previousEnd = Math.max(previousEnd, endUs);
    previousAssEnd = Math.max(previousAssEnd, assStart + 1, Math.floor((endUs + 5000) / 10000));
    return {startUs: start, endUs, limited: start > desired};
  });
}

// Advisory only. Very short imports may be ad-libs, and long notes can be real.
export function timingHint({surface,startUs,endUs},timing) {
  if(!Number.isSafeInteger(startUs)||!Number.isSafeInteger(endUs)||startUs>=endUs)return '';
  if (timing?.startUs===startUs && timing.endUs===endUs && timing.issues?.includes('vocal-gap-review'))
    return '前方字幕空档检测到持续人声，请复听上一句结尾和本句开头';
  const span=endUs-startUs;
  if(span>20_000_000)return '单句超过 20 秒，请检查是否跨过间奏或尾奏';
  const chars=Array.from(surface.replace(/[\s\p{P}]/gu,'')).length;
  if(chars>=4 && span<chars*80_000)
    return chars+' 个字符只有 '+Math.round(span/1000)+' 毫秒，请试听并核对相邻句的时间';
  return '';
}
