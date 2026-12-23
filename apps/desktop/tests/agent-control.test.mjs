// 覆盖：无界面工作室、命令行 JSON、MCP 工具列表，以及窗口控制服务的鉴权。
// 这些测试不启动 Electron 窗口。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Studio, publicSong, runStudioCommand} from '../electron/studio.mjs';
import {startControlServer} from '../electron/control.mjs';
import {callControl, guiAlive, waitForControl} from '../cli/control-client.mjs';
import {blank} from '../electron/library.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..');
const cli = path.join(desktop, 'cli/seiko.mjs');

async function tempBase() {
  return mkdtemp(path.join(os.tmpdir(), 'seiko-agent-'));
}

function runNode(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: desktop,
      env: {...process.env, ...env},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({code, stdout, stderr}));
  });
}

test('public song view hides local video paths', () => {
  const view = publicSong({
    ...blank(),
    projectId: 'id',
    projectName: '歌',
    video: {id: 'v', name: 'mv.mp4', path: '/secret/mv.mp4', metadata: {durationUs: 1}},
  });
  assert.equal(view.video.path, undefined);
  assert.equal(view.video.name, 'mv.mp4');
  assert.equal(JSON.stringify(view).includes('/secret/mv.mp4'), false);
});

test('studio can create, list, open and write lyrics without a window', async () => {
  const base = await tempBase();
  const studio = new Studio({base, root: path.resolve(desktop, '../..')});
  const created = await runStudioCommand(studio, 'project.create', {title: '幻世的尽头', lyrics: '春が来る\n夜が明ける'});
  assert.equal(created.name, '幻世的尽头');
  assert.equal(created.text, '春が来る\n夜が明ける');
  assert.equal(created.video, null);
  const listed = await runStudioCommand(studio, 'project.list');
  assert.equal(listed.items.length, 1);
  const opened = await runStudioCommand(studio, 'project.open', {project: '幻世的尽头'});
  assert.equal(opened.id, created.id);
  const updated = await runStudioCommand(studio, 'lyrics.set', {project: created.id, text: '新しい歌詞', title: '新标题'});
  assert.equal(updated.text, '新しい歌詞');
  assert.equal(updated.title, '新标题');
  const status = await runStudioCommand(studio, 'status', {project: created.id});
  assert.equal(status.revision >= 1, true);
});

test('cli prints JSON for status and project create', async () => {
  const base = await tempBase();
  const env = {KANA_DESKTOP_DATA: base};
  const created = await runNode([cli, 'project', 'create', '--title', 'CLI歌', '--lyrics', 'テスト'], env);
  assert.equal(created.code, 0, created.stderr);
  const body = JSON.parse(created.stdout);
  assert.equal(body.ok, true);
  assert.equal(body.value.name, 'CLI歌');
  assert.equal(body.value.text, 'テスト');
  const status = await runNode([cli, 'status'], env);
  assert.equal(status.code, 0, status.stderr);
  const listed = JSON.parse(status.stdout);
  assert.equal(listed.ok, true);
  assert.equal(listed.value.projects, 1);
  const missing = await runNode([cli, 'project', 'open', '--project', '没有这首'], env);
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.stderr).ok, false);
});

test('mcp initialize, lists tools, and can read status', async () => {
  const base = await tempBase();
  const child = spawn(process.execPath, [cli, 'mcp'], {
    cwd: desktop,
    env: {...process.env, KANA_DESKTOP_DATA: base},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const replies = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) replies.push(JSON.parse(line));
  });
  const waitFor = id => new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const found = replies.find(item => item.id === id);
      if (found) { clearInterval(timer); resolve(found); }
      else if (Date.now() - start > 8000) { clearInterval(timer); reject(new Error('MCP 没有返回 id ' + id)); }
    }, 20);
  });
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test', version: '0'}}}) + '\n');
  const initialized = await waitFor(1);
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.equal(initialized.result.serverInfo.name, 'seiko');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/list'}) + '\n');
  const listed = await waitFor(2);
  assert.equal(listed.result.tools.some(tool => tool.name === 'generate'), true);
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'status', arguments: {}}}) + '\n');
  const status = await waitFor(3);
  assert.equal(status.result.isError, undefined);
  assert.match(status.result.content[0].text, /"projects": 0/);
  child.stdin.end();
  await new Promise(resolve => child.on('close', resolve));
});

test('control server requires the token and returns command results', async () => {
  const base = await tempBase();
  const server = await startControlServer({
    base,
    dispatch: async (command, args) => ({command, project: args.project || null}),
  });
  try {
    assert.equal(await guiAlive(base), true);
    const control = await waitForControl(base, 500);
    assert.equal(control.port, server.port);
    const denied = await fetch(`http://127.0.0.1:${control.port}/v1/command`, {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: 'Bearer wrong'},
      body: JSON.stringify({command: 'status', args: {}}),
    });
    assert.equal(denied.status, 401);
    const value = await callControl(control, 'status', {project: 'abc'});
    assert.deepEqual(value, {command: 'status', project: 'abc'});
  } finally {
    await server.close();
  }
  assert.equal(await guiAlive(base), false);
});
