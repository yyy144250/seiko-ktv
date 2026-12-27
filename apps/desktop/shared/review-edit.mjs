/**
 * 校对草稿的结构编辑：拆句、合并、删除。返回新的 `Review` 对象，不改原对象。
 * 由 `ReviewStep` 在用户操作时调用；本模块不访问 `window.kana`，不含 React。
 */

function ensureEditable(line) {
  if (line.startLocked || line.endLocked) throw new Error('请先解锁并保存时间，再拆分、合并或删除本句');
}

const resetChecks = {confirmationSources:undefined,confirmed:false,textConfirmed:false,readingsConfirmed:false,timingConfirmed:false};

// All offsets are Unicode code points; a split may not bisect a grapheme or ruby.
/**
 * 在码点偏移 `offset` 处拆句。拆分时间 `splitUs` 必须落在本句起止之间。
 * 不能切断 grapheme 或一组注音；拆出的两句都会取消 confirmed。
 */
export function splitLine(review, index, offset, splitUs, newId) {
  const line = review.lines[index];
  if (!line) throw new Error('请选择要拆分的句子');
  ensureEditable(line);
  const points = Array.from(line.surface), boundaries = new Set([0]);
  let count = 0;
  for (const {segment} of new Intl.Segmenter('ja', {granularity:'grapheme'}).segment(line.surface)) {
    count += Array.from(segment).length; boundaries.add(count);
  }
  if (!boundaries.has(offset) || offset <= 0 || offset >= points.length) throw new Error('请把光标放在句子中间的拆分位置');
  if (line.readings.some(r => r.start < offset && r.end > offset)) throw new Error('拆分位置在一组注音内，请先移除或调整这组注音');
  if (!Number.isSafeInteger(splitUs) || line.startUs === null || line.endUs === null || splitUs <= line.startUs || splitUs >= line.endUs)
    throw new Error('请先将视频定位到本句起止时间之间，作为拆分时间');
  if (!points.slice(0,offset).join('').trim() || !points.slice(offset).join('').trim()) throw new Error('拆分后两句都必须有正文');
  const sourceIds = line.sourceIds || [line.id];
  const left = {...line, sourceIds, surface:points.slice(0,offset).join(''), endUs:splitUs, ...resetChecks, words:undefined,mora:undefined,
    readings:line.readings.filter(r => r.end <= offset)};
  const right = {...line, id:newId, sourceIds, surface:points.slice(offset).join(''), startUs:splitUs, ...resetChecks, paragraphBreakBefore:false, words:undefined,mora:undefined,
    readings:line.readings.filter(r => r.start >= offset).map(r => ({...r,start:r.start-offset,end:r.end-offset}))};
  return {...review,lines:[...review.lines.slice(0,index),left,right,...review.lines.slice(index+1)]};
}

/**
 * 把当前句与下一句合并。中间插入一个空格；右侧注音下标整体平移。
 * `sourceIds` 去重合并，便于追溯生成结果。
 */
export function mergeLine(review, index) {
  const left=review.lines[index], right=review.lines[index+1];
  if (!left || !right) throw new Error('没有可以合并的下一句');
  ensureEditable(left); ensureEditable(right);
  const offset=Array.from(left.surface).length+1;
  const merged={...left,surface:left.surface+' '+right.surface,endUs:right.endUs,...resetChecks,pairWithNext:right.pairWithNext,words:undefined,mora:undefined,
    translation:[left.translation,right.translation].filter(Boolean).join(' ')||undefined,
    chorus:[left.chorus,right.chorus].filter(Boolean).join(' ')||undefined,
    sourceIds:[...new Set([...(left.sourceIds||[left.id]),...(right.sourceIds||[right.id])])],
    readings:[...left.readings,...right.readings.map(r=>({...r,start:r.start+offset,end:r.end+offset}))]};
  return {...review,lines:[...review.lines.slice(0,index),merged,...review.lines.slice(index+2)]};
}

/**
 * 删除指定句。若被删句带段落标记，把标记传给原来的下一句，避免段落边界丢失。
 */
export function deleteLine(review,index) {
  if (!review.lines[index]) throw new Error('请选择要删除的句子');
  ensureEditable(review.lines[index]);
  const lines=review.lines.filter((_,i)=>i!==index);
  if(review.lines[index].paragraphBreakBefore && lines[index]) lines[index]={...lines[index],paragraphBreakBefore:true};
  return {...review,lines};
}
