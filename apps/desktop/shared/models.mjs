/**
 * 本地 ASR / 人声分离模型目录。渲染进程和主进程共用。
 * 本模块是纯数据与查找函数，不访问 `window.kana`，也不持有 React state。
 */

/** 支持的 Whisper 模型。`aliases` 兼容不同发行渠道的模型 id。 */
export const ASR_MODELS = [
  {id: 'whisper-large-v3-turbo', name: 'Whisper large-v3-turbo', aliases: ['mlx-community/whisper-large-v3-turbo', 'mobiuslabsgmbh/faster-whisper-large-v3-turbo']},
  {id: 'whisper-large-v3', name: 'Whisper large-v3', aliases: ['mlx-community/whisper-large-v3-mlx', 'Systran/faster-whisper-large-v3']},
];
/** 默认对齐 / 听写模型：列表第一项。 */
export const DEFAULT_ASR_MODEL = ASR_MODELS[0].id;
/** 人声分离使用的 ONNX 模型文件名。 */
export const SOFA_MODEL = 'akm_ja_v001';
export const SEPARATOR_MODEL = 'UVR-MDX-NET-Inst_HQ_3.onnx';

/** 按规范 id 或别名查找 ASR 模型；找不到返回 `null`。 */
export function resolveAsrModel(modelId) {
  return ASR_MODELS.find(model => model.id === modelId || model.aliases.includes(modelId)) || null;
}
/** 判断给定 id 是否为已知 ASR 模型（含别名）。 */
export function isAsrModel(modelId) {
  return Boolean(resolveAsrModel(modelId));
}
/** 把别名归一成规范 id；未知模型返回 `null`。 */
export function canonicalAsrModel(modelId) {
  return resolveAsrModel(modelId)?.id || null;
}
