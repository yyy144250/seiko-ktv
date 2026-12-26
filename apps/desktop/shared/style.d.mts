export const FONT_SIZE: {min:number;max:number;rubyMax:number};
export function linkedRubySize(size:number):number;
export const BUNDLED_FONT: {id: string; name: string};
export const DEFAULT_STYLE: {
  fontFamily: string; fontSizePx: number; rubySizePx: number;
  textColor: string; rubyColor: string; outlineColor: string; sungColor: string;
  safeMarginYPx: number; position: 'top' | 'middle' | 'bottom';
  frame: string; frameWidth: number; frameHeight: number;
};
export const FRAME_PRESETS: {id: string; label: string; width?: number; height?: number}[];
export function rgbaColor(value: unknown, fallback: string): string;
export function cssColor(value: unknown): string;
export function normalizeStyle(value: unknown): typeof DEFAULT_STYLE;
export function evenFrame(value: unknown, fallback: number): number;
export function outputFrame(style: unknown, sourceWidth?: number, sourceHeight?: number): {width: number; height: number};
export function letterbox(frameWidth: number, frameHeight: number, videoWidth: number, videoHeight: number): {left: number; top: number; width: number; height: number};
export function styleMissing(review?: {style?: unknown} | null): boolean;
