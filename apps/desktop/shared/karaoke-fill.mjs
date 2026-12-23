/**
 * 把对齐器的逐词时间映射到注音/字素组，供预览 karaoke 填色。
 * 词文本对不上时返回 null，调用方退回整句均分。
 */

function canonical(text) {
  return Array.from(String(text || '').normalize('NFC')).filter(ch => !/\s/.test(ch)).join('');
}

/** 与 layout.groups 相同：有读音的区间一组，其余按 grapheme。 */
export function lyricGroups(line) {
  const chars = Array.from(line.surface || '');
  const groups = [];
  const segmenter = new Intl.Segmenter('ja', {granularity: 'grapheme'});
  function plain(text) {
    for (const {segment} of segmenter.segment(text)) groups.push(segment);
  }
  let cursor = 0;
  for (const reading of line.readings || []) {
    plain(chars.slice(cursor, reading.start).join(''));
    groups.push(chars.slice(reading.start, reading.end).join(''));
    cursor = reading.end;
  }
  plain(chars.slice(cursor).join(''));
  return groups;
}

/**
 * 输出每组 {startUs, endUs}。words 为空或对不上时返回 null。
 * 组时间会夹在本句 startUs/endUs 内。
 */
export function groupWindows(line) {
  const groups = lyricGroups(line);
  const words = Array.isArray(line.words) ? line.words : [];
  if (!groups.length || !words.length || line.startUs == null || line.endUs == null) return null;
  const windows = [];
  let wordIndex = 0, consumed = '';
  for (const group of groups) {
    const need = canonical(group);
    if (!need) { windows.push(null); continue; }
    let text = '', startUs = null, endUs = null;
    while (wordIndex < words.length && canonical(text).length < need.length) {
      const word = words[wordIndex++];
      if (!Number.isSafeInteger(word.startUs) || !Number.isSafeInteger(word.endUs)) return null;
      if (startUs == null) startUs = word.startUs;
      endUs = word.endUs;
      text += word.text || '';
    }
    consumed += canonical(text);
    if (canonical(text) !== need || startUs == null || endUs == null) return null;
    windows.push({
      startUs: Math.max(line.startUs, startUs),
      endUs: Math.min(line.endUs, Math.max(startUs + 1, endUs)),
    });
  }
  if (consumed !== canonical(line.surface) || wordIndex < words.length && canonical(words.slice(wordIndex).map(w => w.text).join(''))) return null;
  return windows;
}

/** 当前播放位置落在该组窗口内的进度 0–1。没有词时间时按组均分。 */
export function groupProgress(line, groupIndex, groupCount, positionUs) {
  const windows = groupWindows(line);
  if (windows?.[groupIndex]) {
    const {startUs, endUs} = windows[groupIndex];
    return Math.max(0, Math.min(1, (positionUs - startUs) / Math.max(1, endUs - startUs)));
  }
  const start = line.startUs ?? 0, duration = Math.max(1, (line.endUs ?? 0) - start);
  const progress = Math.max(0, Math.min(1, (positionUs - start) / duration));
  return Math.max(0, Math.min(1, progress * groupCount - groupIndex));
}
