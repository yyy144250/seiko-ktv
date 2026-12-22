/**
 * 按操作系统返回文件管理器 / 回收站的本地化名称。
 * 主进程和 preload 可用；渲染进程通常直接读 `window.kana.fileManager`。
 * 本模块不访问 `window.kana`，也不涉及 React。
 */

/** Windows 返回「文件资源管理器」，其余平台返回 Finder。 */
export function fileManagerName(platform = 'darwin') {
  return platform === 'win32' ? '文件资源管理器' : 'Finder';
}

/** Windows 返回「回收站」，其余平台返回「废纸篓」。 */
export function trashName(platform = 'darwin') {
  return platform === 'win32' ? '回收站' : '废纸篓';
}
