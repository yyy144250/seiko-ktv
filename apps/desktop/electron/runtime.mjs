import {existsSync} from 'node:fs';
import path from 'node:path';

export function workerExecutable(root, platform = process.platform) {
  const name = platform === 'win32' ? 'seiko-worker.exe' : 'seiko-worker';
  return path.join(root, 'seiko-worker', name);
}

export function pythonExecutable(root, platform = process.platform) {
  return platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
}

export function nativeBinary(name, platform = process.platform) {
  return platform === 'win32' ? `${name}.exe` : name;
}

export function libassName(platform = process.platform) {
  return platform === 'win32' ? 'libass.dll' : 'libass.9.dylib';
}

export function applyNativeRuntime(root, env = process.env, platform = process.platform) {
  const localNative = path.join(root, '.local', 'native');
  const ffmpeg = path.join(localNative, nativeBinary('ffmpeg', platform));
  if (!existsSync(ffmpeg)) return env;
  env.PATH = localNative + path.delimiter + env.PATH;
  env.KANA_FFMPEG ||= ffmpeg;
  env.KANA_FFPROBE ||= path.join(localNative, nativeBinary('ffprobe', platform));
  const libass = path.join(localNative, libassName(platform));
  if (existsSync(libass)) env.KANA_LIBASS ||= libass;
  return env;
}
