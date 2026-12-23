/**
 * 从校对稿生成 SRT 文本。时间用演唱起止，不应用 lead-in。
 * 可选附带罗马字、译文、合唱行。不调用 window.kana。
 */

import {lineRomaji} from './romaji.mjs';

function stamp(us) {
  const ms = Math.max(0, Math.round(us / 1000));
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

function cueText(line, review) {
  const rows = [line.surface];
  if (review?.showRomaji) {
    const roma = lineRomaji(line);
    if (roma) rows.push(roma);
  }
  if (review?.showTranslation && line.translation?.trim()) rows.push(line.translation.trim());
  if (review?.showChorus && line.chorus?.trim()) rows.push(line.chorus.trim());
  return rows.join('\n');
}

/** 生成完整 SRT。缺时间的行跳过。 */
export function reviewToSrt(review) {
  const blocks = [];
  let index = 1;
  for (const line of review?.lines || []) {
    if (!Number.isSafeInteger(line.startUs) || !Number.isSafeInteger(line.endUs) || line.startUs >= line.endUs) continue;
    blocks.push(`${index}\n${stamp(line.startUs)} --> ${stamp(line.endUs)}\n${cueText(line, review)}\n`);
    index += 1;
  }
  return blocks.join('\n');
}
