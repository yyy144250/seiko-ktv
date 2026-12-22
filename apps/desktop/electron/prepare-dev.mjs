/**
 * 本文件只在 macOS 开发态运行：把本地 Electron.app 的显示名改成 seiko。
 *
 * 在应用中的位置：
 * - 开发启动脚本会先执行本文件，再拉起 Electron；打包后的 .app 自带正确 Info.plist，不走这里。
 * - 不改显示名的话，Dock / 菜单栏会显示默认的「Electron」，和正式包不一致。
 *
 * 给 Go/Node 读者的概念：
 * - Electron 开发时实际跑的是 node_modules/electron/dist/Electron.app，不是你自己打的包。
 * - macOS 应用名写在 Contents/Info.plist 里。PlistBuddy 是系统自带的 plist 编辑工具。
 * - execFileSync 同步执行外部命令，类似 Go 的 exec.Command(...).Run()，失败会抛错。
 * - 这里用 try Set / catch Add：键已存在就改，不存在就新增。失败被吞掉是因为不同 Electron
 *   版本的 plist 键可能略有差异，开发启动不应因此中断。
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// import.meta.url 是当前模块的 file URL；fileURLToPath 转成文件系统路径。
// ESM 没有 CommonJS 的 __dirname，这是 Node 里的标准替代写法。
const here = path.dirname(fileURLToPath(import.meta.url));
const plist = path.join(here, '../node_modules/electron/dist/Electron.app/Contents/Info.plist');
if (process.platform === 'darwin' && existsSync(plist)) {
  for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
    try { execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} seiko`, plist]); }
    catch { execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string seiko`, plist]); }
  }
}
