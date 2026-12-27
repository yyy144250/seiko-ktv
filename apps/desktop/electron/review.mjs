/**
 * 本文件负责校对稿的打开、校验、问题检测和导出前检查。
 *
 * 在应用中的位置：
 * - 生成完成后，用户进入校对页；main.mjs 的 review:* IPC 调用这里的函数；
 * - 校对数据存在当前项目的 project.json 里，不直接改 generation 目录中的候选时间。
 *
 * 给 Go/Node 读者的概念：
 * - 时间一律用微秒整数（startUs / endUs）。ASS 字幕只有厘秒精度，所以 reviewIssues
 *   会把微秒四舍五入到 10ms，再检查导出后是否仍重叠。
 * - revision 是乐观锁：UI 保存时必须带上打开时看到的版本号，防止两份校对互相覆盖。
 * - Intl.Segmenter 按日语字素（grapheme）切分，注音范围必须落在字素边界上，
 *   不能切在组合字符中间。
 */

import {validMora} from '../shared/karaoke-fill.mjs';
import { protectedLine, validateAnchors, recordSources } from '../shared/review-anchors.mjs';
import { editReading } from '../shared/reading-edits.mjs';
import {importedCuesFor} from './subtitle-import.mjs';
import { cleanText } from './domain.mjs';
import { sameGenerationInput, sameImportedTiming } from './generation.mjs';
import { DEFAULT_FILL_LEAD_MS, fillLeadMs, holdMs, leadInMs } from '../shared/timing.mjs';
import { normalizeStyle, styleMissing } from '../shared/style.mjs';

function copyWords(words) {
  if (!Array.isArray(words) || !words.length || words.length > 4000) return undefined;
  const copied = [];
  for (const word of words) {
    if (!word || typeof word.text !== 'string' || !Number.isSafeInteger(word.startUs) || !Number.isSafeInteger(word.endUs)) return undefined;
    copied.push({text: word.text.slice(0, 200), startUs: word.startUs, endUs: word.endUs});
  }
  return copied;
}

function optionalText(value, max) {
  if (value == null || value === '') return undefined;
  const text = cleanText(String(value), max).trim();
  return text || undefined;
}

/**
 * 确认指定 generation 仍是当前可校对的结果。
 *
 * 输入：state 为当前工作区；id 为 UI 声称要校对的 generationId。
 * 输出：通过检查的 generation 对象。
 *
 * 为什么这些检查存在：
 * - 没有结果、id 对不上、仍在 running、或没有歌词行，都不能进校对。
 * - sameGenerationInput 比较 videoId 和歌词摘要：用户改了歌词或换了视频后，旧时间轴过期。
 */
export function requireCurrentGeneration(state, id) {
  const generation = state.generation;
  if (!generation || generation.id !== id || generation.status === 'running' || !generation.lines.length)
    throw new Error('请等待生成完成后再进入校对');
  if (!sameGenerationInput(generation, state.video, state.text)) throw new Error('歌词或视频已改变，这份结果已过期，请重新生成');
  if (!sameImportedTiming(generation,importedCuesFor(state))) throw new Error('导入时间轴已改变，请重新生成');
  return generation;
}

/**
 * 打开（或恢复）某一 generation 的校对稿。
 *
 * 输入：state、generationId。
 * 输出：review 对象。若已有当前稿或 reviewHistory 里的旧稿，则做字段迁移后返回；
 * 否则从 generation.lines 生成一份未确认的新稿。
 *
 * 为什么迁移时可能 revision+1：旧项目可能缺少 leadInMs / layout / countdown / karaoke。
 * 补上默认值后版本加一，避免 UI 拿着旧 revision 把缺字段的稿再存回去。
 * 默认音轨：若这次生成产出了 instrumental.wav 则用伴奏，否则用原声。
 */
export function openReview(state, id) {
  const generation = requireCurrentGeneration(state, id);
  const existing = state.review?.generationId === id ? state.review : state.reviewHistory?.[id];
  if (existing) {
    const layout = existing.layout === 'single' || existing.layout === 'pair' ? existing.layout : 'pair';
    const countdown = typeof existing.countdown === 'boolean' ? existing.countdown : true;
    const karaoke = typeof existing.karaoke === 'boolean' ? existing.karaoke : true;
    const style = normalizeStyle(existing.style);
    const showRomaji = existing.showRomaji === true, showTranslation = existing.showTranslation === true, showChorus = existing.showChorus === true;
    const migrated = existing.fillLeadMs === undefined || existing.leadInMs === undefined || existing.holdMs === undefined || existing.layout !== layout || existing.countdown !== countdown || existing.karaoke !== karaoke
      || styleMissing(existing) || existing.showRomaji === undefined || existing.showTranslation === undefined || existing.showChorus === undefined
      || existing.style?.frame === undefined || existing.style?.frameWidth === undefined || existing.style?.frameHeight === undefined;
    return {...existing, moraMode:existing.moraMode??'guarded', fillLeadMs:fillLeadMs(existing.fillLeadMs), moraEnabled:existing.moraEnabled!==false, leadInMs:leadInMs(existing.leadInMs), holdMs:holdMs(existing.holdMs), layout, countdown, karaoke, style, showRomaji, showTranslation, showChorus,
      revision:existing.revision+(migrated?1:0)};
  }
  return {generationId:id, revision:0, moraMode:generation.options?.moraMode??'guarded', fillLeadMs:DEFAULT_FILL_LEAD_MS, moraEnabled:true, mode:'ruby', layout:'pair', countdown:true, karaoke:true, leadInMs:leadInMs(),holdMs:holdMs(),
    style:normalizeStyle(), showRomaji:false, showTranslation:false, showChorus:false,
    audio:generation.artifacts.some(a=>a.name==='instrumental.wav') ? 'instrumental' : 'original',
    lines:generation.lines.map((l,i)=>({id:l.id, surface:l.surface, paragraphBreakBefore:!!l.paragraphBreakBefore, pairWithNext:i<generation.lines.length-1,
      ...(l.translation ? {translation:l.translation} : {}),
      readings:(l.readings || []).map(r=>({start:r.start, end:r.end, reading:r.reading})),
      startUs:Number.isSafeInteger(l.timing?.startUs) ? l.timing.startUs : null,
      endUs:Number.isSafeInteger(l.timing?.endUs) ? l.timing.endUs : null, confirmed:false,
      ...(l.mora ? {mora:l.mora} : {}),
      ...(copyWords(l.timing?.words) ? {words: copyWords(l.timing.words)} : {})})),
  };
}

/**
 * 校验 UI 提交的整份校对稿，通过后 revision+1。
 *
 * 输入：state 与 input（含 generationId、revision、样式、音轨、lines）。
 * 输出：可写入 state.review 的规范化对象。
 *
 * 为什么这些检查存在：
 * - revision 必须等于当前稿，否则说明页面过期（乐观锁）。
 * - 行 id 只能是短 ASCII，且不可重复；sourceIds 必须指向本次 generation 的原始行，
 *   允许用户拆行/并行，但不能凭空引用别的任务的句子。
 * - 每行正文不能空、不能含换行；时间要么为 null，要么是安全整数且绝对值不超过一天。
 * - 注音必须是平假名，范围落在字素边界，且从左到右不重叠。
 * - 选伴奏时必须真的生成过 instrumental.wav。
 */
export function validateReview(state, input, source='manual') {
  const generation = requireCurrentGeneration(state, input?.generationId);
  if (!state.review || input.revision !== state.review.revision) throw new Error('校对版本已更新，请重新打开校对页');
  if (!['ruby','parentheses'].includes(input.mode) || !['original','instrumental'].includes(input.audio)) throw new Error('请选择有效的注音样式和音轨');
  if (input.layout !== undefined && !['single','pair'].includes(input.layout)) throw new Error('请选择单句居中或左右双句');
  if (input.countdown !== undefined && typeof input.countdown !== 'boolean') throw new Error('倒计时设置无效');
  if (input.moraMode!==undefined && !['guarded','direct'].includes(input.moraMode)) throw new Error('音拍模式无效');
  if (input.moraEnabled !== undefined && typeof input.moraEnabled !== 'boolean') throw new Error('精细音拍设置无效');
  const layout = input.layout === 'single' ? 'single' : 'pair';
  const countdown = input.countdown !== false;
  const lead = leadInMs(input.leadInMs);
  const style = normalizeStyle(input.style);
  if (input.showRomaji !== undefined && typeof input.showRomaji !== 'boolean') throw new Error('罗马字显示设置无效');
  if (input.showTranslation !== undefined && typeof input.showTranslation !== 'boolean') throw new Error('译文显示设置无效');
  if (input.showChorus !== undefined && typeof input.showChorus !== 'boolean') throw new Error('合唱显示设置无效');
  if (input.audio==='instrumental' && !generation.artifacts.some(a=>a.name==='instrumental.wav')) throw new Error('这次任务尚未生成伴奏');
  if (!Array.isArray(input.lines) || input.lines.length > 2000) throw new Error('校对最多支持 2000 行');
  validateAnchors(input.lines, state.video.metadata.durationUs, state.review.lines);
  const previousById=new Map(state.review.lines.map(l=>[l.id,l]));
  const ids=new Set(), originalIds=new Set(generation.lines.map(l=>l.id));
  const lines = input.lines.map((line,i)=>{
    if (typeof line.id!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(line.id) || ids.has(line.id)) throw new Error('校对行 ID 无效或重复');
    ids.add(line.id);
    const sourceIds=line.sourceIds || [line.id];
    if (!Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length>2000 || new Set(sourceIds).size!==sourceIds.length || sourceIds.some(id=>!originalIds.has(id))) throw new Error('校对行来源无效');
    const surface = cleanText(line.surface, 2000);
    if (!surface.trim() || /[\r\n]/.test(surface)) throw new Error(`第 ${i+1} 行歌词不能为空或换行`);
    for (const time of [line.startUs,line.endUs]) if (time !== null && (!Number.isSafeInteger(time) || Math.abs(time)>86_400_000_000)) throw new Error(`第 ${i+1} 行时间格式不正确`);
    if (!Array.isArray(line.readings) || line.readings.length>2000) throw new Error('读音格式不正确');
    // 收集每个字素结束位置，注音的 start/end 必须落在这些边界上。
    const boundaries = new Set([0]);
    let points=0;
    for (const {segment} of new Intl.Segmenter('ja',{granularity:'grapheme'}).segment(surface)) { points+=Array.from(segment).length;boundaries.add(points); }
    let last=0;
    const readings=line.readings.map(r=>{
      if (!Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || !boundaries.has(r.start) || !boundaries.has(r.end)
        || r.start<last || r.start>=r.end) throw new Error(`第 ${i+1} 行注音范围重叠或超出正文`);
      last=r.end;
      const reading=cleanText(r.reading,200).trim();
      if (!/^[\p{Script=Hiragana}\u3099\u309Aー ・]+$/u.test(reading)) throw new Error(`第 ${i+1} 行读音请填写平假名`);
      return {start:r.start,end:r.end,reading};
    });
    const original = generation.lines.find(item => item.id === (line.sourceIds?.[0] || line.id));
    const originalTimes = line.startUs === original?.timing?.startUs && line.endUs === original?.timing?.endUs;
    const words = copyWords(line.words ?? (originalTimes && surface === original?.surface ? original?.timing?.words : undefined));
    const translation = optionalText(line.translation, 2000);
    const chorus = optionalText(line.chorus, 2000);
    const romaji = optionalText(line.romaji, 2000);
    const value={id:line.id,...(line.sourceIds?{sourceIds}:{}),surface,paragraphBreakBefore:!!line.paragraphBreakBefore,pairWithNext:i<input.lines.length-1&&line.pairWithNext!==false,readings,startUs:line.startUs,endUs:line.endUs,confirmed:line.confirmed===true,
      ...(words?{words}:{}),...(translation?{translation}:{}),...(chorus?{chorus}:{}),...(romaji?{romaji}:{})};
    if (line.mora && validMora(value,line.mora)) value.mora=line.mora;
    for (const key of ['startLocked','endLocked','textConfirmed','readingsConfirmed','timingConfirmed']) {
      if (line[key] !== undefined) value[key] = line[key];
    }
    // A changed row cannot carry an old confirmation unless the caller explicitly
    // confirms the new values in the same save (the UI clears it on every edit).
    // confirmed 只认本次提交的 true；UI 在编辑时会清掉确认，避免「改了词还显示已确认」。
    return recordSources(value,previousById.get(line.id),source);
  });
  if (lines.reduce((total,line)=>total+line.surface.length,0)>100000) throw new Error('歌词正文过长');
  return {generationId:generation.id,revision:input.revision+1,mode:input.mode,moraMode:input.moraMode??'guarded',moraEnabled:input.moraEnabled!==false,karaoke:input.karaoke!==false,layout,countdown,audio:input.audio,leadInMs:lead,holdMs:holdMs(input.holdMs),
    fillLeadMs:fillLeadMs(input.fillLeadMs===undefined?state.review.fillLeadMs:input.fillLeadMs),
    style, showRomaji:input.showRomaji===true, showTranslation:input.showTranslation===true, showChorus:input.showChorus===true, lines};
}

/**
 * 检查校对时间轴是否可导出。
 *
 * 输入：review 与视频 durationUs。
 * 输出：每行 {id, messages}。messages 为空表示该行目前没有时间问题。
 *
 * 为什么同时查微秒重叠和 ASS 厘秒重叠：
 * - 微秒上 start < previousEnd 是真正的时间重叠；
 * - 导出 ASS 时会把时间收到 10ms（代码里 +5000 再除 10000 即四舍五入到厘秒）。
 *   两句在微秒上刚好首尾相接，四舍五入后仍可能在字幕文件里重叠，所以要按 ASS 精度再查一次。
 */
export function reviewIssues(review,durationUs) {
  let previousEnd=0, previousAssEnd=0;
  return review.lines.map(line=>{
    const messages=[];
    const {startUs:start,endUs:end}=line;
    if (!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=end||end>durationUs) messages.push('缺少时间或时间超出范围');
    else {
      const a=Math.floor((start+5000)/10000),b=Math.max(a+1,Math.floor((end+5000)/10000));
      if(start<previousEnd || a<previousAssEnd) messages.push('与前一句时间重叠');
      previousEnd=Math.max(previousEnd,end);previousAssEnd=Math.max(previousAssEnd,b);
    }
    return {id:line.id,messages};
  });
}

/**
 * 导出前的最终闸门。
 *
 * 输入：state 与 input（generationId、revision，以及可选的 allowUnreviewed）。
 * 输出：当前已保存的 review 对象。
 *
 * 为什么这些检查存在：
 * - generation 必须仍对应当前素材和歌词。
 * - revision 必须一致，防止导出一份 UI 尚未保存的旧稿。
 * - 时间问题必须全部清掉。
 * - 默认要求每句 confirmed；只有用户明确传 allowUnreviewed===true 才允许带未确认句导出。
 */
export function requireExportable(state,input) {
  requireCurrentGeneration(state,input?.generationId);
  const review=state.review;
  if (!review || input.revision!==review.revision) throw new Error('请先保存当前校对内容');
  if (!review.lines.length) throw new Error('没有可导出的歌词，请先撤销删句或重新打开原始候选');
  leadInMs(review.leadInMs);
  const invalid=reviewIssues(review,state.video.metadata.durationUs).find(x=>x.messages.length);
  if(invalid) throw new Error('仍有缺失、越界或重叠的时间，请返回校对修正');
  if(review.lines.some(l=>!l.confirmed) && input.allowUnreviewed!==true) throw new Error('还有未确认的句子，请逐句确认或明确选择使用未校对候选');
  // CLI exports can freeze a legacy review before the editor opens it.
  return {...review,fillLeadMs:fillLeadMs(review.fillLeadMs),holdMs:holdMs(review.holdMs)};
}

// 重新生成相同输入时按原始出现次序映射来源，重复歌词不能按正文查找。
// 有人工确认、读音修改或锁定时保留校对稿，重新生成后仅同步未编辑行的可靠修正。
function changedReadings(row, original = []) {
  return original.length !== row.readings.length || original.some((span, index) =>
    ['start', 'end', 'reading'].some(key => span[key] !== row.readings[index][key]));
}

export function protectedReview(state, keepSaved=false) {
  const generation = state.generation;
  if (!generation) return null;
  const review = state.review?.generationId === generation.id ? state.review : state.reviewHistory?.[generation.id];
  if (!review) return null;
  const byId = new Map(generation.lines.map(row => [row.id, row.readings || []]));
  if (!(keepSaved && review.revision>0) && !review.lines.some(row => protectedLine(row) || changedReadings(row,byId.get(row.id)))) return null;
  if (!sameGenerationInput(generation, state.video, state.text)
      || !sameImportedTiming(generation,importedCuesFor(state))
      || (generation.videoSha256 && generation.videoSha256 !== state.video.metadata.sha256))
    throw Object.assign(new Error('输入已改变，无法安全沿用已修改读音、确认或锁定的校对稿。请在桌面端核对后重新生成。'),
      {code:'PROTECTED_INPUT_CHANGED'});
  return {review:structuredClone(review), lines:generation.lines};
}

function refreshUntouched(review, previous, generation) {
  if (generation.status!=='needs-review' || review.lines.length!==previous.length ||
      review.lines.some((row,i)=>row.id!==previous[i].id || row.surface!==previous[i].surface)) return review.lines;
  const updated=review.lines.map((row,i)=>{
    const old=previous[i], next=generation.lines[i], timing=next.timing;
    if (protectedLine(row) || !timing?.valid || row.startUs!==old.timing?.startUs ||
        row.endUs!==old.timing?.endUs || changedReadings(row,old.readings)) return row;
    // Switching alignment modes can fix the end of a drifted block on the
    // first pass, while the preceding shared window still needs a retry.
    const recovered=timing.recovered || (old.timing?.issues?.includes('outside-coarse-window') &&
      generation.alignmentReport?.mode==='global-repaired' &&
      !timing.issues.some(issue=>['outside-coarse-window','low-confidence','unmatched-lyric','long-token-gap','zero-duration-token'].includes(issue)));
    if (!recovered && (row.startUs!==timing.startUs || row.endUs!==timing.endUs)) return row;
    const readings=(next.readingChanges??[]).reduce((current,c)=>
      c.strong && c.reason==='supported' ? editReading(current,c) : current,row.readings);
    return {...row,readings,...(recovered ?
      {startUs:timing.startUs,endUs:timing.endUs,words:copyWords(timing.words)} : {})};
  });
  // Never move a repaired phrase across a neighbouring manual edit.
  let end=0;
  for (const row of updated) {
    if (row.startUs!=null && row.startUs<end) return review.lines;
    if (row.endUs!=null) end=row.endUs;
  }
  return updated;
}

export function rebaseReview(snapshot, generation) {
  if (!snapshot) return null;
  const {review, lines} = snapshot;
  if (lines.length !== generation.lines.length || lines.some((line, i) => line.surface !== generation.lines[i].surface))
    throw new Error('歌词顺序发生变化，无法沿用已锁定的校对稿');
  const mapping = new Map(lines.map((line,i) => [line.id, generation.lines[i].id]));
  const audio = generation.artifacts.some(a => a.name === 'instrumental.wav') ? review.audio : 'original';
  return {...review, generationId:generation.id, revision:review.revision+1, audio,
    lines:refreshUntouched(review,lines,generation).map(line => {
      const sourceIds = (line.sourceIds || [line.id]).map(id => mapping.get(id));
      if (sourceIds.some(id => !id)) throw new Error('无法追溯校对行来源');
      const id=mapping.get(line.id) || line.id;
      const candidate=generation.lines.find(item=>item.id===id)?.mora;
      const mora=candidate && validMora(line,candidate) ? candidate :
        line.mora && validMora(line) ? line.mora : undefined;
      return {...line,id,sourceIds,mora};
    })};
}

// 首次写入 running 时同步留存映射后的校对稿，进程中断后批处理仍能识别保护标记。
export function publishReview(state, snapshot, generation) {
  if (state.review) state.reviewHistory = {...state.reviewHistory, [state.review.generationId]:state.review};
  const first = state.generation?.id !== generation.id;
  if (generation.status === 'running') {
    if (snapshot && first) state.reviewHistory = {...state.reviewHistory, [generation.id]:rebaseReview(snapshot, generation)};
    state.review = null;
  } else {
    state.review = rebaseReview(snapshot, generation);
    if (state.review) state.reviewHistory = {...state.reviewHistory, [generation.id]:state.review};
  }
  state.generation = generation;
}
