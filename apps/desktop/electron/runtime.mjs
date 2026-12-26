/**
 * 本文件解析本地 Python / FFmpeg 等原生运行时的路径，并在开发态把它们接到进程环境上。
 *
 * 在应用中的位置：
 * - python-runner.mjs 用 workerExecutable / pythonExecutable 决定启动哪一个可执行文件；
 * - main.mjs 在未打包时调用 applyNativeRuntime，让后续 spawn 出来的子进程能找到仓库里的 ffmpeg。
 *
 * 给 Go/Node 读者的概念：
 * - Electron 打包后，应用代码和资源会进 asar / Resources；开发态则直接跑仓库目录。
 *   因此「可执行文件在哪」必须按平台和是否打包分别拼路径，不能写死。
 * - process.platform 是 Node 的平台名：'darwin' 为 macOS，'win32' 为 Windows（即使 64 位也叫 win32）。
 * - PATH 是操作系统查找命令的目录列表，用 path.delimiter 连接（Windows 是 `;`，Unix 是 `:`）。
 * - 这些函数本身不启动进程，只返回路径或改写 env；真正 spawn 在 python-runner.mjs。
 */

import {accessSync, constants, existsSync, statSync} from 'node:fs';
import path from 'node:path';

/**
 * 打包后随应用分发的 worker 可执行文件路径。
 * 输入：root 为应用根（打包后是 process.resourcesPath，开发态是仓库根）；platform 默认当前平台。
 * 输出：Windows 为 seiko-worker.exe，其余为 seiko-worker。
 * 调用方用 existsSync 判断该文件是否存在，从而区分「打包 worker」和「开发态 .venv Python」。
 */
export function workerExecutable(root, platform = process.platform) {
  const name = platform === 'win32' ? 'seiko-worker.exe' : 'seiko-worker';
  return path.join(root, 'seiko-worker', name);
}

/**
 * 开发态虚拟环境里的 Python 解释器路径。
 * 输入：root 为仓库根；platform 默认当前平台。
 * 输出：Windows 为 .venv/Scripts/python.exe，Unix 为 .venv/bin/python。
 * 仅在打包 worker 不存在时由 python-runner 使用。
 */
export function pythonExecutable(root, platform = process.platform) {
  return platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
}

/**
 * 给原生二进制加上平台后缀。
 * 输入：name 如 'ffmpeg' / 'ffprobe'；platform 默认当前平台。
 * 输出：Windows 为 name.exe，其余保持原名。
 */
export function nativeBinary(name, platform = process.platform) {
  return platform === 'win32' ? `${name}.exe` : name;
}

/**
 * 字幕渲染依赖的 libass 动态库文件名。
 * 输入：platform 默认当前平台。
 * 输出：Windows 优先 libass.dll，macOS 为 libass.9.dylib。
 * 导出视频时 Python 侧通过环境变量 KANA_LIBASS 找到这份库。
 */
export function libassName(platform = process.platform) {
  return platform === 'win32' ? 'libass.dll' : 'libass.9.dylib';
}

/**
 * 开发态 `.local/native` 里实际存在的 libass 路径。
 * Windows 上 MSYS2 可能只提供 libass-9.dll；prepare_native.py 会再复制一份
 * libass.dll。这里按优先顺序查找，避免开发态因为文件名不同而找不到库。
 */
export function localLibass(directory, platform = process.platform) {
  const names = platform === 'win32' ? ['libass.dll', 'ass.dll', 'libass-9.dll'] : ['libass.9.dylib'];
  return names.map(name => path.join(directory, name)).find(candidate => existsSync(candidate));
}

function runnable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** 源码启动时分别查找两件工具，支持旧版 .local/bin 和只安装了其中一件的目录。
 * 保留显式 KANA_* 设置。打包版使用随 worker 分发的工具。
 */
export function applyNativeRuntime(root, env = process.env, platform = process.platform) {
  const dirs = ['native', 'bin'].map(name => path.join(root, '.local', name));
  const tools = new Set();
  for (const dir of dirs) {
    for (const name of ['ffmpeg', 'ffprobe']) {
      const file = path.join(dir, nativeBinary(name, platform));
      if (!runnable(file)) continue;
      env['KANA_' + name.toUpperCase()] ||= file;
      tools.add(dir);
    }
    const libass = localLibass(dir, platform);
    if (libass) env.KANA_LIBASS ||= libass;
  }
  if (tools.size) {
    const previous = env.PATH ? env.PATH.split(path.delimiter) : [];
    env.PATH = [...tools, ...previous.filter(dir => !tools.has(dir))].join(path.delimiter);
  }
  return env;
}
