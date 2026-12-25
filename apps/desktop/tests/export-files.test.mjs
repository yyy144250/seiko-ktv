import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {checkExportPaths, saveSidecar} from '../electron/export-files.mjs';
import {textDigest} from '../electron/domain.mjs';
import {openReview} from '../electron/review.mjs';
import {Studio, runStudioCommand} from '../electron/studio.mjs';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'seiko-export-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

test('video preflight lists every colliding sidecar, even for uppercase MP4', async t => {
  const dir = await tempDir(t);
  const video = path.join(dir, 'sample.1.MP4');
  await checkExportPaths(video, 'video');
  for (const ext of ['ass', 'layout.json']) await writeFile(path.join(dir, 'sample.1.' + ext), 'keep');
  await assert.rejects(checkExportPaths(video, 'video'), {
    code: 'OUTPUT_EXISTS', message: /sample\.1\.ass.*sample\.1\.layout\.json/,
  });
});

test('concurrent sidecar exports never replace a file or leak a partial output', async t => {
  const dir = await tempDir(t);
  const destination = path.join(dir, 'song.ass');
  const file = path.join(dir, 'source.ass');
  await assert.rejects(saveSidecar(destination, {file}), {code: 'ENOENT'});
  await writeFile(file, 'from file');
  const results = await Promise.allSettled([
    saveSidecar(destination, {text: 'from text'}),
    saveSidecar(destination, {file}),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'OUTPUT_EXISTS');
  assert.equal(await readFile(destination, 'utf8'), results[0].status === 'fulfilled' ? 'from text' : 'from file');
  assert.deepEqual((await readdir(dir)).sort(), ['song.ass', 'source.ass']);
});

test('CLI and MCP export commands reject existing sources and sidecars before encoding', async t => {
  const dir = await tempDir(t);
  const video = path.join(dir, 'source.mp4');
  await writeFile(video, 'original');
  const state = {
    text: '原稿', video: {id: 'v', path: video, metadata: {durationUs: 5000000}},
    generation: {id: 'g', videoId: 'v', textDigest: textDigest('原稿'), status: 'needs-review', artifacts: [],
      lines: [{id: 'line', surface: '原稿', readings: [], timing: {startUs: 0, endUs: 2000000}}]},
  };
  state.review = openReview(state, 'g');
  const studio = new Studio({base: dir});
  studio.load = async () => ({folder: dir, state});
  const exportVideo = out => runStudioCommand(studio, 'export.video', {out, allowUnreviewed: true});
  await assert.rejects(exportVideo(video), {code: 'OUTPUT_EXISTS'});
  for (const kind of ['ass', 'srt', 'instrumental']) {
    await assert.rejects(runStudioCommand(studio, 'export.sidecar', {out: video, kind}), {code: 'OUTPUT_EXISTS'});
  }
  assert.equal(await readFile(video, 'utf8'), 'original');
  await writeFile(path.join(dir, 'edited.ass'), 'manual edits');
  await assert.rejects(exportVideo(path.join(dir, 'edited')), {code: 'OUTPUT_EXISTS'});
  assert.equal(await readFile(path.join(dir, 'edited.ass'), 'utf8'), 'manual edits');
  assert.deepEqual((await readdir(dir)).sort(), ['edited.ass', 'source.mp4']);
  const out = path.join(dir, 'new.srt');
  await runStudioCommand(studio, 'export.sidecar', {out, kind: 'srt'});
  assert.match(await readFile(out, 'utf8'), /原稿/);
});
