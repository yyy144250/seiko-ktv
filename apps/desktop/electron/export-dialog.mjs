import path from 'node:path';
import {checkExportPaths} from './export-files.mjs';

// 系统对话框只知道用户选中的那一个文件，必须再检查同名字幕和布局文件。
export async function chooseExportPath(dialog, window, defaultPath, kind, filters, signal) {
  const extension = '.' + filters[0].extensions[0];
  for (;;) {
    const selection = await dialog.showSaveDialog(window, {defaultPath, filters});
    if (selection.canceled || !selection.filePath) return null;
    signal?.throwIfAborted();
    const file = selection.filePath.toLowerCase().endsWith(extension)
      ? selection.filePath : selection.filePath + extension;
    try {
      await checkExportPaths(file, kind);
      return file;
    } catch (error) {
      if (error.code !== 'OUTPUT_EXISTS') throw error;
      const answer = await dialog.showMessageBox(window, {
        type:'warning', message:'已有文件将保留', detail:error.message,
        buttons:['另选名称','取消导出'], defaultId:0, cancelId:1,
      });
      if (answer.response !== 0) return null;
      const {dir, name} = path.parse(file);
      defaultPath = path.join(dir, name + '-副本' + extension);
    }
  }
}
