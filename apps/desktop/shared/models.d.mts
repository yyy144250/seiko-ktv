export const ASR_MODELS: {id: string; name: string; aliases: string[]}[];
export const DEFAULT_ASR_MODEL: string;
export const SEPARATOR_MODEL: string;
export function resolveAsrModel(modelId: string): {id: string; name: string; aliases: string[]} | null;
export function isAsrModel(modelId: string): boolean;
export function canonicalAsrModel(modelId: string): string | null;
