// 覆盖：平台相关的语音识别模型 ID 归一化，以及 Windows / macOS 的文件管理器名称与本地二进制路径。
// 这些测试不启动 Electron 窗口，只测 Node 侧共享模块。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_ASR_MODEL, canonicalAsrModel, isAsrModel} from '../shared/models.mjs';
import {fileManagerName, trashName} from '../shared/platform.mjs';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {libassName, localLibass, nativeBinary, pythonExecutable, workerExecutable} from '../electron/runtime.mjs';

// 逻辑 ID 与各平台仓库名必须落到同一条目录项，未知 ID 不能被当成合法模型。
test('logical and legacy ASR ids resolve to the same catalog entry', () => {
  assert.equal(canonicalAsrModel('whisper-large-v3-turbo'), DEFAULT_ASR_MODEL);
  assert.equal(canonicalAsrModel('mlx-community/whisper-large-v3-mlx'), 'whisper-large-v3');
  assert.equal(canonicalAsrModel('Systran/faster-whisper-large-v3'), 'whisper-large-v3');
  assert.equal(isAsrModel('missing-model'), false);
});

// 文件管理器文案和本地可执行文件名必须跟当前平台走，Windows 要带 .exe / .dll。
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

// Windows 开发目录里可能只有 MSYS2 的 libass-9.dll，查找时仍要能命中。
test('windows native lookup accepts libass-9.dll when libass.dll is absent', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'seiko-native-'));
  writeFileSync(path.join(directory, 'libass-9.dll'), 'dll');
  assert.equal(localLibass(directory, 'win32'), path.join(directory, 'libass-9.dll'));
});
