/** Both renderer and main process use the same anchor and proposal rules. */
const checks = ['textConfirmed', 'readingsConfirmed', 'timingConfirmed'];
const locks = ['startLocked', 'endLocked'];

export const fixedTime = line => Boolean(line.confirmed || line.timingConfirmed || (line.startLocked && line.endLocked));
export const protectedLine = line => Boolean(line.confirmed || [...checks, ...locks].some(key => line[key]));

export function editLine(line, patch) {
  for (const edge of ['start', 'end']) {
    const key = edge+'Us';
    if (line[edge+'Locked'] && key in patch && patch[key] !== line[key]) throw new Error('请先解锁演唱时间');
  }
  const next = {...line, ...patch};
  if (['readings','surface','startUs','endUs','words'].some(key=>key in patch && line[key]!==patch[key])) delete next.mora;
  for (const key of checks) next[key] = patch.confirmed ?? patch[key] ?? (line.confirmed || !!line[key]);
  if ('surface' in patch && patch.surface !== line.surface) {
    next.textConfirmed = next.readingsConfirmed = next.timingConfirmed = false;
    delete next.words;
  }
  if ('readings' in patch) next.readingsConfirmed = false;
  if ('startUs' in patch || 'endUs' in patch) {
    next.timingConfirmed = false;
    if (!patch.words) delete next.words;
  }
  if ('translation' in patch || 'chorus' in patch || 'romaji' in patch) next.textConfirmed = false;
  next.confirmed = checks.every(key => next[key]);
  return next;
}

export function validateAnchors(lines, duration, previous = []) {
  const byId = new Map(lines.map(line => [line.id, line]));
  for (const old of previous) {
    const next = byId.get(old.id);
    for (const edge of ['start', 'end']) {
      const lock = edge+'Locked';
      if (old[lock] && next?.[lock] !== false && (!next || !next[lock] || next[edge+'Us'] !== old[edge+'Us']))
        throw new Error('锁定时间已变化，请先明确解锁再编辑');
    }
  }
  let last = 0;
  for (const [i, line] of lines.entries()) {
    for (const flag of [...locks, ...checks]) {
      if (line[flag] !== undefined && typeof line[flag] !== 'boolean') throw new Error('锁定或确认标记无效');
    }
    for (const edge of ['start','end']) {
      if (!fixedTime(line) && !line[edge+'Locked']) continue;
      const time = line[edge+'Us'];
      if (!Number.isSafeInteger(time) || time < last || time > duration ||
          (edge === 'start' ? time === duration : time === 0) ||
          (edge === 'end' && (fixedTime(line) || line.startLocked) && time <= line.startUs))
        throw new Error('第 '+(i+1)+' 句的锁定或已确认时间缺失、越界或冲突');
      last = time;
    }
  }
}

/** Group consecutive free boundaries, using locked endpoints as hard crop limits. */
export function planRange(review, firstId, lastId, duration) {
  const {lines} = review;
  const first = lines.findIndex(l => l.id === firstId);
  const last = lines.findIndex(l => l.id === lastId);
  if (first < 0 || last < first) throw new Error('请选择有效的连续歌词范围');
  validateAnchors(lines, duration);
  const groups = [];
  let lower = lines.slice(0,first).reduce((end,line)=>Math.max(end,line.endUs ?? line.startUs ?? 0),0);
  const upper = lines.slice(last+1).reduce((start,line)=>Math.min(start,line.startUs ?? line.endUs ?? duration),duration);
  let pending = [];
  function flush(endUs) {
    if (!pending.length) return;
    if (!(0 <= lower && lower < endUs && endUs <= duration)) throw new Error('区间没有可用时间，请检查相邻句与锁定位置');
    groups.push({lines:pending, startUs:lower, endUs});
    pending = [];
  }
  for (const line of lines.slice(first, last+1)) {
    if (fixedTime(line) || line.startLocked) {
      flush(line.startUs);
      if (line.startUs < lower) throw new Error('锁定时间与上一句冲突');
      lower = line.startUs;
    }
    if (!fixedTime(line)) pending.push({id:line.id, surface:line.surface});
    if (fixedTime(line) || line.endLocked) {
      flush(line.endUs);
      lower = line.endUs;
    }
  }
  flush(upper);
  if (lower > upper) throw new Error('锁定时间与下一句冲突');
  if (!groups.length) throw new Error('所选时间均已确认或锁定，请先取消时间确认或解锁');
  // Keep an isolated edge line near its supplied timing in the absence of neighbours.
  if (first === last) {
    const line = lines[first], group = groups[0];
    if (lines[first-1]?.endUs == null && !line.startLocked && line.startUs != null)
      group.startUs = Math.max(group.startUs, line.startUs-1_000_000);
    if (lines[first+1]?.startUs == null && !line.endLocked && line.endUs != null)
      group.endUs = Math.min(group.endUs, line.endUs+1_000_000);
    if (group.startUs >= group.endUs || group.endUs-group.startUs > 60_000_000)
      throw new Error('请先将本句大致时间调整到 60 秒以内，且不与邻句重叠');
  }
  return groups;
}

export function applyTimingProposal(review, proposal, duration) {
  if (proposal.generationId !== review.generationId || proposal.revision !== review.revision)
    throw new Error('校对版本已变化，请重新校准');
  const groups = planRange(review, proposal.firstId, proposal.lastId, duration);
  const changes = new Map();
  const original = new Map(review.lines.map(line => [line.id, line]));
  let index = 0;
  for (const group of groups) {
    let previous = group.startUs;
    for (const item of group.lines) {
      const cue = proposal.cues[index++];
      if (cue?.id !== item.id || cue.surface !== item.surface) throw new Error('候选与校对行不一致');
      const line = original.get(item.id);
      const startUs = line.startLocked ? line.startUs : cue.startUs;
      const endUs = line.endLocked ? line.endUs : cue.endUs;
      if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) ||
          startUs < previous || startUs >= endUs || endUs > group.endUs)
        throw new Error('校准候选越界或重叠，已保留原时间');
      previous = endUs;
      changes.set(item.id, editLine(line, {startUs, endUs, words:cue.words}));
    }
  }
  if (index !== proposal.cues.length) throw new Error('候选行数不一致');
  return {...review, lines:review.lines.map(line => changes.get(line.id) || line)};
}
