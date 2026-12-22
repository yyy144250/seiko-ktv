/**
 * `platform.mjs` 的 TypeScript 声明。`platform` 缺省按 darwin 处理。
 * 本文件不调用 `window.kana`。
 */

export function fileManagerName(platform?: string): string;
export function trashName(platform?: string): string;
