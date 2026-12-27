import path from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {moraKey,validMora} from '../shared/karaoke-fill.mjs';

export async function alignMoras({lines,audio,directory,runPython,signal,onProgress,mode='guarded'}) {
  const timed=lines.map(line=>{
    const {startUs,endUs,words,valid}=line.timing??line;
    if (valid===false || !Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) || startUs<0 || endUs<=startUs) return null;
    return {id:line.id,surface:line.surface,readings:line.readings??[],startUs,endUs,words};
  }).filter(Boolean);
  if (!timed.length) throw new Error('请先校准并保存演唱起止时间');
  const request=path.join(directory,'mora-input.json'),result=path.join(directory,'mora-output.json');
  await writeFile(request,JSON.stringify({lines:timed,audio}),{mode:0o600,flag:'wx'});
  await runPython('align_mora.py',[request,result],signal,{onProgress});
  signal.throwIfAborted();
  const byId=new Map(timed.map(l=>[l.id,l]));
  const candidates=JSON.parse(await readFile(result,'utf8'));
  const updated=new Map();
  const original=new Map(lines.map(l=>[l.id,l.mora]));
  for(const {id,stable,count,curves,directCurves} of candidates){
    const line=byId.get(id);
    if (!line || updated.has(id)) throw new Error('音拍与原句不一致');
    const mora={key:moraKey(line),stable,count};
    if(curves!==undefined)mora.curves=curves;
    if(directCurves!==undefined)mora.directCurves=directCurves;
    if (!validMora(line,mora)) continue;
    // A manual recalculation should preserve a previously tuned alternative.
    const old=original.get(id);
    if (old?.key===mora.key && old.count===count && validMora(line,old)) {
      if(mode==='direct' && old.curves) {
        mora.curves=old.curves;
        mora.stable=old.stable;
      } else if(mode!=='direct' && old.directCurves) mora.directCurves=old.directCurves;
    }
    updated.set(id,mora);
  }
  const guardedCount=[...updated.values()].filter(m=>m.curves).length;
  const directCount=[...updated.values()].filter(m=>m.directCurves).length;
  const message='精细音拍 · 稳健 '+guardedCount+' 句，直接用 SOFA '+directCount+' 句，共 '+lines.length+' 句。';
  return {lines:lines.map(l=>updated.has(l.id)?{...l,mora:updated.get(l.id)}:l),
    count:updated.size,guardedCount,directCount,message};
}
