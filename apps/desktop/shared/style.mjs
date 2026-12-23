/**
 * 校对/导出共用的字幕样式默认值与校验。
 * 字号、边距按 1080p 画布计；导出时再按视频高度缩放。
 * 字体锁定捆绑的 Noto Sans CJK JP，与引擎 SHA 检查一致。
 */

export const BUNDLED_FONT = {id: 'noto-sans-cjk-jp', name: 'Noto Sans CJK JP（内置）'};

export const DEFAULT_STYLE = {
  fontFamily: BUNDLED_FONT.id,
  fontSizePx: 56,
  rubySizePx: 26,
  textColor: '#FFFFFFFF',
  rubyColor: '#FFFFFFFF',
  outlineColor: '#000000FF',
  sungColor: '#FFD950FF',
  safeMarginYPx: 72,
  position: 'bottom',
};

const COLOR = /^#[A-Fa-f0-9]{8}$/;
const POSITIONS = new Set(['top', 'middle', 'bottom']);

/** 把 UI 的 #RRGGBB 收成契约用的 #RRGGBBAA。已是 8 位则原样返回。 */
export function rgbaColor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  if (COLOR.test(text)) return text.toUpperCase();
  if (/^#[A-Fa-f0-9]{6}$/.test(text)) return (text + 'FF').toUpperCase();
  return fallback;
}

/** #RRGGBBAA → CSS #RRGGBB，忽略 alpha。 */
export function cssColor(value) {
  const color = rgbaColor(value, '#FFFFFFFF');
  return color.slice(0, 7);
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/**
 * 规范化校对稿上的 style。缺字段补默认值；非法颜色回落到默认。
 * 失败：无。调用方用返回值覆盖 review.style。
 */
export function normalizeStyle(value) {
  const input = value && typeof value === 'object' ? value : {};
  const fontSizePx = clampNumber(input.fontSizePx, 28, 96, DEFAULT_STYLE.fontSizePx);
  const rubySizePx = clampNumber(input.rubySizePx, 14, 56, Math.round(fontSizePx * 26 / 56));
  return {
    fontFamily: BUNDLED_FONT.id,
    fontSizePx,
    rubySizePx,
    textColor: rgbaColor(input.textColor, DEFAULT_STYLE.textColor),
    rubyColor: rgbaColor(input.rubyColor, DEFAULT_STYLE.rubyColor),
    outlineColor: rgbaColor(input.outlineColor, DEFAULT_STYLE.outlineColor),
    sungColor: rgbaColor(input.sungColor, DEFAULT_STYLE.sungColor),
    safeMarginYPx: clampNumber(input.safeMarginYPx, 24, 240, DEFAULT_STYLE.safeMarginYPx),
    position: POSITIONS.has(input.position) ? input.position : DEFAULT_STYLE.position,
  };
}

/** 旧校对稿缺 style 时需要迁移。 */
export function styleMissing(review) {
  return !review?.style || typeof review.style !== 'object';
}
