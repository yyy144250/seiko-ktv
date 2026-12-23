/**
 * 命令行连接已打开的 seiko 窗口。
 *
 * 窗口启动后会在数据目录写入 control.json（端口和令牌）以及 gui.lock（进程号）。
 * CLI 先看锁文件对应的进程是否还在，再带令牌请求本机控制接口。
 */

import {readFile} from 'node:fs/promises';
import path from 'node:path';

export async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch { return null; }
}

export async function guiAlive(base) {
  const lock = await readJson(path.join(base, 'gui.lock'));
  if (!lock?.pid) return false;
  try { process.kill(lock.pid, 0); return true; }
  catch { return false; }
}

export async function readControl(base) {
  return readJson(path.join(base, 'control.json'));
}

/** 窗口刚启动时锁文件可能先于 control.json 出现，短暂等待控制接口就绪。 */
export async function waitForControl(base, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const control = await readControl(base);
    if (control?.port && control?.token) return control;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return null;
}

/**
 * 把一条命令发给窗口。
 * 窗口用 NDJSON 流返回进度，最后一行是 `{ok, value}` 或 `{ok:false, error}`。
 */
export async function callControl(control, command, args, onProgress) {
  const response = await fetch(`http://127.0.0.1:${control.port}/v1/command`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + control.token,
    },
    body: JSON.stringify({command, args}),
  });
  if (!response.ok && !response.body) throw new Error('无法连接 seiko 窗口控制接口');
  const text = await response.text();
  let result;
  for (const line of text.split(/\n/).filter(Boolean)) {
    const value = JSON.parse(line);
    if (value.progress) onProgress?.(value.progress);
    else result = value;
  }
  if (!result) throw new Error('窗口没有返回命令结果');
  if (!result.ok) throw new Error(result.error || '窗口执行命令失败');
  return result.value;
}
