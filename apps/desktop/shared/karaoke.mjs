/**
 * KTV 画面规则：左右双句 pair layout、karaoke 开关、倒计时圆点。
 * 校对预览和导出共用这些纯函数。不调用 `window.kana`，不含 React state。
 *
 * 时间单位均为微秒。`layout` 缺省按 `pair`；`karaoke`/`countdown` 缺省视为开启。
 */

/** 倒计时最多 4 个圆点。 */
export const COUNTDOWN_DOTS = 4;
/** 与上一句间隔至少 2 秒才可能出现倒计时。 */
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

/**
 * 倒计时资格：间隔至少 2 秒，且是第一句或新段落第一句。
 * 圆点只出现在这些位置，避免每句开唱前都闪一下。
 */
export function countdownEligible(lines, index) {
  const gap = lineGapUs(lines, index);
  if (gap < COUNTDOWN_MIN_GAP_US) return false;
  return index === 0 || startsSection(lines, index);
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
function groupAppearUs(lines, ranges, group, countdownEnabled) {
  const display = ranges[group[0]]?.startUs;
  const plan = countdownEnabled ? countdownPlan(lines, group[0]) : null;
  if (display == null) return plan?.startUs ?? null;
  return plan ? Math.min(display, plan.startUs) : display;
}

/**
 * 当前播放位置应显示的行下标。一组从 appear 起显示，直到本组结束或下一组出现。
 */
export function visibleIndexes(lines, ranges, positionUs, layout, countdownEnabled = false) {
  const shown = [];
  const groups = pairGroups(lines, layout);
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex];
    const first = ranges[group[0]];
    const last = ranges[group[group.length - 1]];
    const appear = groupAppearUs(lines, ranges, group, countdownEnabled);
    if (appear == null || last?.endUs == null) continue;
    const next = groups[groupIndex + 1];
    const nextAppear = next ? groupAppearUs(lines, ranges, next, countdownEnabled) : null;
    const until = nextAppear == null ? last.endUs : Math.min(last.endUs, nextAppear);
    if (positionUs >= appear && positionUs < until) shown.push(...group);
  }
  return shown;
}

/**
 * 当前倒计时状态：剩余圆点数，以及 left/right/center（跟随 pair layout）。
 * 未开启或不在倒计时窗口内返回 `null`。
 */
export function countdownState(lines, positionUs, enabled, layout = 'pair') {
  if (!enabled) return null;
  for (let index = 0; index < lines.length; index++) {
    const plan = countdownPlan(lines, index);
    if (!plan || positionUs < plan.startUs || positionUs >= plan.endUs) continue;
    const remaining = Math.max(1, Math.min(plan.dots, Math.ceil((plan.endUs - positionUs) / COUNTDOWN_DOT_US)));
    const group = pairGroups(lines, layout).find(item => item.includes(index)) || [index];
    const side = group.length === 1 ? 'center' : group[0] === index ? 'left' : 'right';
    return {index, remaining, side};
  }
  return null;
}
