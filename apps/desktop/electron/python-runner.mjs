import { spawn } from 'node:child_process';
import path from 'node:path';
import {existsSync} from 'node:fs';
import {pythonExecutable, workerExecutable} from './runtime.mjs';

// A dedicated process group also contains FFmpeg started by the Python script.
export function runPython(root, script, args, signal, {allowNetwork=false, onProgress}={}) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker=workerExecutable(root);
    const bundled=existsSync(worker);
    const child = spawn(bundled?worker:pythonExecutable(root), bundled?[script,...args]:[path.join(root, 'scripts', script), ...args], {
      cwd: bundled?process.env.KANA_WORK_DIR:root, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, HF_HUB_OFFLINE: allowNetwork?'0':'1', HF_HUB_DISABLE_TELEMETRY: '1'},
    });
    let stdout = '', stderr = '', stderrPending = '', stopping = false, killTimer;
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
      killTimer = setTimeout(() => killGroup('SIGKILL'), 5000);
    };
    const timer = setTimeout(stop, 20 * 60 * 1000);
    signal.addEventListener('abort', stop, {once: true});
    if (signal.aborted) stop();
    child.stdout.on('data', bytes => { stdout = (stdout + bytes).slice(-2_000_000); });
    child.stderr.on('data', bytes => { takeProgress(String(bytes)); });
    const cleanup = () => {
      clearTimeout(timer); clearTimeout(killTimer); signal.removeEventListener('abort', stop);
      // Reap remaining descendants even if the direct child has already exited.
      if (stopping) killGroup('SIGKILL');
    };
    child.once('error', () => { cleanup(); reject(new Error('本地 Python 引擎不可用，请按开发说明安装依赖')); });
    child.once('close', code => {
      if (stderrPending) takeProgress('\n');
      cleanup();
      if (stopping || signal.aborted) reject(new Error('任务已取消或超时'));
      else if (code !== 0) {
        let diagnostic;
        if(script==='export_review.py') {
          try { diagnostic=JSON.parse(stderr.trim().split('\n').at(-1)).userError; } catch {}
        }
        reject(new Error(typeof diagnostic==='string' ? diagnostic : /local_files_only|LocalEntryNotFound|OfflineModeIsEnabled/.test(stderr)
        ? '本地模型尚未安装，请先安装所选模型'
        : '本地处理失败，请检查素材格式、本地依赖和模型安装'));
      }
      else resolve(stdout);
    });
  });
}
