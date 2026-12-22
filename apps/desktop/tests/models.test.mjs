import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_ASR_MODEL, canonicalAsrModel, isAsrModel} from '../shared/models.mjs';
import {fileManagerName, trashName} from '../shared/platform.mjs';
import {libassName, nativeBinary, pythonExecutable, workerExecutable} from '../electron/runtime.mjs';

test('logical and legacy ASR ids resolve to the same catalog entry', () => {
  assert.equal(canonicalAsrModel('whisper-large-v3-turbo'), DEFAULT_ASR_MODEL);
  assert.equal(canonicalAsrModel('mlx-community/whisper-large-v3-mlx'), 'whisper-large-v3');
  assert.equal(canonicalAsrModel('Systran/faster-whisper-large-v3'), 'whisper-large-v3');
  assert.equal(isAsrModel('missing-model'), false);
});

test('file manager labels and native paths follow the current platform', () => {
  assert.equal(fileManagerName('darwin'), 'Finder');
  assert.equal(fileManagerName('win32'), '文件资源管理器');
  assert.equal(trashName('darwin'), '废纸篓');
  assert.equal(trashName('win32'), '回收站');
  assert.equal(nativeBinary('ffmpeg', 'win32'), 'ffmpeg.exe');
  assert.equal(libassName('win32'), 'libass.dll');
  assert.match(pythonExecutable('/repo', 'win32'), /Scripts[\\/]python\.exe$/);
  assert.match(workerExecutable('/repo', 'win32'), /seiko-worker\.exe$/);
});
