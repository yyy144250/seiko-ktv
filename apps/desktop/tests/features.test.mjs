// 覆盖：字幕样式、罗马字、SRT、逐词 karaoke 窗口、歌词版本对照。
import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeStyle, outputFrame, letterbox} from '../shared/style.mjs';
import {kanaToRomaji, lineRomaji} from '../shared/romaji.mjs';
import {reviewToSrt} from '../shared/sidecar.mjs';
import {groupWindows} from '../shared/karaoke-fill.mjs';
import {compareLyrics} from '../shared/lyric-compare.mjs';

test('style defaults stay at 1080p karaoke look and reject unknown positions', () => {
  const style = normalizeStyle({position: 'diagonal', fontSizePx: 200, textColor: '#ff00aa'});
  assert.equal(style.position, 'bottom');
  assert.equal(style.fontSizePx, 96);
  assert.equal(style.textColor, '#FF00AAFF');
  assert.equal(style.frame, 'source');
});

test('output frame follows the source unless a page size is chosen', () => {
  assert.deepEqual(outputFrame({frame: 'source'}, 1920, 1080), {width: 1920, height: 1080});
  assert.deepEqual(outputFrame({frame: '1080x1920'}, 1920, 1080), {width: 1080, height: 1920});
  assert.deepEqual(outputFrame({frame: 'custom', frameWidth: 1001, frameHeight: 9000}, 1280, 720), {width: 1000, height: 3840});
  const fitted = letterbox(1080, 1920, 1920, 1080);
  assert.ok(Math.abs(fitted.width - 100) < 0.01);
  assert.ok(fitted.height < 50);
  assert.ok(fitted.top > 20);
});

test('romaji uses hepburn and readings when present', () => {
  assert.equal(kanaToRomaji('きょうは'), 'kyouha');
  assert.equal(lineRomaji({surface: '今日は', readings: [{start: 0, end: 2, reading: 'きょう'}]}), 'kyou ha');
});

test('srt export keeps singing times and optional translation', () => {
  const srt = reviewToSrt({showTranslation: true, lines: [
    {surface: '今日は晴れ', startUs: 1_000_000, endUs: 2_500_000, translation: '今天晴'},
  ]});
  assert.match(srt, /00:00:01,000 --> 00:00:02,500/);
  assert.match(srt, /今天晴/);
});

test('word windows map onto ruby groups and fall back when text disagrees', () => {
  const line = {surface: '今日は', startUs: 0, endUs: 2_000_000, readings: [{start: 0, end: 2, reading: 'きょう'}],
    words: [{text: '今日', startUs: 0, endUs: 800_000}, {text: 'は', startUs: 800_000, endUs: 2_000_000}]};
  assert.deepEqual(groupWindows(line)?.map(item => [item.startUs, item.endUs]), [[0, 800_000], [800_000, 2_000_000]]);
  assert.equal(groupWindows({...line, words: [{text: '明日', startUs: 0, endUs: 1_000_000}]}), null);
});

test('lyric compare flags album and live versions with different line counts', () => {
  const diff = compareLyrics('今日は晴れ\n明日は雨', '今日は晴れ\n明日は雨\nまた会おう');
  assert.equal(diff.same, false);
  assert.equal(diff.mismatch, true);
  assert.equal(compareLyrics('今日は晴れ', '今日は晴れ').same, true);
});
