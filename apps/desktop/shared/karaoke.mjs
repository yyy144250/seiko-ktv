/**
 * KTV 画面规则：左右双句 pair layout、karaoke 开关、倒计时圆点。
 * 校对预览和导出共用这些纯函数。不调用 `window.kana`，不含 React state。
 *
 * 时间单位均为微秒。`layout` 缺省按 `pair`；`karaoke`/`countdown` 缺省视为开启。
 */

import {fillLeadMs,holdMs} from './timing.mjs';

/** 倒计时最多 4 个圆点。 */
export const COUNTDOWN_DOTS = 4;
/** 前奏至少 2 秒才显示开场倒计时。 */
export const COUNTDOWN_MIN_GAP_US = 2_000_000;
/** 每个圆点对应 1 秒。 */
export const COUNTDOWN_DOT_US = 1_000_000;
/** 间隔达到 4 秒视为新段落，即使没有空行标记。 */
export const COUNTDOWN_SECTION_GAP_US = 4_000_000;

/** 画面布局：只有显式 `'single'` 才是单句居中，否则左右双句。 */
export function stageLayout(review) {
  return review?.layout === 'single' ? 'single' : 'pair';
}

/** 倒计时开关：只有显式 `false` 才关闭。 */
export function countdownOn(review) {
  return review?.countdown !== false;
}

/** karaoke 渐进变色开关：只有显式 `false` 才关闭。 */
export function karaokeOn(review) {
  return review?.karaoke !== false;
}

/** 本句开始到上一句结束（或曲首 0）的间隔。缺时间时返回 0。 */
function lineGapUs(lines, index) {
  const start = lines[index]?.startUs;
  if (start == null) return 0;
  const previousEnd = index > 0 ? lines[index - 1]?.endUs : 0;
  return start - (previousEnd ?? 0);
}

/** 是否为新段落起点：空行标记，或与上一句间隔达到段落阈值。第一句不算。 */
export function startsSection(lines, index) {
  if (index <= 0) return false;
  return !!lines[index]?.paragraphBreakBefore || lineGapUs(lines, index) >= COUNTDOWN_SECTION_GAP_US;
}

/** 只有全曲第一句参加倒计时，段落边界仅影响双句排版。 */
export function countdownEligible(lines, index) {
  return index === 0 && lineGapUs(lines, 0) >= COUNTDOWN_MIN_GAP_US;
}

/**
 * 左右双句配对规则：非 single 布局、还有下一句、本句未强制单独一行，
 * 且下一句不是新段落起点。
 */
export function pairsWithNext(lines, index, layout) {
  return layout !== 'single' && index + 1 < lines.length && lines[index]?.pairWithNext !== false && !startsSection(lines, index + 1);
}

/** 按配对规则把行下标分成一组或两组。 */
export function pairGroups(lines, layout) {
  const groups = [];
  for (let index = 0; index < lines.length; ) {
    if (pairsWithNext(lines, index, layout)) {
      groups.push([index, index + 1]);
      index += 2;
    } else {
      groups.push([index]);
      index += 1;
    }
  }
  return groups;
}

/**
 * 计算某句的倒计时计划。圆点数 = min(4, 间隔秒数)。
 * 倒计时从 `startUs - dots * 1s` 开始，到本句演唱开始结束。
 */
export function countdownPlan(lines, index) {
  if (!countdownEligible(lines, index)) return null;
  const start = lines[index].startUs;
  const gap = lineGapUs(lines, index);
  const dots = Math.min(COUNTDOWN_DOTS, Math.floor(gap / COUNTDOWN_DOT_US));
  if (dots < 1) return null;
  return {index, startUs: start - dots * COUNTDOWN_DOT_US, endUs: start, dots};
}

/** 一组字幕的出现时间：显示提前量与倒计时起点取更早者，让歌词在圆点出现时已在画面上。 */
export function groupAppearUs(lines, ranges, group, countdownEnabled) {
  const display = ranges[group[0]]?.startUs;
  const plan = countdownEnabled ? countdownPlan(lines, group[0]) : null;
  if (display == null) return plan?.startUs ?? null;
  return plan ? Math.min(display, plan.startUs) : display;
}

/** 只平移变色曲线，按 ASS 厘秒精度限制在本组可见范围内。 */
export function effectiveFillLeadMs(line, window, setting) {
  if (!window || line.startUs == null || line.endUs == null) return 0;
  const cs = us => Math.floor((us + 5000) / 10000);
  const earliest = Math.max(0, cs(line.startUs) - cs(window.appearUs)) * 10;
  const latest = Math.min(0, cs(line.endUs) - cs(window.untilUs)) * 10;
  return Math.max(latest, Math.min(fillLeadMs(setting), earliest));
}

/**
 * 预览、逐句提示和 AI 查询共用同一组可见边界。
 * 整组唱完后短暂停留，最晚在下一组出现或视频结束时收起。
 */
export function subtitleWindows(lines, ranges, layout, countdownEnabled = false, options = {}) {
  const windows = [];
  const holdUs = holdMs(options.holdMs) * 1000;
  const groups = pairGroups(lines, layout);
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex];
    const last = ranges[group[group.length - 1]];
    const appear = groupAppearUs(lines, ranges, group, countdownEnabled);
    if (appear == null || last?.endUs == null) continue;
    const next = groups[groupIndex + 1];
    const nextAppear = next ? groupAppearUs(lines, ranges, next, countdownEnabled) : null;
    const until = Math.min(last.endUs + holdUs, nextAppear ?? Infinity, options.durationUs ?? Infinity);
    windows.push({indexes:group, appearUs:appear, untilUs:until});
  }
  return windows;
}

export function visibleIndexes(lines, ranges, positionUs, layout, countdownEnabled = false, options = {}) {
  return subtitleWindows(lines, ranges, layout, countdownEnabled, options)
    .filter(w=>positionUs>=w.appearUs && positionUs<w.untilUs).flatMap(w=>w.indexes);
}

/**
 * 当前倒计时状态：剩余圆点数，以及 left/right/center（跟随 pair layout）。
 * 未开启或不在倒计时窗口内返回 `null`。
 */
export function countdownState(lines, positionUs, enabled, layout = 'pair') {
  const plan = enabled && countdownPlan(lines, 0);
  if (!plan || positionUs < plan.startUs || positionUs >= plan.endUs) return null;
  const remaining = Math.min(plan.dots, Math.ceil((plan.endUs - positionUs) / COUNTDOWN_DOT_US));
  return {index:0, remaining, side:pairsWithNext(lines, 0, layout) ? 'left' : 'center'};
}
