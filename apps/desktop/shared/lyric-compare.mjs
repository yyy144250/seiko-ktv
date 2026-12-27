/**
 * 比较两份歌词正文，判断是否像专辑版/现场版不一致。
 * 只做行级对照，不改用户草稿。
 */

function linesOf(text) {
  return String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean);
}

function canonical(line) {
  return line.normalize('NFC').replace(/\s+/g, '');
}

/**
 * 输出 {same, leftCount, rightCount, onlyLeft, onlyRight, changed}。
 * changed 是同一行号但正文不同的条目。
 */
export function compareLyrics(left, right) {
  const a = linesOf(left), b = linesOf(right);
  const onlyLeft = [], onlyRight = [], changed = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (i >= a.length) onlyRight.push({index: i + 1, text: b[i]});
    else if (i >= b.length) onlyLeft.push({index: i + 1, text: a[i]});
    else if (canonical(a[i]) !== canonical(b[i])) changed.push({index: i + 1, left: a[i], right: b[i]});
  }
  const same = !onlyLeft.length && !onlyRight.length && !changed.length;
  return {same, leftCount: a.length, rightCount: b.length, onlyLeft, onlyRight, changed,
    mismatch: !same && (a.length !== b.length || changed.length >= Math.max(2, Math.ceil(Math.min(a.length, b.length) * 0.2)))};
}

/** 对齐问题代码 → 中文说明。未知代码原样返回。 */
export function issueLabel(code) {
  return ({
    'alignment-needs-review': '对齐结果需人工确认',
    'imported-timing-needs-review': '导入时间轴需人工确认',
    'invalid-time-range': '时间越界或起止颠倒',
    'overlapping-time-range': '与相邻句时间重叠',
    'zero-duration-token': '部分字词时长为零',
    'long-token-gap': '句内字词之间停顿过长',
    'missing-time': '缺少时间，请手动校准',
    'vocal-location-uncertain': '定位依据不足或时间冲突，保留原时间，请试听',
    'vocal-gap-review': '本句之前的空档疑似有人声，请复听',
    'vocal-pickup-review': '已跨片段找回句首和长音，请试听',
    'vocal-location-review': '全曲定位已校准，请试听',
    'lrc-refinement-unreliable': '音频校准依据不足，沿用 LRC 时间，请试听前后句',
    'short-line-review': '演唱时间过短',
    'token-out-of-range': '字词时间超出本句',
    'outside-coarse-window': '与听写定位偏差较大',
    'possible-version-mismatch': '歌词版本可能不一致',
    'unmatched-lyric': '听写中未找到本句',
    'low-confidence': '定位可信度较低',
    'possible-non-vocal-text': '疑似非演唱片段',
    'low-model-logprob': '听写可信度较低',
    'high-compression-ratio': '听写可能重复',
    'ambiguous-repeat': '重复段落位置不确定',
    'shared-window': '多句共用听写片段',
    'merged-asr': '合并多个听写片段',
    'long-line-review': '本句超过 20 秒',
  })[code] || code;
}
