/** 桌面、CLI 和 MCP 共用的导出保护。预检负责尽早提示，发布时仍须排他创建。 */
import {copyFile, link, lstat, mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

function conflict(paths) {
  const names = paths.map(file => path.basename(file)).join('、');
  const error = new Error(`已有同名文件（${names}），请换一个文件名或选择其他文件夹。`);
  error.code = 'OUTPUT_EXISTS';
  return error;
}

export async function checkExportPaths(destination, kind) {
  const paths = [destination];
  if (kind === 'video') {
    if (path.extname(destination).toLowerCase() !== '.mp4') throw new Error('请选择 MP4 文件名');
    const base = destination.slice(0, -4);
    paths.push(base + '.ass', base + '.layout.json');
  }
  const occupied = [];
  for (const file of paths) {
    try {
      await lstat(file); // 失效的符号链接也已占用文件名。
      occupied.push(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (occupied.length) throw conflict(occupied);
}

/** 单独导出的字幕和伴奏先写入同一文件系统；并发导出时只允许一个成功。 */
export async function saveSidecar(destination, {text, file}, signal) {
  signal?.throwIfAborted();
  const dir = await mkdtemp(path.join(path.dirname(destination), '.seiko-export-'));
  const staged = path.join(dir, 'output');
  try {
    if (file) await copyFile(file, staged);
    else await writeFile(staged, text, 'utf8');
    signal?.throwIfAborted();
    await link(staged, destination);
  } catch (error) {
    if (error.code === 'EEXIST') throw conflict([destination]);
    if (['ENOTSUP','EOPNOTSUPP','EPERM'].includes(error.code))
      throw new Error('当前目录不支持安全写入，请先导出到本机可写文件夹。');
    throw error;
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
}
