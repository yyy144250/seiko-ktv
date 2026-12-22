export function fileManagerName(platform = 'darwin') {
  return platform === 'win32' ? '文件资源管理器' : 'Finder';
}

export function trashName(platform = 'darwin') {
  return platform === 'win32' ? '回收站' : '废纸篓';
}
