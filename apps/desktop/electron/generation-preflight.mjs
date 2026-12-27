/** 与设置页共用当前平台的模型清单。只在一次批量生成内复用，下次重试重新检测。 */
import {stat} from 'node:fs/promises';
import {SOFA_MODEL, SEPARATOR_MODEL, resolveAsrModel} from '../shared/models.mjs';
import {generationOptions, findVerifiedStems, hashFile} from './generation.mjs';
import {runPython} from './python-runner.mjs';

export function createGenerationPreflight({root, signal, run = runPython}) {
  let catalog;
  return async ({storage, video, options, importedCues, importedInstrumental}) => {
    signal.throwIfAborted();
    const {audio, align, model, vocalLocation} = generationOptions(options);
    if (audio === 'imported') {
      if (!importedInstrumental?.path) throw new Error('请先导入自备伴奏');
      const info = await stat(importedInstrumental.path).catch(() => null);
      if (!info?.isFile() || !info.size) throw new Error('找不到可用的自备伴奏，请重新导入或选择保留原声');
      if (Math.abs((importedInstrumental.durationUs || 0) - video.metadata.durationUs) > 50000)
        throw new Error('自备伴奏与视频时长不一致，请重新导入或选择保留原声');
      if (importedInstrumental.sha256 && await hashFile(importedInstrumental.path,signal) !== importedInstrumental.sha256)
        throw new Error('自备伴奏文件已变化，请重新导入或选择保留原声');
    }
    const required = [];
    if (audio === 'separate') required.push({id: SEPARATOR_MODEL, name: '本地人声分离'});
    if (options.moraAlignment && (align || importedCues)) required.push({id:SOFA_MODEL,name:'SOFA 日语歌声'});
    if (align && !importedCues) required.push({id: model, name: resolveAsrModel(model).name});
    // Location is optional. Report a missing Whisper before a long job,
    // without adding it to the download list or blocking import fallback.
    const locate = vocalLocation && importedCues?.some(c=>!c.words);
    if ((required.length || locate) && !catalog) {
      const result = await run(root, 'manage_models.py', ['list'], signal);
      const {models} = JSON.parse(result);
      if (!Array.isArray(models)) throw new Error('无法读取本地模型状态，请重新检查');
      catalog = models;
    }
    const missing = [];
    let reuseStems = false;
    for (const item of required) {
      if (catalog.some(entry => entry.id === item.id && entry.installed === true)) continue;
      if (item.id === SEPARATOR_MODEL && await findVerifiedStems({root, storage, video, signal})) {
        reuseStems = true;
        continue;
      }
      missing.push(item);
    }
    signal.throwIfAborted();
    const message = missing.length
      ? '缺少模型：' + missing.map(item => item.name).join('、') + '。请前往「模型设置」下载并安装，或调整生成选项。'
      : '';
    return {required, missing, message, reuseStems, useImportedTiming: Boolean(importedCues),
      ...(importedCues?.some(c=>!c.words) ? {canLocateVocals:true} : {}),
      ...(locate ? {locationModel:{name:resolveAsrModel(model).name,
        installed:catalog.some(entry=>entry.id===model && entry.installed===true)}} : {}),
      ...(importedCues?.some(c=>c.lrc && !c.words) ? {canRefineLrc:true} : {})};
  };
}

/** 听写和单句校准只使用指定的 ASR 模型。 */
export async function requireAsrModel({root, signal, model, run}) {
  const {missing} = await createGenerationPreflight({root, signal, run})({
    options: {align: true, audio: 'original', model},
  });
  if (missing.length) throw new Error('请先在「模型设置」下载并安装 ' + missing[0].name);
}
