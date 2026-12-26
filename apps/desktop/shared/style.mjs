/**
 * 校对/导出共用的字幕样式默认值与校验。
 * 字号、边距按 1080p 画布计；导出时再按成片画面缩放。
 * `frame` 默认跟随原视频；选定尺寸后原画面等比放入并留边。
 * 字体锁定捆绑的 Noto Sans CJK JP，与引擎 SHA 检查一致。
 */

export const BUNDLED_FONT = {id: 'noto-sans-cjk-jp', name: 'Noto Sans CJK JP（内置）'};

export const FONT_SIZE = {min:48, max:144, rubyMax:72};
export function linkedRubySize(size) {
  return Math.max(14, Math.min(FONT_SIZE.rubyMax, Math.round(size * 26 / 56)));
}

export const DEFAULT_STYLE = {
  fontFamily: BUNDLED_FONT.id,
  fontSizePx: 80,
  rubySizePx: linkedRubySize(80),
  textColor: '#FFFFFFFF',
  rubyColor: '#FFFFFFFF',
  outlineColor: '#000000FF',
  sungColor: '#FFD950FF',
  safeMarginYPx: 72,
  position: 'bottom',
  frame: 'source',
  frameWidth: 1920,
  frameHeight: 1080,
};

/** 成片画面尺寸。`source` 使用原视频宽高；其余是固定像素，画面不拉伸。 */
export const FRAME_PRESETS = [
  {id: 'source', label: '跟随原视频'},
  {id: '1920x1080', label: '1920 × 1080 · 16:9', width: 1920, height: 1080},
  {id: '1280x720', label: '1280 × 720 · 16:9', width: 1280, height: 720},
  {id: '1080x1920', label: '1080 × 1920 · 9:16', width: 1080, height: 1920},
  {id: '1080x1080', label: '1080 × 1080 · 1:1', width: 1080, height: 1080},
  {id: '1440x1080', label: '1440 × 1080 · 4:3', width: 1440, height: 1080},
  {id: 'custom', label: '自定义宽高'},
];

const COLOR = /^#[A-Fa-f0-9]{8}$/;
const POSITIONS = new Set(['top', 'middle', 'bottom']);
const FRAMES = new Set(FRAME_PRESETS.map(item => item.id));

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
  // Preserve existing 28–47 px projects until the user moves the slider.
  const fontSizePx = clampNumber(input.fontSizePx, 28, FONT_SIZE.max, DEFAULT_STYLE.fontSizePx);
  const rubySizePx = clampNumber(input.rubySizePx, 14, FONT_SIZE.rubyMax, linkedRubySize(fontSizePx));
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
    frame: FRAMES.has(input.frame) ? input.frame : DEFAULT_STYLE.frame,
    frameWidth: evenFrame(input.frameWidth, DEFAULT_STYLE.frameWidth),
    frameHeight: evenFrame(input.frameHeight, DEFAULT_STYLE.frameHeight),
  };
}

/** 自定义宽高收成 480–3840 的偶数像素，保证 yuv420 能编码。 */
export function evenFrame(value, fallback) {
  const number = Math.round(Number(value));
  if (!Number.isFinite(number)) return fallback;
  const even = number - (number % 2);
  return Math.min(3840, Math.max(480, even));
}

/**
 * 成片画面像素。`source` 用原视频宽高；预设和自定义用选定尺寸。
 * 原视频由导出滤镜等比放进这块画面，空余留边。
 */
export function outputFrame(style, sourceWidth, sourceHeight) {
  const normalized = normalizeStyle(style);
  const width = Math.max(2, Math.round(Number(sourceWidth) || DEFAULT_STYLE.frameWidth));
  const height = Math.max(2, Math.round(Number(sourceHeight) || DEFAULT_STYLE.frameHeight));
  if (normalized.frame === 'custom') return {width: normalized.frameWidth, height: normalized.frameHeight};
  const preset = FRAME_PRESETS.find(item => item.id === normalized.frame);
  if (preset && preset.width && preset.height) return {width: preset.width, height: preset.height};
  return {width, height};
}

/** 原视频在成片画面里的百分比位置，和 ffmpeg 的等比缩放加居中留边一致。 */
export function letterbox(frameWidth, frameHeight, videoWidth, videoHeight) {
  if (!frameWidth || !frameHeight || !videoWidth || !videoHeight) return {left: 0, top: 0, width: 100, height: 100};
  const scale = Math.min(frameWidth / videoWidth, frameHeight / videoHeight);
  const width = videoWidth * scale / frameWidth * 100;
  const height = videoHeight * scale / frameHeight * 100;
  return {left: (100 - width) / 2, top: (100 - height) / 2, width, height};
}

/** 旧校对稿缺 style 时需要迁移。 */
export function styleMissing(review) {
  return !review?.style || typeof review.style !== 'object';
}
