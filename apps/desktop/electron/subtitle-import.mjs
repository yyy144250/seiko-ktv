/**
 * 本文件把 SRT / LRC / 纯文本 ASS 解析成统一的字幕 cue 列表。
 *
 * 在应用中的位置：
 * - main.mjs 的 subtitles:import 读入用户文件后调用 parseSubtitles；
 * - 解析结果会写入 state.importedSubtitles，生成阶段若歌词未改则可跳过模型对齐、直接用文件时间轴。
 *
 * 给 Go/Node 读者的概念：
 * - 时间在应用内部一律用微秒（Us）整数，避免浮点秒的累积误差。
 * - 这里不访问磁盘：content 已是文件全文，durationUs 来自先前的视频检测。
 * - 样式标签、ASS 绘图/卡拉 OK 覆盖一律拒绝，因为后续校对和导出只处理纯文本歌词行。
 */

import {cleanText} from './domain.mjs';

/**
 * 把一条时间戳解析成微秒。
 *
 * 输入：SRT 的 00:01:02,345、ASS 的 0:01:02.34、LRC 的 01:02.34 等。
 * 输出：整数微秒。
 *
 * 为什么检查分/秒不超过 59：防止把 00:99:00 这种非法时间悄悄算进时间轴。
 * 毫秒不足 3 位时右侧补 0，例如 .3 视为 300ms。
 */
function stamp(text) {
  const match=/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(text.trim());
  if(!match||Number(match[2])>59||Number(match[3])>59)throw new Error('字幕时间格式不正确');
  return ((Number(match[1]||0)*3600+Number(match[2])*60+Number(match[3]))*1000+Number(match[4].padEnd(3,'0')))*1000;
}

/**
 * 解析字幕文件。
 *
 * 输入：
 * - content：文件全文，上限 400000（与导入 IPC 的文件大小检查对应）。
 * - extension：小写扩展名，含点，如 '.srt'。
 * - durationUs：当前视频时长（微秒），用来裁掉越界 cue。
 *
 * 输出：{text, cues, format, warning}。
 * - text：各句 surface 用换行拼接，作为工作区歌词正文。
 * - cues：[{startUs, endUs, surface}, ...]。
 * - warning：给 UI 的提示。LRC 没有结束时间，会用下一句开始或视频结尾暂定。
 *
 * 为什么这些检查存在：
 * - 只接受 1–2000 句，与生成/校对上限一致。
 * - 每句必须非空、时间合法、不与前一句重叠、不超过视频时长。
 * - SRT 多行显示会合成一句（空格连接），所以 warning 提醒用户检查排版。
 */
export function parseSubtitles(content,extension,durationUs) {
  const text=cleanText(content,400000);let cues=[];
  if(extension==='.srt') {
    // SRT 以空行分块；第一行若是纯数字序号则丢掉。
    for(const block of text.trim().split(/\n\s*\n/)) {
      const rows=block.split('\n');if(/^\d+$/.test(rows[0].trim()))rows.shift();
      const time=/^(\S+)\s+-->\s+(\S+)\s*$/.exec(rows.shift()||'');
      if(!time)throw new Error('SRT 中存在无法识别的时间轴');
      // 当前导入路径不解析 HTML/ASS 风格标签，避免把样式字符写进歌词正文。
      if(rows.some(row=>/<[^>]+>|\{[^}]+\}/.test(row)))throw new Error('当前只支持纯文本 SRT，请先移除样式标签');
      cues.push({startUs:stamp(time[1]),endUs:stamp(time[2]),surface:rows.join(' ').trim()});
    }
  } else if(extension==='.lrc') {
    let offset=0;
    for(const row of text.split('\n')) {
      if(!row.trim())continue;
      // [offset:±毫秒] 是整轨平移；元数据标签 ar/ti/al/by/re/ve 直接忽略。
      const offsetMatch=/^\[offset:([+-]?\d+)\]$/i.exec(row.trim());if(offsetMatch){offset=Number(offsetMatch[1])*1000;continue;}
      if(/^\[(ar|ti|al|by|re|ve):.*\]$/i.test(row.trim()))continue;
      const stamps=[...row.matchAll(/\[(\d+:\d{2}(?:\.\d{1,3})?)\]/g)];
      if(!stamps.length || !row.startsWith('['))throw new Error('LRC 中存在无法识别的歌词行');
      const surface=row.replace(/\[\d+:\d{2}(?:\.\d{1,3})?\]/g,'').trim();
      // 只有时间戳、没有歌词的行（常见于间奏标记）跳过。
      if(!surface)continue;
      // 同一行可以有多个时间戳，表示这句在多个时刻重复出现。
      for(const item of stamps)cues.push({startUs:stamp(item[1].includes('.')?item[1]:item[1]+'.0'),surface});
    }
    cues.sort((a,b)=>a.startUs-b.startUs);
    // LRC 只有开始时间：结束时间暂定为下一句开始，最后一句用视频结尾。offset 在这一步一并加上。
    cues=cues.map((cue,i)=>({...cue,startUs:cue.startUs+offset,endUs:(cues[i+1]?.startUs??(durationUs-offset))+offset}));
  } else if(extension==='.ass') {
    let section='',format=[];
    for(const row of text.split('\n')) {
      if(row.startsWith('[')){section=row.trim().toLowerCase();continue;}
      if(section!=='[events]')continue;
      if(/^Format:/i.test(row)){format=row.slice(row.indexOf(':')+1).split(',').map(s=>s.trim().toLowerCase());continue;}
      if(!/^Dialogue:/i.test(row))continue;
      // Text 必须是 Format 的最后一列，因为歌词本身可能含逗号，只能把剩余字段拼回去。
      if(!format.includes('start')||!format.includes('end')||format.at(-1)!=='text')throw new Error('ASS Events 格式不支持');
      const values=row.slice(row.indexOf(':')+1).trim().split(',');
      const surface=values.slice(format.length-1).join(',');
      // 拒绝绘图、卡拉 OK 和覆盖标签；仅允许 \N \n \h 这类换行/硬空格。
      if(/\{[^}]*\}|\\(?![Nnh])/.test(surface))throw new Error('当前 ASS 导入仅支持纯文本事件，不支持绘图、卡拉 OK 或覆盖标签');
      cues.push({startUs:stamp(values[format.indexOf('start')]),endUs:stamp(values[format.indexOf('end')]),surface:surface.replace(/\\[Nn]/g,' ').replace(/\\h/g,' ').trim()});
    }
  } else throw new Error('请选择 SRT、LRC 或纯文本 ASS');
  if(!cues.length||cues.length>2000)throw new Error('字幕需要包含 1–2000 句');
  let previous=0;
  for(const cue of cues) {
    if(!cue.surface || !Number.isSafeInteger(cue.startUs)||!Number.isSafeInteger(cue.endUs)||cue.startUs<previous||cue.startUs>=cue.endUs||cue.endUs>durationUs)throw new Error('字幕含有空行、重叠或超出视频范围的时间，请检查文件');
    previous=cue.endUs;
  }
  return {text:cues.map(c=>c.surface).join('\n'),cues,format:extension.slice(1),warning:extension==='.lrc'?'LRC 没有结束时间，已用下一句开始或视频结尾暂定，需校对。':'已保留文件时间轴；多行显示合为一句，需检查排版。'};
}
