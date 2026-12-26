/**
 * `models.mjs` 的 TypeScript 声明。供渲染进程按 ESM 导入时获得类型。
 * 实现见同名 `.mjs`；本文件不调用 `window.kana`。
 */

export const ASR_MODELS: {id: string; name: string; aliases: string[]}[];
export const DEFAULT_ASR_MODEL: string;
export const SOFA_MODEL: string;
export const SEPARATOR_MODEL: string;
export function resolveAsrModel(modelId: string): {id: string; name: string; aliases: string[]} | null;
export function isAsrModel(modelId: string): boolean;
export function canonicalAsrModel(modelId: string): string | null;
