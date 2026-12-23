/**
 * 本文件在 Electron 主进程里启动本地 Python（或打包后的 seiko-worker），跑仓库 scripts/ 下的脚本。
 *
 * 在应用中的位置：
 * - main.mjs 的视频检测、模型安装、歌词抓取、听写、生成、校对微调、导出都通过这里调用 Python；
 * - generation.mjs 把 runPython 当作注入依赖，自己不直接 spawn。
 *
 * 给 Go/Node 读者的概念：
 * - spawn 是 Node 的 child_process API，类似 Go 的 exec.Command：启动外部进程并接管 stdio。
 * - detached: true（仅非 Windows）让子进程成为新的进程组组长。Python 脚本还会再拉起 FFmpeg，
 *   取消时必须杀掉整个进程组，否则 FFmpeg 会变成孤儿继续跑。
 * - AbortSignal 是 Node 的取消令牌，类似 Go 的 context.Context.Done()。
 * - 打包后没有系统 Python，改跑 seiko-worker；开发态则用仓库 .venv 里的 python。
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import {existsSync} from 'node:fs';
import {pythonExecutable, workerExecutable} from './runtime.mjs';

/**
 * 运行一个本地脚本，直到进程退出、被取消或超时。
 *
 * 输入：
 * - root：应用根。打包后是 process.resourcesPath，开发态是仓库根。
 * - script：脚本文件名，例如 inspect_media.py。打包 worker 直接收这个名字；开发态会拼到 scripts/ 下。
 * - args：传给脚本的参数数组。
 * - signal：AbortSignal。调用方取消任务或超时时 abort。
 * - allowNetwork：默认 false，把 HF_HUB_OFFLINE 设为 1，禁止 Hugging Face 联网下载模型。
 *   只有 models:install 和歌词来源抓取会显式打开。
 * - onProgress：可选回调。脚本往 stderr 打 JSON 行 {"progress":{"message":"..."}} 时被调用。
 *
 * 输出：成功时 resolve 子进程 stdout 全文（调用方再 JSON.parse）；失败时 reject 面向用户的 Error。
 *
 * 为什么这些检查存在：
 * - 启动前 throwIfAborted，避免已经取消的任务再拉起进程。
 * - stdout / stderr 都截断，防止脚本刷屏把主进程内存撑爆。
 * - 20 分钟硬超时，防止 FFmpeg / 模型推理卡死。
 * - 取消时先 SIGTERM，5 秒后 SIGKILL；close 时若仍在 stopping，再补一次 SIGKILL 收割残留后代。
 */
// A dedicated process group also contains FFmpeg started by the Python script.
export function runPython(root, script, args, signal, {allowNetwork=false, onProgress}={}) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker=workerExecutable(root);
    // 打包产物里若存在 seiko-worker，就不再依赖用户机器上的 Python。
    const bundled=existsSync(worker);
    // 打包：cwd 用 KANA_WORK_DIR（当前项目目录），参数是脚本名。
    // 开发：cwd 用仓库根，参数是 scripts/<script> 的绝对路径。
    // detached 仅非 Windows：Unix 上才能用负 pid 给整个进程组发信号。
    // stdio ignore/pipe/pipe：不给子进程 stdin，stdout 收结果，stderr 收进度和诊断。
    const child = spawn(bundled?worker:pythonExecutable(root), bundled?[script,...args]:[path.join(root, 'scripts', script), ...args], {
      cwd: bundled?process.env.KANA_WORK_DIR:root, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, PYTHONUTF8:'1', PYTHONIOENCODING:'utf-8', HF_HUB_OFFLINE: allowNetwork?'0':'1', HF_HUB_DISABLE_TELEMETRY: '1'},
    });
    let stdout = '', stderr = '', stderrPending = '', stopping = false, killTimer;
    // stderr 按行缓冲：最后一行可能被 chunk 截断，留在 stderrPending 等下一块。
    // 能 JSON.parse 且带 progress.message 的行当作进度；其余行只留作失败诊断。
    const takeProgress = chunk => {
      stderrPending += chunk;
      const lines = stderrPending.split(/\r?\n/);
      stderrPending = lines.pop() ?? '';
      for (const line of lines) {
        stderr = (stderr + line + '\n').slice(-4000);
        if (!onProgress) continue;
        try {
          const value = JSON.parse(line);
          if (value?.progress && typeof value.progress.message === 'string') onProgress(value.progress);
        } catch {}
      }
    };
    // 取消/超时时杀掉整棵进程树，而不只是直接子进程。
    // Windows 没有 Unix 进程组，改用 taskkill /T 结束该 pid 及其子进程。
    // Unix 对 -pid 发信号即对进程组发信号。ESRCH 表示进程已经不在，可以忽略。
    const killGroup = sig => {
      try {
        if (process.platform === 'win32') {
          if (child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {stdio: 'ignore'});
        } else if (child.pid) process.kill(-child.pid, sig);
      } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const stop = () => {
      if (stopping) return;
      stopping = true; killGroup('SIGTERM');
      // 给脚本一个短暂的优雅退出窗口；仍不退出则强杀，包括 FFmpeg 后代。
      killTimer = setTimeout(() => killGroup('SIGKILL'), 5000);
    };
    const timer = setTimeout(stop, 20 * 60 * 1000);
    signal.addEventListener('abort', stop, {once: true});
    // 注册监听前 signal 可能已经 aborted，必须立刻 stop，否则进程会漏杀。
    if (signal.aborted) stop();
    child.stdout.on('data', bytes => { stdout = (stdout + bytes).slice(-2_000_000); });
    child.stderr.on('data', bytes => { takeProgress(String(bytes)); });
    const cleanup = () => {
      clearTimeout(timer); clearTimeout(killTimer); signal.removeEventListener('abort', stop);
      // Reap remaining descendants even if the direct child has already exited.
      // 直接子进程可能先退出，FFmpeg 仍活着；stopping 时再 SIGKILL 一次进程组。
      if (stopping) killGroup('SIGKILL');
    };
    child.once('error', () => { cleanup(); reject(new Error('本地 Python 引擎不可用，请按开发说明安装依赖')); });
    child.once('close', code => {
      // 进程结束时把未换行的最后一段 stderr 也送进进度/诊断缓冲。
      if (stderrPending) takeProgress('\n');
      cleanup();
      if (stopping || signal.aborted) reject(new Error('任务已取消或超时'));
      else if (code !== 0) {
        let diagnostic;
        // 导出脚本会在 stderr 最后一行给出可展示的 userError；其它脚本不走这条路径。
        if(script==='export_review.py' || script==='import_instrumental.py') {
          try { diagnostic=JSON.parse(stderr.trim().split('\n').at(-1)).userError; } catch {}
        }
        // 离线模式下模型缺失会打出 Hugging Face 的 local_files_only 等关键字，映射成安装提示。
        reject(new Error(typeof diagnostic==='string' ? diagnostic : /local_files_only|LocalEntryNotFound|OfflineModeIsEnabled/.test(stderr)
        ? '本地模型尚未安装，请先安装所选模型'
        : '本地处理失败，请检查素材格式、本地依赖和模型安装'));
      }
      else resolve(stdout);
    });
  });
}
