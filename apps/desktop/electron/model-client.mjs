/**
 * 本文件是主进程里的模型 HTTP 客户端：文本走 chat/completions，音频走 audio/transcriptions。
 *
 * 在应用中的位置：
 * - main.mjs 在解密 API key 之后调用 requestModel；
 * - 歌词候选、接通测试、云端听写都经过这里。本地 Whisper 不走本文件，而是 python-runner。
 *
 * 给 Go/Node 读者的概念：
 * - fetch 是 Node 18+ 内置的 HTTP 客户端，返回 Web Response。
 * - FormData / Blob 用来按 multipart 上传 wav，对应 OpenAI 兼容的 transcription 接口。
 * - redirect: 'error' 禁止跟随重定向，避免把 Authorization 头带到另一个主机。
 * - signal 是 AbortSignal，取消或超时时中断请求，类似 Go 把 context 传给 http.Client。
 * - fetchImpl 可注入，便于测试时替换真实网络。
 */

import { assertModelResponse, endpoint, modelMessages, cleanText } from './domain.mjs';

/**
 * 向用户配置的模型服务发一次请求并解析结果。
 *
 * 输入：
 * - profile：{kind, baseUrl, model}。kind 为 'audio' 时走转写，否则走文本对话。
 * - apiKey：明文密钥；空字符串表示不带 Authorization（部分本机服务不需要）。
 * - input：文本请求用 {title, instructions, text}；音频请求用 {audio: Uint8Array}。
 * - fetchImpl / signal：可选。signal 取消时抛出「请求已取消或超时」。
 *
 * 输出：文本模型返回歌词草稿字符串；音频模型返回识别文本。
 *
 * 为什么这些检查存在：
 * - 再次调用 endpoint()，即使配置是从磁盘读出的也要重新校验 URL。
 * - 音频必须是 Uint8Array 且不超过 24 MB，与上游适配器限制一致。
 * - 响应体最多读 1 MB，防止异常服务返回超大 payload。
 * - 非 2xx 只暴露 HTTP 状态码，不把服务端正文回给 UI，避免泄漏内部错误页。
 */
export async function requestModel(profile, apiKey, input, {fetchImpl = fetch, signal} = {}) {
  const root = endpoint(profile.baseUrl);
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let body;
  const isAudio = profile.kind === 'audio';
  if (isAudio) {
    if (!(input.audio instanceof Uint8Array) || input.audio.byteLength > 24 * 1024 * 1024) throw new Error('音频超过 24 MB 限制或尚未准备好');
    body = new FormData();
    body.append('file', new Blob([input.audio], {type: 'audio/wav'}), 'audio.wav');
    body.append('model', profile.model);
    body.append('language', 'ja');
    body.append('response_format', 'json');
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify({model: profile.model, messages: modelMessages(input), stream: false});
  }
  let response;
  try {
    response = await fetchImpl(`${root}/${isAudio ? 'audio/transcriptions' : 'chat/completions'}`, {
      method: 'POST', headers, body, redirect: 'error', signal,
    });
  } catch (error) {
    if (signal?.aborted) throw new Error('请求已取消或超时');
    throw new Error('无法连接模型服务，请检查地址与网络');
  }
  if (!response.ok) throw new Error(`模型服务返回 HTTP ${response.status}，请检查模型、密钥与服务额度`);
  let bytes = 0;
  const chunks = [];
  try {
    // 流式累加并设上限；不能先 arrayBuffer() 再检查，否则超大响应会先占满内存。
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) throw new Error('模型响应超过大小限制');
      chunks.push(chunk);
    }
  } catch (error) {
    if (signal?.aborted) throw new Error('请求已取消或超时');
    if (bytes > 1024 * 1024) throw new Error('模型响应超过大小限制');
    throw new Error('读取模型响应失败，请重试');
  }
  if (signal?.aborted) throw new Error('请求已取消或超时');
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('模型返回了无法解析的响应'); }
  // 音频接口约定 JSON 里有 text 字段；空识别结果单独报错，方便接通测试把它当成「接口通了但没词」。
  return isAudio ? cleanText(data.text).trim() || (() => { throw new Error('音频模型没有识别出文字'); })() : assertModelResponse(data);
}
