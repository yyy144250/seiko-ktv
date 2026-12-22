/**
 * 本文件把已经授权的本地媒体文件包装成带 Range 的 HTTP Response，供校对页播放。
 *
 * 在应用中的位置：
 * - main.mjs 注册自定义协议 seiko-media，用随机 token 查到 {path, type} 后调用 fileResponse；
 * - 渲染进程（UI）拿到的是 seiko-media://asset/<token>，永远看不到真实文件系统路径。
 *
 * 给 Go/Node 读者的概念：
 * - Electron 的 protocol.handle 让主进程像小型 HTTP 服务器一样响应自定义 scheme。
 *   这里的 request / Response 是 Web Fetch API，不是 Node 的 http.IncomingMessage。
 * - Range 请求是浏览器/播放器拖动进度条时发出的「只要文件第 N 到 M 字节」。
 *   没有 Accept-Ranges 和 206，原生 video/audio 往往无法 seek。
 * - createReadStream({start, end}) 按字节区间读文件；Readable.toWeb 把它转成 Fetch 可用的流。
 */

import { stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

/**
 * 按请求方法与 Range 头返回媒体字节。
 *
 * 输入：
 * - file：{path, type}。path 必须已由调用方通过 media token 解析，本函数不再做路径授权。
 * - request：Fetch Request，读取 method 和 Range 头。
 *
 * 输出：Response。GET 带 body；HEAD 或空文件只带 headers；非法 Range 为 416；非 GET/HEAD 为 405。
 *
 * 为什么这些检查存在：
 * - 只允许 GET/HEAD，避免把本地文件暴露给其它方法。
 * - Cache-Control: no-store，防止自定义协议把用户视频缓存在磁盘。
 * - Range 只接受 bytes=start-end 这一种形式；后缀范围 bytes=-N 表示文件末尾 N 字节。
 * - 越界或非安全整数返回 416，并带 Content-Range: bytes 星号/size，符合 HTTP 规范。
 */
// The caller resolves a random, short-lived token to an already-authorized file.
// A URL never supplies a filesystem path. Range support enables native seeking.
export async function fileResponse(file, request) {
  if (!['GET','HEAD'].includes(request.method)) return new Response(null,{status:405});
  const size=(await stat(file.path)).size;
  const headers={'Content-Type':file.type,'Accept-Ranges':'bytes','Cache-Control':'no-store'};
  let start=0,end=size-1,status=200;
  const range=request.headers.get('range');
  if(range) {
    const match=/^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1]&&!match[2])) return new Response(null,{status:416,headers:{'Content-Range':`bytes */${size}`}});
    // bytes=START- 或 bytes=START-END：从 START 读到 END（缺省到文件末尾）。
    // bytes=-SUFFIX：从文件末尾往前 SUFFIX 字节。
    start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
    end=match[1]?(match[2]?Math.min(Number(match[2]),size-1):size-1):size-1;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>end||start>=size)
      return new Response(null,{status:416,headers:{'Content-Range':`bytes */${size}`}});
    status=206;headers['Content-Range']=`bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length']=String(Math.max(0,end-start+1));
  if(request.method==='HEAD'||size===0)return new Response(null,{status,headers});
  return new Response(Readable.toWeb(createReadStream(file.path,{start,end})),{status,headers});
}
