// Renderer preview and main-process import must interpret the same UTF-8 text identically.
const prefix = /^\[(\d+):(\d{2})(?:\.(\d{1,3}))?\]/;
const metadata = /^\[(?:ar|ti|al|by|re|ve|au|length|la|language|tool|id|kana):.*\]$/i;
const offsetTag = /^\[offset:\s*([+-]?\d+)\s*\]$/i;

export function looksLikeLrc(text) {
  return /^[^\S\r\n]*\[\d+:\d/m.test(text);
}

function stamp(match) {
  const [,minutes,seconds,fraction=''] = match;
  const ms = (Number(minutes)*60+Number(seconds))*1000+Number(fraction.padEnd(3,'0'));
  if (Number(seconds)>59 || !Number.isSafeInteger(ms*1000)) throw new Error('LRC 时间格式不正确');
  return ms*1000;
}

// Enhanced LRC uses absolute word starts. A trailing marker closes the final word.
function parseBody(body, startUs) {
  const marks = [...body.matchAll(/<(\d+):(\d{2})(?:\.(\d{1,3}))?>/g)];
  if (!marks.length) return {surface:body};
  const parts = [];
  let cursor=0, time=startUs;
  for (const mark of marks) {
    const text=body.slice(cursor,mark.index);
    const next=stamp(mark);
    if (next<time || (text.trim() && next===time)) throw new Error('LRC 逐词时间必须递增');
    if (text) parts.push({text,startUs:time,endUs:next});
    time=next;
    cursor=mark.index+mark[0].length;
  }
  if (cursor<body.length) parts.push({text:body.slice(cursor),startUs:time});
  const surface=parts.map(w=>w.text).join('').trim();
  return {surface,parts:parts.filter(w=>w.text.trim())};
}

export function parseLrc(content,durationUs) {
  if (!Number.isSafeInteger(durationUs)||durationUs<=0) throw new Error('请先检测 MV，再导入 LRC');
  if (content.length>400000 || content.includes('\0')) throw new Error('LRC 文件过大或格式不正确');
  const raw=content.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').normalize('NFC');
  let offset=0, characters=0;
  const entries=[];
  for (const [index,line] of raw.split('\n').entries()) {
    let body=line.trim();
    if (!body || metadata.test(body)) continue;
    const shift=offsetTag.exec(body);
    if (shift) {
      offset=Number(shift[1])*1000;
      if(!Number.isSafeInteger(offset)) throw new Error('LRC 偏移量无效');
      continue;
    }
    const starts=[];
    let tag;
    while ((tag=prefix.exec(body))) {
      starts.push(stamp(tag));
      body=body.slice(tag[0].length).trimStart();
    }
    // Leading square tags are repeated occurrences. Inline tags mark words.
    body=body.replace(/\[(\d+:\d{2}(?:\.\d{1,3})?)\]/g,'<$1>');
    if(!starts.length || /[<\[]\d+:/.test(body.replace(/<\d+:\d{2}(?:\.\d{1,3})?>/g,'')))
      throw new Error('LRC 第 '+(index+1)+' 行格式不正确，请检查时间戳');
    const parsed=parseBody(body,starts[0]);
    if(parsed.surface.length>2000) throw new Error('LRC 单句不能超过 2000 字符');
    if(parsed.parts && starts.length>1) throw new Error('逐词 LRC 的重复段落请分别标注时间');
    characters+=parsed.surface.length*starts.length;
    if (entries.length+starts.length>6000 || characters>400000) throw new Error('LRC 展开后过长');
    for (const start of starts) entries.push({...parsed,start});
  }
  entries.sort((a,b)=>a.start-b.start);
  const slots=[];
  let translations=0;
  for (const entry of entries) {
    const startUs=entry.start+offset;
    if(!entry.surface && startUs<0) continue;
    if(!Number.isSafeInteger(startUs)||startUs<0||startUs>durationUs)
      throw new Error('LRC 时间超出视频范围，请检查 offset 和 MV 版本');
    const last=slots.at(-1);
    if (last?.startUs!==startUs) slots.push({...entry,startUs});
    else if (!last.surface) Object.assign(last,entry);
    else if (entry.surface) {
      if(last.translation || last.surface===entry.surface) throw new Error('LRC 同一时间有重复或多余的歌词行');
      last.translation=entry.surface;
      translations++;
    }
  }
  const cues=[];
  for(const [i,slot] of slots.entries()) {
    const {startUs,surface,translation,parts}=slot;
    if (!surface) continue; // Empty stamps cap the preceding line without creating a lyric.
    const limit=slots[i+1]?.startUs ?? durationUs;
    const cue={surface,startUs,endUs:limit,lrc:true};
    if(slots[i+1] && !slots[i+1].surface) cue.endMarker=true;
    if(cues.length && !slots[i-1].surface) cue.paragraphBreakBefore=true;
    if(translation) cue.translation=translation;
    if(parts?.length) {
      cue.words=parts.map(w=>({text:w.text,startUs:w.startUs+offset,endUs:w.endUs===undefined?limit:w.endUs+offset}));
      cue.endUs=cue.words.at(-1).endUs;
      if(cue.words.length>4000 || cue.words.some(w=>w.text.length>200 || w.startUs<startUs || w.startUs>=w.endUs || w.endUs>limit))
        throw new Error('LRC 逐词时间越界、重叠或单词过长');
    }
    if(startUs>=cue.endUs)throw new Error('LRC 歌词没有有效时长，请检查 MV 版本');
    cues.push(cue);
  }
  const text=cues.map(c=>c.surface).join('\n');
  if(!cues.length || cues.length>2000 || text.length>100000) throw new Error('LRC 正文须包含 1–2000 句且不超过 10 万字符');
  const warning='已识别 LRC 时间轴，共 '+cues.length+' 句。'+
    (translations?'同一时间的第二行已作为译文，共 '+translations+' 句，请核对原文顺序。':'')+
    '空时间戳标记间奏。缺少结束时间时暂用下一时间戳或视频结尾。';
  return {text,cues,raw,format:'lrc',warning};
}
