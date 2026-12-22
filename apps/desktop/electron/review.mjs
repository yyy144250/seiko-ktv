import { cleanText } from './domain.mjs';
import { sameGenerationInput } from './generation.mjs';
import { leadInMs } from '../shared/timing.mjs';

export function requireCurrentGeneration(state, id) {
  const generation = state.generation;
  if (!generation || generation.id !== id || generation.status === 'running' || !generation.lines.length)
    throw new Error('请等待生成完成后再进入校对');
  if (!sameGenerationInput(generation, state.video, state.text)) throw new Error('歌词或视频已改变，这份结果已过期，请重新生成');
  return generation;
}
export function openReview(state, id) {
  const generation = requireCurrentGeneration(state, id);
  const existing = state.review?.generationId === id ? state.review : state.reviewHistory?.[id];
  if (existing) {
    const layout = existing.layout === 'single' || existing.layout === 'pair' ? existing.layout : 'pair';
    const countdown = typeof existing.countdown === 'boolean' ? existing.countdown : true;
    const karaoke = typeof existing.karaoke === 'boolean' ? existing.karaoke : true;
    const migrated = existing.leadInMs === undefined || existing.layout !== layout || existing.countdown !== countdown || existing.karaoke !== karaoke;
    return {...existing, leadInMs:leadInMs(existing.leadInMs), layout, countdown, karaoke, revision:existing.revision+(migrated?1:0)};
  }
  return {generationId:id, revision:0, mode:'ruby', layout:'pair', countdown:true, karaoke:true, leadInMs:leadInMs(), audio:generation.artifacts.some(a=>a.name==='instrumental.wav') ? 'instrumental' : 'original',
    lines:generation.lines.map((l,i)=>({id:l.id, surface:l.surface, paragraphBreakBefore:!!l.paragraphBreakBefore, pairWithNext:i<generation.lines.length-1,
      readings:(l.readings || []).map(r=>({start:r.start, end:r.end, reading:r.reading})),
      startUs:Number.isSafeInteger(l.timing?.startUs) ? l.timing.startUs : null,
      endUs:Number.isSafeInteger(l.timing?.endUs) ? l.timing.endUs : null, confirmed:false})),
  };
}
export function validateReview(state, input) {
  const generation = requireCurrentGeneration(state, input?.generationId);
  if (!state.review || input.revision !== state.review.revision) throw new Error('校对版本已更新，请重新打开校对页');
  if (!['ruby','parentheses'].includes(input.mode) || !['original','instrumental'].includes(input.audio)) throw new Error('请选择有效的注音样式和音轨');
  if (input.layout !== undefined && !['single','pair'].includes(input.layout)) throw new Error('请选择单句居中或左右双句');
  if (input.countdown !== undefined && typeof input.countdown !== 'boolean') throw new Error('倒计时设置无效');
  const layout = input.layout === 'single' ? 'single' : 'pair';
  const countdown = input.countdown !== false;
  const lead = leadInMs(input.leadInMs);
  if (input.audio==='instrumental' && !generation.artifacts.some(a=>a.name==='instrumental.wav')) throw new Error('这次任务尚未生成伴奏');
  if (!Array.isArray(input.lines) || input.lines.length > 2000) throw new Error('校对最多支持 2000 行');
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
    const value={id:line.id,...(line.sourceIds?{sourceIds}:{}),surface,paragraphBreakBefore:!!line.paragraphBreakBefore,pairWithNext:i<input.lines.length-1&&line.pairWithNext!==false,readings,startUs:line.startUs,endUs:line.endUs,confirmed:line.confirmed===true};
    // A changed row cannot carry an old confirmation unless the caller explicitly
    // confirms the new values in the same save (the UI clears it on every edit).
    return value;
  });
  if (lines.reduce((total,line)=>total+line.surface.length,0)>100000) throw new Error('歌词正文过长');
  return {generationId:generation.id,revision:input.revision+1,mode:input.mode,karaoke:input.karaoke!==false,layout,countdown,audio:input.audio,leadInMs:lead,lines};
}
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
export function requireExportable(state,input) {
  requireCurrentGeneration(state,input?.generationId);
  const review=state.review;
  if (!review || input.revision!==review.revision) throw new Error('请先保存当前校对内容');
  if (!review.lines.length) throw new Error('没有可导出的歌词，请先撤销删句或重新打开原始候选');
  leadInMs(review.leadInMs);
  const invalid=reviewIssues(review,state.video.metadata.durationUs).find(x=>x.messages.length);
  if(invalid) throw new Error('仍有缺失、越界或重叠的时间，请返回校对修正');
  if(review.lines.some(l=>!l.confirmed) && input.allowUnreviewed!==true) throw new Error('还有未确认的句子，请逐句确认或明确选择使用未校对候选');
  return review;
}
