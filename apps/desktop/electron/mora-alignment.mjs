import path from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';
import {moraKey,validMora} from '../shared/karaoke-fill.mjs';

export async function alignMoras({lines,audio,directory,runPython,signal,onProgress}) {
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
  for(const {id,stable,count,curves} of candidates){
    const line=byId.get(id);
    if (!line || updated.has(id)) throw new Error('音拍与原句不一致');
    const mora={key:moraKey(line),stable,count,curves};
    if (!validMora(line,mora)) continue;
    updated.set(id,mora);
  }
  const message='精细音拍 '+updated.size+' / '+lines.length+' 句'+
    (updated.size<lines.length?'，其余保留原变色方式':'');
  return {lines:lines.map(l=>updated.has(l.id)?{...l,mora:updated.get(l.id)}:l),
    count:updated.size,message};
}
