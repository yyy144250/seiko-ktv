/** Keep the same centisecond boundaries as kana_engine.layout and ASS. */
const segmenter = new Intl.Segmenter('ja', {granularity: 'grapheme'});
const canonical = text => text.normalize('NFC').replace(/[\s\p{P}]/gu,'');
const cs = us => Math.floor((us + 5000) / 10000);

/** Group by the original lyric. Parenthesized readings never add sung text. */
export function singingGroups(line) {
  const chars = Array.from(line.surface);
  const groups = [];
  function plain(text) {
    for (const {segment} of segmenter.segment(text)) {
      if (segment !== '\n') groups.push({text:segment});
    }
  }
  let cursor = 0;
  for (const r of line.readings || []) {
    plain(chars.slice(cursor, r.start).join(''));
    groups.push({text:chars.slice(r.start,r.end).join(''), reading:r.reading});
    cursor = r.end;
  }
  plain(chars.slice(cursor).join(''));
  return groups;
}

export function lyricGroups(line) {
  return singingGroups(line).map(group=>group.text);
}

// An ASR word may cross several rendered units, or end inside a ruby span.
// Locate boundaries by Unicode code point, keeping gaps between words intact.
function fromWords(words, texts, start, end) {
  if (!Array.isArray(words) || !words.length) return null;
  const spans = [];
  let pending = '', previous = -1;
  for (const word of words) {
    if (typeof word?.text !== 'string') return null;
    const text = canonical(word.text);
    if (!text) continue;
    const {startUs, endUs} = word;
    if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) ||
        startUs < previous || endUs < startUs || startUs < 0) return null;
    if (pending && cs(previous) !== cs(startUs)) return null;
    previous = endUs;
    const a = cs(startUs), b = cs(endUs);
    if (a < start || b > end) return null;
    if (a === b) {
      // A collapsed token shares only a touching neighbour's interval.
      if (spans.at(-1)?.end === a && !pending) spans.at(-1).text += text;
      else pending += text;
      continue;
    }
    spans.push({text:pending+text,start:a,end:b});
    pending = '';
  }
  if (pending || !spans.length || spans.map(s=>s.text).join('') !== texts.join('')) return null;
  const offsets = [];
  for (const span of spans) {
    const n = Array.from(span.text).length;
    const boundary = i => span.start + Math.floor((span.end-span.start)*i/n);
    for (let i=0; i<n; i++) offsets.push([boundary(i),boundary(i+1)]);
  }
  let cursor = 0, last = start;
  return texts.map(text=>{
    if (!text) return [Math.min(last,end-1),last];
    const onset = offsets[cursor][0];
    cursor += Array.from(text).length;
    last = offsets[cursor-1][1];
    return [onset,last];
  });
}

/** With no reliable words, estimate by reading length. Spaces don't consume time. */
function estimate(groups, start, end) {
  const weights = groups.map(g=>Array.from(canonical(g.reading || g.text)
    .replace(/[ぁぃぅぇぉゃゅょゎァィゥェォャュョヮ]/gu,'')).length);
  const total = weights.reduce((a,b)=>a+b,0) || 1;
  let count = 0, last = start;
  return weights.map(weight=>{
    const onset = last;
    count += weight;
    last = start + Math.floor((end-start)*count/total);
    return [Math.min(onset,end-1),Math.max(start+1,last)];
  });
}

export function fillPlan(line, enabled=true, mode='guarded') {
  const groups = singingGroups(line);
  const start = cs(line.startUs ?? 0), end = Math.max(start+1,cs(line.endUs ?? 0));
  const mapped = line.startUs != null && line.endUs > line.startUs
    ? fromWords(line.words,groups.map(g=>canonical(g.text)),start,end) : null;
  const windows = (mapped || estimate(groups,start,end)).map(([a,b])=>({startUs:a*10000,endUs:b*10000}));
  const curves=enabled && moraCurves(line,mode,groups);
  if (curves) {
    curves.forEach((curve,i)=>{if(curve.length)windows[i].curve=curve;});
    return {groups,windows,source:mode==='direct'?'direct':'mora'};
  }
  return {groups,windows,source:mapped?'words':'estimated'};
}

export function groupWindows(line) {
  const plan = fillPlan(line,false);
  return plan.source === 'words' ? plan.windows : null;
}

export function fillProgress(window, positionUs) {
  if (window.curve) return curveProgress(window.curve,positionUs/10000);
  const {startUs,endUs} = window;
  return Math.max(0,Math.min(1,(positionUs-startUs)/Math.max(10000,endUs-startUs)));
}

// A saved proposal is valid only for the exact text, readings and acoustic times.
export function moraKey(line) {
  return JSON.stringify([line.surface,(line.readings||[]).map(r=>[r.start,r.end,r.reading]),line.startUs,line.endUs]);
}

// A direct take may be usable even when none of the guarded anchors survived.
function validCurves(line, mora, groups, direct) {
  const curves=direct?mora?.directCurves:mora?.curves;
  if (!Array.isArray(curves) || mora.key!==moraKey(line) ||
      curves.length!==groups.length || !Number.isInteger(mora.count) || mora.count<1 || mora.count>256 ||
      !Number.isInteger(mora.stable) || mora.stable<(direct?0:1) || mora.stable>mora.count) return false;
  let previous=cs(line.startUs), count=0;
  for (const [index,curve] of curves.entries()) {
    if (!Array.isArray(curve) || !curve.length && canonical(groups[index].text)) return false;
    for (const step of curve) {
      if (!Array.isArray(step) || step.length!==3 || !step.every(Number.isSafeInteger)) return false;
      const [a,b,w]=step;
      if (a<previous || b<=a || b>cs(line.endUs) || w<1 || w>2) return false;
      previous=b;
      count++;
    }
  }
  return count>=mora.count && count<=mora.count*2;
}

export function curveProgress(curve, nowCs) {
  let done=0, total=0;
  for (const [a,b,w] of curve) {
    done+=w*Math.max(0,Math.min(1,(nowCs-a)/(b-a)));
    total+=w;
  }
  return total ? done/total : 0;
}

export function moraCurves(line,mode='guarded',groups=singingGroups(line)) {
  const direct=mode==='direct';
  if(!validCurves(line,line.mora,groups,direct))return null;
  return direct?line.mora.directCurves:line.mora.curves;
}

export function validMora(line,mora=line.mora) {
  if(!mora || (!mora.curves && !mora.directCurves))return false;
  const groups=singingGroups(line);
  return (mora.curves===undefined || validCurves(line,mora,groups,false)) &&
    (mora.directCurves===undefined || validCurves(line,mora,groups,true));
}
