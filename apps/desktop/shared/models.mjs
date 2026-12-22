export const ASR_MODELS = [
  {id: 'whisper-large-v3-turbo', name: 'Whisper large-v3-turbo', aliases: ['mlx-community/whisper-large-v3-turbo', 'mobiuslabsgmbh/faster-whisper-large-v3-turbo']},
  {id: 'whisper-large-v3', name: 'Whisper large-v3', aliases: ['mlx-community/whisper-large-v3-mlx', 'Systran/faster-whisper-large-v3']},
];
export const DEFAULT_ASR_MODEL = ASR_MODELS[0].id;
export const SEPARATOR_MODEL = 'UVR-MDX-NET-Inst_HQ_3.onnx';

export function resolveAsrModel(modelId) {
  return ASR_MODELS.find(model => model.id === modelId || model.aliases.includes(modelId)) || null;
}
export function isAsrModel(modelId) {
  return Boolean(resolveAsrModel(modelId));
}
export function canonicalAsrModel(modelId) {
  return resolveAsrModel(modelId)?.id || null;
}
