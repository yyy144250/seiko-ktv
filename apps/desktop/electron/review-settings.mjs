/** CLI and MCP share the same field definitions and patch validation. */
import {FONT_SIZE, linkedRubySize, FRAME_PRESETS, normalizeStyle, outputFrame} from '../shared/style.mjs';
import {DEFAULT_LEAD_IN_MS, DEFAULT_HOLD_MS, DEFAULT_FILL_LEAD_MS, displayRanges} from '../shared/timing.mjs';
import {countdownState, effectiveFillLeadMs, subtitleWindows} from '../shared/karaoke.mjs';
import {fillPlan} from '../shared/karaoke-fill.mjs';
import {validateReview} from './review.mjs';

const choice = (description, values) => ({type:'string', enum:values, description});
const integer = (description, minimum, maximum) => ({type:'integer', minimum, maximum, description});
const flag = description => ({type:'boolean', description});
const color = description => ({type:'string', pattern:'^#[a-fA-F0-9]{6}([a-fA-F0-9]{2})?$', description});
const fields = properties => ({type:'object', properties, minProperties:1, additionalProperties:false});
const frameSize = {...integer('自定义画幅的偶数像素值',480,3840), multipleOf:2};

export const settingsSchema = fields({
  leadInMs: {...integer('提前显示的毫秒数，受上一句结束时间限制，不移动填色起点',0,1500), default:DEFAULT_LEAD_IN_MS},
  fillLeadMs: {...integer('变色时机，单位毫秒。负值延后，正值提前，0 同步。只平移高亮，受本组可见时段限制',-200,200),multipleOf:10,default:DEFAULT_FILL_LEAD_MS},
  holdMs: {...integer('整组唱完后最多停留的毫秒数，下一组出现即切换，0 表示立即收起',0,1500), default:DEFAULT_HOLD_MS},
  layout: choice('左右双句或单句居中。双句仍尊重段落、间奏和 pairWithNext', ['pair','single']),
  mode: choice('汉字上方注音或括号注音', ['ruby','parentheses']),
  audio: choice('导出音轨。伴奏须已生成或导入，与当前试听音轨独立', ['original','instrumental']),
  moraMode: choice('guarded 按稳定起点校正，direct 直接用 SOFA。所选结果缺失时按词时间或读音估算',['guarded','direct']),
  moraEnabled: flag('启用已计算的精细音拍。缺少音拍时继续用词时间或估算'),
  karaoke: flag('按演唱时间渐进变色'),
  countdown: flag('仅在开场前奏至少 2 秒时显示 2 到 4 个圆点'),
  showRomaji: flag('显示罗马字，优先使用逐句 romaji 覆盖'),
  showTranslation: flag('显示已有 translation 译文，不自动翻译'),
  showChorus: flag('显示已有 chorus 合唱行'),
  style: fields({
    frame: choice('成片画幅，source 跟随原片，custom 使用自定义宽高。与大屏预览无关', FRAME_PRESETS.map(f=>f.id)),
    frameWidth: frameSize, frameHeight: frameSize,
    position: choice('字幕位置', ['top','middle','bottom']),
    fontSizePx: integer('基准正文字号。单改时按桌面比例联动注音字号',FONT_SIZE.min,FONT_SIZE.max),
    rubySizePx: integer('基准注音字号',14,FONT_SIZE.rubyMax),
    safeMarginYPx: integer('基准上下安全边距',24,240),
    textColor: color('正文颜色 #RRGGBB 或 #RRGGBBAA'),
    rubyColor: color('注音颜色 #RRGGBB 或 #RRGGBBAA'),
    outlineColor: color('描边颜色 #RRGGBB 或 #RRGGBBAA'),
  }),
});

export const previewGuide = '大屏预览（T）、全屏（聚焦播放器后按 F）、循环、试听音轨和音量只在窗口内生效。不要用画幅模拟大屏。字幕提前、变色时机和停留影响预览、ASS 和 MP4，SRT 保留演唱时间。';

function validatePatch(value, schema, name='patch') {
  if (schema.type==='object') {
    if (!value || typeof value!=='object' || Array.isArray(value) || !Object.keys(value).length)
      throw new Error(name+' 必须是非空对象');
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties,key)) throw new Error('不支持的设置 '+name+'.'+key);
      validatePatch(v,schema.properties[key],name+'.'+key);
    }
    return;
  }
  if (schema.type==='integer') {
    if (!Number.isInteger(value) || value<schema.minimum || value>schema.maximum || value%(schema.multipleOf||1)!==0)
      throw new Error(name+' 须为 '+schema.minimum+'–'+schema.maximum+' 的整数'+(schema.multipleOf?'，步长 '+schema.multipleOf:''));
  } else if (typeof value!==schema.type || (schema.enum && !schema.enum.includes(value)) ||
             (schema.pattern && !new RegExp(schema.pattern).test(value))) {
    throw new Error(name+' 设置无效，'+schema.description);
  }
}

export function patchSettings(state, {generationId, revision, patch}) {
  const previous=state.review;
  if (!previous || generationId!==previous.generationId || revision!==previous.revision)
    throw new Error('校对稿或版本不匹配，请重新读取设置并提供 generationId 和 revision');
  validatePatch(patch,settingsSchema);
  const style={...previous.style,...patch.style};
  if (patch.style?.fontSizePx!==undefined && patch.style.rubySizePx===undefined)
    style.rubySizePx=linkedRubySize(style.fontSizePx);
  if (style.frame!=='custom' && (patch.style?.frameWidth!==undefined || patch.style?.frameHeight!==undefined))
    throw new Error('指定宽高时请选择 custom 画幅');
  const checked=validateReview(state,{...previous,...patch,style});
  // The full editor also normalizes old line records. A settings patch must
  // never rewrite those records, including locks, word times and confirmations.
  return {...checked,lines:previous.lines};
}

export function describeSettings(review, generation, video) {
  const style=normalizeStyle(review.style);
  const settings=Object.fromEntries(Object.keys(settingsSchema.properties).map(key=>[key,review[key]]));
  settings.style=Object.fromEntries(Object.keys(settingsSchema.properties.style.properties).map(key=>[key,style[key]]));
  const {width,height,displayWidth,displayHeight}=video.metadata;
  return {generationId:review.generationId, revision:review.revision, settings,
    framePixels:outputFrame(style,displayWidth||width,displayHeight||height),
    availableAudio:generation.artifacts.some(a=>a.name==='instrumental.wav')?['original','instrumental']:['original'],
    previewGuide};
}

export function previewAt(review, durationUs, atMs) {
  if (!Number.isSafeInteger(atMs) || atMs<0 || atMs*1000>durationUs) throw new Error('atMs 须为视频范围内的整数毫秒');
  const {lines,layout,countdown,leadInMs,holdMs}=review;
  const position=atMs*1000;
  const ranges=displayRanges(lines,leadInMs);
  const shown=subtitleWindows(lines,ranges,layout,countdown,{holdMs,durationUs})
    .find(w=>position>=w.appearUs && position<w.untilUs);
  return {generationId:review.generationId,revision:review.revision,atMs,
    countdown:countdownState(lines,position,countdown,layout),
    visible:(shown?.indexes??[]).map(i=>{
      const {id,surface,startUs,endUs,readings}=lines[i];
      const phase=startUs==null||endUs==null?'untimed':position<startUs?'upcoming':position<endUs?'singing':'finished';
      const fillSource = review.karaoke===false ? 'off' : fillPlan(lines[i],review.moraEnabled!==false,review.moraMode).source;
      const fillLeadMs = fillSource==='off' ? 0 : effectiveFillLeadMs(lines[i],shown,review.fillLeadMs);
      return {line:i+1,id,surface,readings,startUs,endUs,phase,fillSource,fillLeadMs};
    })};
}
