import path from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {editReading,readingParts} from '../shared/reading-edits.mjs';

/** Independent local kana pass. Do not feed the reference text into the speech decoder. */
export async function checkAudioReadings({lines, directory, audio, originalAudio, model, signal, runPython, onProgress, includeConfirmed = false}) {
  const input = path.join(directory,'reading-input.json'), output = path.join(directory,'reading-check.json');
  // Manual listening may propose alternatives for a confirmed row. Keep individual span locks.
  const timed = lines.map(({id,surface,readings,confirmed,readingsConfirmed,startUs,endUs,timing,words}) =>
    ({id,surface,readings:readings||[],confirmed:includeConfirmed ? false : confirmed,
      readingsConfirmed:includeConfirmed ? false : readingsConfirmed,
      words:timing?.words??words,
      startUs:timing?.valid===false ? null : timing ? timing.startUs : startUs,
      endUs:timing?.valid===false ? null : timing ? timing.endUs : endUs}));
  await writeFile(input,JSON.stringify(timed),{flag:'wx',mode:0o600});
  const args = [input,output,'--check-audio',audio];
  if(originalAudio && originalAudio!==audio)args.push('--original-audio',originalAudio);
  await runPython('generate_readings.py',[...args,'--model',model],signal,{onProgress});
  signal.throwIfAborted();
  const report=JSON.parse(await readFile(output,'utf8'));
  const byId=new Map(timed.map(line=>[line.id,line]));
  if (!Array.isArray(report.checkedIds) || report.checkedIds.length!==report.checked ||
      report.checkedIds.some(id=>!byId.has(id)) || !Array.isArray(report.changes))
    throw new Error('无法读取注音核对结果');
  const checked=new Set(report.checkedIds);
  const seen=new Set();
  for (const change of report.changes) {
    const line=byId.get(change.id);
    const parts=readingParts(line?.readings??[],change);
    const samples=change.evidence;
    if (!Array.isArray(samples) || samples.some(e=>!['vocals','original'].includes(e.track) ||
        !['original','candidate','unclear'].includes(e.vote) || typeof e.model!=='string' ||
        ![e.margin,e.gain,e.candidateLogp].every(Number.isFinite)) ||
        (change.strong && (change.reason!=='supported' || change.retain ||
          new Set(samples.map(e=>e.model+':'+e.track)).size<2)))
      throw new Error('缺少有效的读音核对依据');
    if (!parts.length || parts.some(r=>seen.has(r)) || !checked.has(change.id) || line.surface!==change.surface || line.confirmed || line.readingsConfirmed ||
        !Number.isSafeInteger(line.startUs) || !(line.endUs>line.startUs) || typeof change.strong!=='boolean' ||
        parts.map(r=>r.reading).join('')!==change.before || !/^[ぁ-ゖー]{1,12}$/u.test(change.reading))
      throw new Error('注音候选与当前歌词不一致');
    parts.forEach(r=>seen.add(r));
    delete change.parts;
    if (parts.length>1) change.parts=parts.map(({start,end,reading})=>({start,end,reading}));
  }
  return report;
}

/** Only adjust new dictionary drafts. Saved review data is never passed to this function. */
export function correctDraft(lines, report) {
  return lines.map(line=>{
    const changes=report.changes.filter(c=>c.id===line.id);
    if (!changes.length || line.confirmed || line.readingsConfirmed) return line;
    const readings=changes.reduce((current,c)=>c.strong===true?editReading(current,c,false,true):current,line.readings);
    return {...line,readings,readingChanges:changes};
  });
}
