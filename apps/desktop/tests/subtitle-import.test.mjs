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

import {looksLikeLrc} from '../shared/lrc.mjs';
import {importedCuesFor,lyricDraft} from '../electron/subtitle-import.mjs';
import {attachVideos} from '../electron/projects.mjs';
const mv={id:'mv',name:'test.mp4',metadata:{durationUs:9_000_000}};

test('paste, first MV attachment and file import share LRC timing and keep instrumental gaps',()=>{
  const raw='\uFEFF[ar:test]\r\n[offset:-100]\r\n[00:00]\r\n[00:01.250][00:05]昼\r\n[00:02.4]\r\n[00:06]夜\r\n[00:07]';
  const file=parseSubtitles(raw,'.lrc',mv.metadata.durationUs);
  const draft=lyricDraft(raw,'paste',mv);
  assert.deepEqual(draft.importedSubtitles,{...file,videoId:mv.id});
  assert.deepEqual(file.cues.map(c=>[c.startUs,c.endUs]),[[1150000,2300000],[4900000,5900000],[5900000,6900000]]);
  assert.equal(file.text,'昼\n昼\n夜');
  const attached=attachVideos({source:'paste',...lyricDraft(raw,'paste',null)},[mv]);
  assert.deepEqual(attached.importedSubtitles,draft.importedSubtitles);
  assert.equal(lyricDraft(file.text,'paste',mv,draft.importedSubtitles).importedSubtitles,draft.importedSubtitles);
  assert.equal(lyricDraft(file.text+'!','paste',mv,draft.importedSubtitles).importedSubtitles,null);
  assert.equal(lyricDraft(raw,'model',mv).importedSubtitles,null);
  assert.equal(looksLikeLrc('[Verse 1]\n空（そら）\n\n[Chorus]'),false);
});

test('enhanced and bilingual LRC preserves words and a separate optional translation',()=>{
  const raw='[offset:+50]\n[00:01]<00:01.0>今日<00:01.82>は<00:02.123>\n[00:01]今天\n[00:04]明日[00:05]も\n[00:06]';
  const {cues,text,warning}=parseSubtitles(raw,'.lrc',9_000_000);
  assert.equal(text,'今日は\n明日も');
  assert.equal(cues[0].translation,'今天');
  assert.match(warning,/译文/);
  assert.equal(cues[0].endUs,2173000);
  assert.deepEqual(cues[0].words,[{text:'今日',startUs:1050000,endUs:1870000},{text:'は',startUs:1870000,endUs:2173000}]);
  assert.deepEqual(cues[1].words.at(-1),{text:'も',startUs:5050000,endUs:6050000});
});

test('malformed paste fails before saving partial or out-of-range lyrics',()=>{
  for(const raw of ['[00:01]月\n空','空\n[00:01]月','[00:01]','[00:63]月','[00:01]月<00:00.7>光',
    '[00:01]月<00:02.7>光\n[00:02]空','[00:01]月<00:2>光','[00:09]空','[00:01]月\n[00:01]光\n[00:01]星']) {
    assert.equal(looksLikeLrc(raw),true);
    assert.throws(()=>lyricDraft(raw,'paste',mv),/LRC/);
  }
});

test('older LRC projects can refine saved intervals only while the video and text still match',()=>{
  const cue={surface:'月',startUs:0,endUs:2_000_000};
  const song={video:mv,text:'月',importedSubtitles:{text:'月',format:'lrc',videoId:mv.id,cues:[cue]}};
  assert.equal(importedCuesFor(song)[0].lrc,true);
  assert.equal(cue.lrc,undefined);
  assert.equal(importedCuesFor({...song,text:'夜'}),undefined);
  assert.equal(importedCuesFor({...song,video:{id:'new'}}),undefined);
});
