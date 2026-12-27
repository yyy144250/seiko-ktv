import path from 'node:path';
import {readFile,writeFile} from 'node:fs/promises';

const compact=text=>text.replace(/\s/g,'');

// A forced alignment can stretch a single token over an instrumental break.
// Reject suspect rows independently. Never move across an imported boundary.
function reliable(candidate,window,maxTrimUs=1_000_000) {
  if(!candidate || candidate.id!==window.id || candidate.surface!==window.surface) return false;
  const {startUs,endUs,words,issues=[]}=candidate;
  if(!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) ||
     startUs<window.startUs || startUs-window.startUs>maxTrimUs || endUs>window.endUs ||
     endUs-startUs<Math.max(150_000,Array.from(compact(window.surface)).length*60_000) ||
     !Array.isArray(words) || !words.length || words.length>4000 ||
     !Array.isArray(issues) || issues.some(issue=>!['alignment-needs-review','imported-timing-needs-review'].includes(issue))) return false;
  let previous=startUs;
  for(const w of words) {
    if(typeof w?.text!=='string' || !Number.isSafeInteger(w.startUs) || !Number.isSafeInteger(w.endUs) ||
       w.startUs<previous || w.startUs-previous>4_000_000 || w.startUs>=w.endUs || w.endUs>endUs || w.endUs-w.startUs>(candidate.pickup && w===words.at(-1)?12_000_000:5_000_000)) return false;
    previous=w.endUs;
  }
  return words[0].startUs===startUs && previous===endUs && compact(words.map(w=>w.text).join(''))===compact(window.surface);
}

export async function refineLrc({lines,cues,audio,directory,model,runPython,signal}) {
  const windows=[];
  for(const [i,cue] of cues.entries()) {
    if(!cue.lrc || cue.words || cue.endUs-cue.startUs<150_000) continue;
    // A final line can include the entire outro. Keep the local model within
    // one context window, but never interpret the cap itself as a lyric end.
    const endUs=Math.min(cue.endUs,cue.startUs+25_000_000);
    windows.push({id:lines[i].id,surface:cue.surface,startUs:cue.startUs,endUs});
  }
  if(!windows.length) return {lines,count:0};
  const input=path.join(directory,'lrc-windows.json'),output=path.join(directory,'lrc-alignment');
  await writeFile(input,JSON.stringify(windows),{flag:'wx',mode:0o600});
  await runPython('align_local.py',[audio,input,output,'--model',model,'--lrc-windows'],signal);
  signal.throwIfAborted();
  const candidates=JSON.parse(await readFile(path.join(output,'candidates.json'),'utf8'));
  if(!Array.isArray(candidates) || candidates.length!==windows.length) throw new Error('LRC 校准结果与歌词行数不一致');
  const accepted=new Map();
  for(const [i,c] of candidates.entries()) {
    if(reliable(c,windows[i])) accepted.set(c.id,{...c,windowEnd:windows[i].endUs});
  }
  let count=0;
  const updated=lines.map((line,i)=>{
    if(!cues[i].lrc || cues[i].words) return line;
    const c=accepted.get(line.id);
    if(!c || (c.endUs===c.windowEnd && c.endUs<line.timing.endUs))
      return {...line,timing:{...line.timing,issues:[...line.timing.issues,'lrc-refinement-unreliable']}};
    count++;
    return {...line,timing:{...line.timing,startUs:c.startUs,endUs:c.endUs,words:c.words}};
  });
  return {lines:updated,count};
}

// Keep a proposal only if it can coexist with every retained import. A rollback
// can invalidate its neighbour, so resolve conflicts until no more rows move.
export function applyVocalLocations(lines,cues,candidates,durationUs) {
  if(!Array.isArray(candidates) || candidates.length!==lines.length || cues.length!==lines.length)
    throw new Error('全曲定位结果与歌词行数不一致');
  const accepted=candidates.map((c,i)=>{
    const search=c?.search;
    if(cues[i].words || !Number.isSafeInteger(search?.startUs) || !Number.isSafeInteger(search?.endUs) ||
       search.startUs<0 || search.endUs>durationUs || search.endUs-search.startUs>25_000_000 ||
       !Number.isFinite(c.score) || c.score<.72 || c.score>1 ||
       (cues[i].endMarker && c.endUs>cues[i].endUs) ||
       (cues[i-1]?.endMarker && c.startUs<cues[i-1].endUs)) return false;
    return reliable(c,{...search,id:lines[i].id,surface:lines[i].surface},1_250_000);
  });
  // Small differences between ASR and imported word edges can be rounded
  // back to an unchanged neighbour without dropping a syllable.
  const proposals=candidates.slice();
  function trim(i,edge,value) {
    const cue=proposals[i], words=cue.words.slice();
    if(Math.abs(cue[edge]-value)>200_000) return false;
    const k=edge==='startUs'?0:words.length-1;
    words[k]={...words[k],[edge]:value};
    if(words[k].endUs-words[k].startUs<50_000 || Math.abs(value-cue[edge==='startUs'?'endUs':'startUs'])<150_000) return false;
    proposals[i]={...cue,[edge]:value,words};
    return true;
  }
  let changed;
  do {
    changed=false;
    for(let i=1;i<lines.length;i++){
      const left=accepted[i-1]?proposals[i-1]:cues[i-1],right=accepted[i]?proposals[i]:cues[i];
      if(left.endUs<=right.startUs) continue;
      // A recovered pickup still has the imported end. Prefer the next
      // measured onset if it only clips that edge by a few frames.
      if(accepted[i-1] && accepted[i] && left.pickup && trim(i-1,'endUs',right.startUs)) continue;
      if(!accepted[i-1] && accepted[i] && trim(i,'startUs',left.endUs)) continue;
      if(accepted[i-1] && !accepted[i] && trim(i-1,'endUs',right.startUs)) continue;
      if(!accepted[i-1] && !accepted[i]) throw new Error('导入时间轴重叠');
      accepted[i-1]=accepted[i]=false;
      changed=true;
    }
  } while(changed);
  let count=0, moved=0, retained=0, gaps=0, pickups=0;
  const updated=lines.map((line,i)=>{
    if(cues[i].words) return line;
    const gap=Number.isSafeInteger(candidates[i]?.gapUs) && candidates[i].gapUs>=3_000_000;
    const gapIssues=gap&&(!accepted[i]||!proposals[i].pickup)?['vocal-gap-review']:[];
    gaps+=gapIssues.length;
    if(!accepted[i]){
      retained++;
      return {...line,timing:{...line.timing,issues:[...line.timing.issues,'vocal-location-uncertain',...gapIssues]}};
    }
    if(proposals[i].pickup)pickups++;
    const {startUs,endUs,words,score}=proposals[i];
    const original={startUs:cues[i].startUs,endUs:cues[i].endUs};
    count++;
    if(Math.abs(startUs-original.startUs)>=2_000_000 || Math.abs(endUs-original.endUs)>=2_000_000) moved++;
    return {...line,timing:{...line.timing,startUs,endUs,words,recovered:true,
      location:{original,score},issues:['vocal-location-review',...gapIssues,...(proposals[i].pickup?['vocal-pickup-review']:[])]}};
  });
  return {lines:updated,count,moved,retained,...(gaps?{gaps}:{}),...(pickups?{pickups}:{})};
}

export async function locateImported({lines,cues,audio,separated=false,directory,model,durationUs,signal,runPython}) {
  const input=path.join(directory,'imported-lines.json'),output=path.join(directory,'vocal-location');
  const rows=lines.map(({id,surface,paragraphBreakBefore,readings},i)=>({
    id,surface,paragraphBreakBefore,readings,startUs:cues[i].startUs,endUs:cues[i].endUs,
    words:cues[i].words,endMarker:cues[i].endMarker
  }));
  await writeFile(input,JSON.stringify(rows),{flag:'wx',mode:0o600});
  await runPython('align_local.py',[audio,input,output,'--model',model,'--locate-imported',
    path.join(directory,'coarse','candidates.json'),...(separated?['--separated-vocals']:[])],signal);
  signal.throwIfAborted();
  const candidates=JSON.parse(await readFile(path.join(output,'candidates.json'),'utf8'));
  return applyVocalLocations(lines,cues,candidates,durationUs);
}
