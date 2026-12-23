/**
 * 本文件是桌面 UI 的 Vite 构建配置，不是 Electron 主进程逻辑。
 *
 * 在应用中的位置：
 * - 开发或打包前，Vite 把前端源码打到 apps/desktop/ui/；
 * - main.mjs 用 file URL 加载 ui/index.html，因此产物必须是相对路径资源。
 *
 * 给 Go/Node 读者的概念：
 * - Vite 是前端打包器，角色类似把静态站点编译进一个输出目录。
 * - base: './' 让 JS/CSS 用相对路径引用。Electron 用 file:// 打开页面，若写成绝对路径 /assets/... 会找不到文件。
 * - define 在编译期把 __APP_VERSION__ 替换成 package.json 里的版本字符串，UI 可直接显示。
 * - outDir: 'ui' 对应主进程里的 ../ui/index.html。
 */

import { defineConfig } from 'vite';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
// 构建时同步读版本号；这是配置文件，不是运行中的窗口进程。
const version=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version;
// 预览字幕要加载仓库里成片使用的同一份 Noto 字体，路径在 apps/desktop 之外。
const repo=fileURLToPath(new URL('../..', import.meta.url));
export default defineConfig({base: './', define:{__APP_VERSION__:JSON.stringify(version)}, server:{fs:{allow:[repo]}}, build: {outDir: 'ui'}});
