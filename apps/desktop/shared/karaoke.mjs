export const COUNTDOWN_DOTS = 4;
export const COUNTDOWN_MIN_GAP_US = 2_000_000;
export const COUNTDOWN_DOT_US = 1_000_000;
export const COUNTDOWN_SECTION_GAP_US = 4_000_000;

export function stageLayout(review) {
  return review?.layout === 'single' ? 'single' : 'pair';
}

export function countdownOn(review) {
  return review?.countdown !== false;
}

export function karaokeOn(review) {
  return review?.karaoke !== false;
}

function lineGapUs(lines, index) {
  const start = lines[index]?.startUs;
  if (start == null) return 0;
  const previousEnd = index > 0 ? lines[index - 1]?.endUs : 0;
  return start - (previousEnd ?? 0);
}

export function startsSection(lines, index) {
  if (index <= 0) return false;
  return !!lines[index]?.paragraphBreakBefore || lineGapUs(lines, index) >= COUNTDOWN_SECTION_GAP_US;
}

export function countdownEligible(lines, index) {
  const gap = lineGapUs(lines, index);
  if (gap < COUNTDOWN_MIN_GAP_US) return false;
  return index === 0 || startsSection(lines, index);
}

export function pairsWithNext(lines, index, layout) {
  return layout !== 'single' && index + 1 < lines.length && lines[index]?.pairWithNext !== false && !startsSection(lines, index + 1);
}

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

export function countdownPlan(lines, index) {
  if (!countdownEligible(lines, index)) return null;
  const start = lines[index].startUs;
  const gap = lineGapUs(lines, index);
  const dots = Math.min(COUNTDOWN_DOTS, Math.floor(gap / COUNTDOWN_DOT_US));
  if (dots < 1) return null;
  return {index, startUs: start - dots * COUNTDOWN_DOT_US, endUs: start, dots};
}

function groupAppearUs(lines, ranges, group, countdownEnabled) {
  const display = ranges[group[0]]?.startUs;
  const plan = countdownEnabled ? countdownPlan(lines, group[0]) : null;
  if (display == null) return plan?.startUs ?? null;
  return plan ? Math.min(display, plan.startUs) : display;
}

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
