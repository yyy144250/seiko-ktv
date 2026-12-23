export const BUNDLED_FONT: {id: string; name: string};
export const DEFAULT_STYLE: {
  fontFamily: string; fontSizePx: number; rubySizePx: number;
  textColor: string; rubyColor: string; outlineColor: string; sungColor: string;
  safeMarginYPx: number; position: 'top' | 'middle' | 'bottom';
};
export function rgbaColor(value: unknown, fallback: string): string;
export function cssColor(value: unknown): string;
export function normalizeStyle(value: unknown): typeof DEFAULT_STYLE;
export function styleMissing(review?: {style?: unknown} | null): boolean;
