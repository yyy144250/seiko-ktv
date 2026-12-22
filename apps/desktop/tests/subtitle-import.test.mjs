// 覆盖：导入 SRT / LRC / ASS 字幕时的时间、多行文本，以及对卡拉 OK 标记和非法时间的拒绝。
// 这些测试不启动 Electron 窗口，只测 Node 侧字幕导入。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSubtitles} from '../electron/subtitle-import.mjs';
// SRT 的出现时间必须原样保留；同一条 cue 的多行文本合并成一行。
test('SRT preserves occurrence times and normalizes multiline cues',()=>{
  const value=parseSubtitles('1\n00:00:01,250 --> 00:00:02,500\n今日\nは晴れ\n\n2\n00:00:03,000 --> 00:00:04,000\n今日', '.srt',5000000);
  assert.deepEqual(value.cues.map(c=>c.startUs),[1250000,3000000]);assert.equal(value.cues[0].surface,'今日 は晴れ');
});
// LRC 一行多个时间戳要拆成多条；offset 生效后，结束时间不能超出视频时长。
test('LRC multiple timestamps and offset create bounded provisional end times',()=>{
  const value=parseSubtitles('[ti:test]\n[offset:-100]\n[00:01.20][00:03.00]今日\n[00:04.00]明日','.lrc',5000000);
  assert.equal(value.cues.length,3);assert.equal(value.cues[0].startUs,1100000);assert.equal(value.cues[2].endUs,5000000);
});
// 普通 ASS 保留逗号和换行；卡拉 OK 标记、结束早于开始、重复时间戳都要拒绝。
test('plain ASS keeps text commas and line breaks, rejects karaoke and malformed timing',()=>{
  const header='[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  assert.equal(parseSubtitles(header+'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,今日,明日\\Nまた','.ass',5000000).cues[0].surface,'今日,明日 また');
  assert.throws(()=>parseSubtitles(header+'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\k10}今日','.ass',5000000));
  assert.throws(()=>parseSubtitles('1\n00:00:02,000 --> 00:00:01,000\n今日','.srt',5000000));
  assert.throws(()=>parseSubtitles('[00:01]今日\n[00:01]今日','.lrc',5000000));
});
