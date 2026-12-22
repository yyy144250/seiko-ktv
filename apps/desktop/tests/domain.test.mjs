// 覆盖：歌词粘贴规范化、模型服务地址策略、公开配置脱敏，以及文本/音频模型请求的安全边界。
// 这些测试不启动 Electron 窗口，只测 Node 侧领域与模型客户端。运行：在 apps/desktop 目录执行 npm test。

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, lyricLines, endpoint, publicProfile, validateProfile, assertModelResponse } from '../electron/domain.mjs';
import { requestModel } from '../electron/model-client.mjs';

// 粘贴歌词要做 NFC 规范化，保留重复句和段落空行，并给每行独立 ID。
test('paste preserves repeats and paragraph breaks with NFC normalization', () => {
  const rows = lyricLines('\uFEFFか\u3099くせい\r\n\r\nか\u3099くせい');
  assert.deepEqual(rows.map(r => r.surface), ['がくせい', 'がくせい']);
  assert.notEqual(rows[0].id, rows[1].id);
  assert.equal(rows[1].paragraphBreakBefore, true);
  assert.throws(() => cleanText('a\0b'));
});
// 本机明文 HTTP 可以用于自定义服务；远程明文、带凭据的 URL 和非 HTTP 协议必须拒绝。
test('endpoint policy allows local custom service and refuses credentials or remote plaintext', () => {
  assert.equal(endpoint('http://127.0.0.1:8181/v1/'), 'http://127.0.0.1:8181/v1');
  for (const url of ['http://example.com/v1', 'https://token@example.com', 'https://example.com?key=secret', 'file:///tmp/a']) {
    assert.throws(() => endpoint(url));
  }
});
// 对外展示的配置只能说明“有没有密钥”，不能带回密文或明文。
test('public settings never return encrypted or plaintext keys', () => {
  const p = validateProfile({name: '测试', model: 'local-model', kind: 'text', baseUrl: 'https://example.com/v1'});
  const shown = publicProfile({...p, secret: 'ciphertext'});
  assert.equal(shown.hasKey, true);
  assert.equal('secret' in shown, false);
  assert.throws(() => validateProfile({...p, kind: 'video'}));
});
// 文本模型只发明确的文本载荷，请求禁止跟随重定向。
test('text adapter sends only explicit text payload and rejects redirects', async () => {
  let captured;
  const text = await requestModel({baseUrl: 'https://example.com/v1', model: 'test', kind: 'text'}, 'unit-test-key',
    {text: '今日は晴れ', title: '', instructions: '整理'}, {fetchImpl: async (url, options) => {
      captured = {url, options};
      return new Response(JSON.stringify({choices: [{message: {content: '今日は晴れ'}}]}));
    }});
  assert.equal(text, '今日は晴れ');
  assert.equal(captured.url, 'https://example.com/v1/chat/completions');
  assert.equal(captured.options.redirect, 'error');
  const body = JSON.parse(captured.options.body);
  assert.equal(body.stream, false);
  assert.equal(body.messages[1].content.includes('今日は晴れ'), true);
  assert.equal(captured.options.headers.Authorization, 'Bearer unit-test-key');
});
// 供应商失败或截断时，错误信息不能把响应正文泄露出去。
test('provider failures and truncation do not leak response body', async () => {
  assert.throws(() => assertModelResponse({choices: [{finish_reason: 'length', message: {content: '部分'}}]}));
  await assert.rejects(() => requestModel({baseUrl:'https://example.com',model:'test',kind:'text'}, '', {title:'test',text:'',instructions:''},
    {fetchImpl: async () => new Response('sensitive provider response', {status: 401})}), error => error.message.includes('401') && !error.message.includes('sensitive'));
});
// 音频转写走独立的 multipart 接口，不能套用文本聊天的 messages 载荷。
test('audio adapter uses a separate endpoint with actual multipart payload', async () => {
  let options;
  await requestModel({baseUrl:'http://localhost:8181/v1',model:'asr',kind:'audio'},'',{audio:new Uint8Array([1,2,3])},
    {fetchImpl: async (url, init) => {
      assert.equal(url,'http://localhost:8181/v1/audio/transcriptions'); options = init;
      return new Response(JSON.stringify({text:'今日は晴れ'}));
    }});
  assert.equal(options.body.get('file').name, 'audio.wav');
  assert.equal(options.body.get('language'), 'ja');
  assert.equal(options.body.has('messages'), false);
});
// 读响应体过程中取消请求时，不能再返回一份“成功”的候选结果。
test('cancel during response body reading cannot return a successful candidate', async () => {
  const controller = new AbortController();
  await assert.rejects(() => requestModel({baseUrl:'https://example.com',model:'test',kind:'text'},'',
    {title:'test',text:'',instructions:''}, {signal:controller.signal,fetchImpl:async()=> {
      return new Response(new ReadableStream({start(stream) {
        controller.abort(); stream.error(new Error('private transport diagnostic'));
      }}));
    }}), error => error.message === '请求已取消或超时');
});
// 超过大小上限的模型输出要在解析前拒绝。
test('oversized provider output is rejected before parsing', async () => {
  await assert.rejects(() => requestModel({baseUrl:'https://example.com',model:'test',kind:'text'},'',
    {title:'test',text:'',instructions:''}, {fetchImpl:async()=>new Response('a'.repeat(1024*1024+1))}),
    error => error.message === '模型响应超过大小限制');
});
