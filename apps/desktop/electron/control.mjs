/**
 * 窗口内的本机控制服务。只监听 127.0.0.1，请求必须带启动时生成的令牌。
 *
 * 命令行和 MCP 在发现 gui.lock 后，把制作命令 POST 到这里。
 * 窗口负责执行、推送进度，并通知界面刷新。
 */

import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {writeFile, unlink} from 'node:fs/promises';
import path from 'node:path';

/** 窗口进程还活着时写下锁，命令行据此把制作命令交给窗口，而不是自己写盘。 */
export async function writeGuiLock(base) {
  await writeFile(path.join(base, 'gui.lock'), JSON.stringify({pid: process.pid}), {mode: 0o600});
}

export async function startControlServer({base, dispatch}) {
  const token = randomBytes(24).toString('hex');
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/command') {
      response.writeHead(404); response.end(); return;
    }
    if (request.headers.authorization !== 'Bearer ' + token) {
      response.writeHead(401, {'content-type': 'application/json'});
      response.end(JSON.stringify({ok: false, error: '控制令牌无效'}));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch {
      response.writeHead(400, {'content-type': 'application/x-ndjson'});
      response.end(JSON.stringify({ok: false, error: '请求格式不正确'}) + '\n');
      return;
    }
    response.writeHead(200, {'content-type': 'application/x-ndjson', 'cache-control': 'no-store'});
    try {
      const value = await dispatch(body.command, body.args || {}, progress => {
        response.write(JSON.stringify({progress}) + '\n');
      });
      response.end(JSON.stringify({ok: true, value}) + '\n');
    } catch (error) {
      response.end(JSON.stringify({ok: false, error: error.message || '操作失败'}) + '\n');
    }
  });
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve);
    server.on('error', reject);
  });
  const port = server.address().port;
  await writeFile(path.join(base, 'control.json'), JSON.stringify({port, token}), {mode: 0o600});
  await writeFile(path.join(base, 'gui.lock'), JSON.stringify({pid: process.pid}), {mode: 0o600});
  return {
    port,
    async close() {
      await new Promise(resolve => server.close(resolve));
      await unlink(path.join(base, 'control.json')).catch(() => {});
      await unlink(path.join(base, 'gui.lock')).catch(() => {});
    },
  };
}
