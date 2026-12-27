/**
 * 校对页与导出页。校对页播放 MV、编辑逐句正文/时间/注音，并预览 karaoke 填色、
 * 左右双句 pair layout 和倒计时圆点。
 *
 * 本文件不直接调用 `window.kana` 的保存/导出接口；这些由父组件 `App` 通过
 * `onSave`/`onExport`/`onRefine` 完成。导出页只读 `window.kana?.fileManager`
 * 显示本机文件管理器名称。媒体 URL 来自 `kana.reviewMedia`。
 *
 * React：大量 `useState` 保存选中句、播放位置、试听音轨、撤销栈和注音选区；
 * `useEffect` 同步 video/audio、循环本句、键盘快捷键和画面加载超时。
 */
import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {ReadingEvidence} from './ReadingEvidence';
import {PreviewPlayer} from './PreviewPlayer';
import {applyReadingChoice,canBatchAdopt,readingStatus,type ReadingChoice} from '../shared/reading-edits.mjs';
import type {Workspace,GeneratedLine,LayoutPreview,Review,ReviewLine,ReviewMedia,TimingProposal,ReadingReport,ReadingSummary,MoraReport} from './types';
import {DEFAULT_FILL_LEAD_MS,displayRanges,fillLeadMs,holdMs,leadInMs,timingHint} from '../shared/timing.mjs';
import {countdownEligible,countdownOn,countdownState,effectiveFillLeadMs,karaokeOn,pairsWithNext,stageLayout,subtitleWindows,type SubtitleWindow} from '../shared/karaoke.mjs';
import {applyTimingProposal,confirmationLabel,editLine,fixedTime,previewVocalLocations} from '../shared/review-anchors.mjs';
import {deleteLine,splitLine,mergeLine} from '../shared/review-edit.mjs';
import {curveProgress,fillPlan,fillProgress,moraCurves} from '../shared/karaoke-fill.mjs';
import {FONT_SIZE,linkedRubySize,cssColor,normalizeStyle,outputFrame,FRAME_PRESETS,BUNDLED_FONT} from '../shared/style.mjs';
import {lineRomaji} from '../shared/romaji.mjs';
import {issueLabel} from '../shared/lyric-compare.mjs';
import {WaveformTimeline} from './WaveformTimeline';

function fillTimingLabel(ms:number) {
  if(!ms)return '同步变色';
  return (ms<0?'延后 ':'提前 ')+Math.abs(ms)+' 毫秒';
}

/** 导出页用的画面样式摘要。 */
function styleSummary(review:Review) {
  return [
    stageLayout(review)==='pair'?'左右双句':'单句居中',
    review.mode==='ruby'?'汉字上方平假名':'括号平假名',
    karaokeOn(review)?'变色时机 · '+fillTimingLabel(fillLeadMs(review.fillLeadMs)):'不变色',
    countdownOn(review)?'倒计时圆点':'无倒计时',
    leadInMs(review.leadInMs)===0?'字幕不提前':`字幕提前 ${leadInMs(review.leadInMs)/1000} 秒`,
    holdMs(review.holdMs)===0?'唱完即收':`唱完停留 ${holdMs(review.holdMs)/1000} 秒`,
    `${normalizeStyle(review.style).fontSizePx}px`,
    normalizeStyle(review.style).position==='top'?'靠上':normalizeStyle(review.style).position==='middle'?'居中':'靠下',
    FRAME_PRESETS.find(item=>item.id===normalizeStyle(review.style).frame)?.label||'跟随原视频',
  ].join(' · ');
}

/**
 * karaoke 填色：把一句拆成注音组，再按播放进度从左到右裁剪高亮层。
 * `clipPath` 的 remaining 是尚未唱到的右侧百分比。
 */
function SingingLine({line,mode,position,enabled,moraMode}:{enabled:boolean;moraMode:Review['moraMode'];line:ReviewLine;mode:Review['mode'];position:number}) {
  const {groups,windows}=useMemo(()=>fillPlan(line,enabled,moraMode),[line,enabled,moraMode]);
  return <>{groups.map(({text,reading},i)=>{
    const group={...line,surface:text,readings:reading?[{start:0,end:Array.from(text).length,reading}]:[]};
    const remaining=100*(1-fillProgress(windows[i],position*1e6));
    return <span className="sing-group" key={i}><LyricRuby line={group} mode={mode}/>
      <span aria-hidden="true" style={{clipPath:'inset(-100% '+remaining+'% -20% 0)'}}><LyricRuby line={group} mode={mode}/></span>
    </span>;
  })}</>;
}

/** 画面设置条：pair/single、注音样式、karaoke、倒计时、提前量、试听音轨和音量。 */
// CLI/MCP can save any valid millisecond value between the presets.
function delayOptions(presets:number[], current:number) {
  return presets.includes(current) ? presets : [...presets,current].sort((a,b)=>a-b);
}

function StageControl({review,disabled,onChange,listen,media,volume,muted,position,videoWidth,videoHeight,onListen,onVolume,onMuted}:{
  review:Review;disabled:boolean;onChange:(review:Review)=>void;
  listen:'original'|'instrumental'|'vocals';media:ReviewMedia|null;volume:number;muted:boolean;position:number;
  videoWidth?:number;videoHeight?:number;
  onListen:(value:'original'|'instrumental'|'vocals')=>void;onVolume:(value:number)=>void;onMuted:(value:boolean)=>void;
}) {
  const layout=stageLayout(review);
  const translations=useMemo(()=>review.lines.filter(l=>l.translation?.trim()).length,[review.lines]);
  const style=normalizeStyle(review.style);
  const frame=outputFrame(style, videoWidth, videoHeight);
  const lead=leadInMs(review.leadInMs), hold=holdMs(review.holdMs), fill=fillLeadMs(review.fillLeadMs);
  function setFrame(id:string){
    const next={...style, frame:id};
    if(id==='custom' && style.frame!=='custom'){
      next.frameWidth=frame.width; next.frameHeight=frame.height;
    }
    onChange({...review, style:next});
  }
  return <section className="stage-bar" aria-label="画面设置">
    <div className="stage-bar-head"><strong>画面设置</strong><span>改完直接看上方画面</span></div>
    <div className="stage-grid">
      <div><span className="label">字幕排列</span><div className="seg" role="group" aria-label="字幕排列">
        <button type="button" className={layout==='pair'?'on':''} disabled={disabled} aria-pressed={layout==='pair'} onClick={()=>onChange({...review,layout:'pair'})}>左右双句</button>
        <button type="button" className={layout==='single'?'on':''} disabled={disabled} aria-pressed={layout==='single'} onClick={()=>onChange({...review,layout:'single'})}>单句居中</button>
      </div></div>
      <div><span className="label">注音样式</span><div className="seg" role="group" aria-label="注音样式">
        <button type="button" className={review.mode==='ruby'?'on':''} disabled={disabled} aria-pressed={review.mode==='ruby'} onClick={()=>onChange({...review,mode:'ruby'})}>上方平假名</button>
        <button type="button" className={review.mode==='parentheses'?'on':''} disabled={disabled} aria-pressed={review.mode==='parentheses'} onClick={()=>onChange({...review,mode:'parentheses'})}>括号平假名</button>
      </div></div>
    </div>
    <div className="stage-toggles">
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={karaokeOn(review)} onChange={e=>onChange({...review,karaoke:e.target.checked})}/>渐进变色</label>
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={countdownOn(review)} onChange={e=>onChange({...review,countdown:e.target.checked})}/>开场倒计时</label>
    </div>
    <div className="stage-grid">
      <label className="stage-field">字幕提前<select id="subtitle-lead-in" disabled={disabled} value={lead} onChange={e=>onChange({...review,leadInMs:Number(e.target.value)})}>
        {delayOptions([0,100,200,300,400,500,800,1000,1500],lead).map(ms=><option key={ms} value={ms}>{ms===0?'不提前':`提前 ${ms/1000} 秒`}{ms===300?'（默认）':''}</option>)}
      </select></label>
      <label className="stage-field">变色时机<select id="fill-lead" disabled={disabled||!karaokeOn(review)} value={fill} onChange={e=>onChange({...review,fillLeadMs:Number(e.target.value)})}>
        {delayOptions([-200,-150,-100,-50,0,50,100,150,200],fill).map(ms=><option key={ms} value={ms}>{fillTimingLabel(ms)}{ms===DEFAULT_FILL_LEAD_MS?'（默认）':''}</option>)}
      </select></label>
      <label className="stage-field">唱完停留<select id="subtitle-hold" disabled={disabled} value={hold} onChange={e=>onChange({...review,holdMs:Number(e.target.value)})}>
        {delayOptions([0,200,400,600,800,1000,1200,1500],hold).map(ms=><option key={ms} value={ms}>{ms===0?'不延长':ms/1000+' 秒'+(ms===600?'（默认）':'')}</option>)}
      </select></label>
      <label className="stage-field">试听音轨<select id="listen-track" value={listen} onChange={e=>onListen(e.target.value as typeof listen)}>
        <option value="original">原声</option>{media?.instrumental&&<option value="instrumental">伴奏</option>}{media?.vocals&&<option value="vocals">人声</option>}
      </select></label>
    </div>
    <p className="help">高亮抢拍时选「延后」，跟不上歌声时选「提前」。只调整变色，不改字幕出现时间和演唱时间。</p>
    <div className="stage-listen"><label htmlFor="preview-volume">音量</label><input id="preview-volume" type="range" min="0" max="1" step="0.05" value={volume} onChange={e=>onVolume(Number(e.target.value))}/><button type="button" onClick={()=>onMuted(!muted)}>{muted?'开启声音':'静音'}</button><span>{position.toFixed(2)} 秒</span></div>
    <div className="stage-grid">
      <label className="stage-field">正文字号 · {style.fontSizePx} px{style.fontSizePx<FONT_SIZE.min?'（旧稿）':''}
        <input type="range" min={FONT_SIZE.min} max={FONT_SIZE.max} value={Math.max(FONT_SIZE.min,style.fontSizePx)} disabled={disabled}
          onChange={e=>{const fontSizePx=Number(e.target.value);onChange({...review,style:{...style,fontSizePx,rubySizePx:linkedRubySize(fontSizePx)}});}}/>
      </label>
      <label className="stage-field">字幕位置<select disabled={disabled} value={normalizeStyle(review.style).position} onChange={e=>onChange({...review,style:{...normalizeStyle(review.style),position:e.target.value as ReviewStylePosition}})}>
        <option value="bottom">靠下</option><option value="middle">居中</option><option value="top">靠上</option>
      </select></label>
      <label className="stage-field">正文颜色<input type="color" disabled={disabled} value={cssColor(normalizeStyle(review.style).textColor)} onChange={e=>onChange({...review,style:{...normalizeStyle(review.style),textColor:e.target.value+'FF'}})}/></label>
      <label className="stage-field">注音颜色<input type="color" disabled={disabled} value={cssColor(normalizeStyle(review.style).rubyColor)} onChange={e=>onChange({...review,style:{...normalizeStyle(review.style),rubyColor:e.target.value+'FF'}})}/></label>
      <label className="stage-field">描边颜色<input type="color" disabled={disabled} value={cssColor(normalizeStyle(review.style).outlineColor)} onChange={e=>onChange({...review,style:{...normalizeStyle(review.style),outlineColor:e.target.value+'FF'}})}/></label>
      <label className="stage-field">下边距<input type="range" min="24" max="240" value={normalizeStyle(review.style).safeMarginYPx} disabled={disabled} onChange={e=>onChange({...review,style:{...normalizeStyle(review.style),safeMarginYPx:Number(e.target.value)}})}/></label>
      <label className="stage-field">画面宽高<select disabled={disabled} value={style.frame} onChange={e=>setFrame(e.target.value)}>
        {FRAME_PRESETS.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label>
      {style.frame==='custom'&&<>
        <label className="stage-field">宽度（像素）<input type="number" min="480" max="3840" step="2" disabled={disabled} value={review.style?.frameWidth??style.frameWidth} onChange={e=>onChange({...review,style:{...style,frame:'custom',frameWidth:Number(e.target.value)}})}/></label>
        <label className="stage-field">高度（像素）<input type="number" min="480" max="3840" step="2" disabled={disabled} value={review.style?.frameHeight??style.frameHeight} onChange={e=>onChange({...review,style:{...style,frame:'custom',frameHeight:Number(e.target.value)}})}/></label>
      </>}
    </div>
    <p className="help">当前成片画面 {frame.width} × {frame.height}。原视频按比例放进这块画面，空余处留边，不会拉伸。保存后预览坐标与导出一致。</p>
    <p className="help">字号按 1080p 换算，注音随正文缩放。使用{BUNDLED_FONT.name}。大字号可能换行，请保存后检查排版。</p>
    <div className="stage-toggles">
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={!!review.showRomaji} onChange={e=>onChange({...review,showRomaji:e.target.checked})}/>显示罗马字</label>
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={!!review.showTranslation} onChange={e=>onChange({...review,showTranslation:e.target.checked})}/>显示译文 · {translations}/{review.lines.length} 句</label>
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={!!review.showChorus} onChange={e=>onChange({...review,showChorus:e.target.checked})}/>显示合唱行</label>
    </div>
    {review.showTranslation&&<p className="help" role="status">
      {translations?'仅显示已填写的译文。':'还没有译文。此开关不会自动翻译。可逐句填写，或在导入时使用原文和译文时间相同的双语 LRC。'}
      <button className="text-button" type="button" disabled={disabled} onClick={()=>document.getElementById('review-translation')?.focus()}>编辑本句译文</button>
    </p>}
    <p className="help">左右双句时左边是上一句、右边偏下一句。倒计时单独占一行，出现时歌词已经在画面上，方便提前准备。前奏至少两秒时，仅在全曲第一句开唱前显示圆点。</p>
  </section>;
}

type ReviewStylePosition = 'top'|'middle'|'bottom';
/** 整个可见区间保留相同的文字节点，播放只改变填色。 */
function LineView({line,mode,karaoke,position,review}:{line:ReviewLine;mode:Review['mode'];karaoke:boolean;position:number;review:Review}) {
  const extra=<>
    {review.showChorus&&line.chorus&&<small className="overlay-extra">{line.chorus}</small>}
    {review.showRomaji&&<small className="overlay-extra">{lineRomaji(line)}</small>}
    {review.showTranslation&&line.translation&&<small className="overlay-extra">{line.translation}</small>}
  </>;
  if(karaoke&&line.startUs!==null&&line.endUs!==null)return <span><SingingLine moraMode={review.moraMode} enabled={review.moraEnabled!==false} line={line} mode={mode} position={position}/>{extra}</span>;
  return <span><LyricRuby line={line} mode={mode}/>{extra}</span>;
}

// 内置 Noto 字体的 hhea 高度为 1448/1000 em。libass 用行高定字号，CSS 用 em。
// 两种预览均相对 video-stage 的实际高度缩放，唱前、填色中和唱后使用同一层文字。
const FONT_HEIGHT=1.448;
function stageSize(size:number, height:number) {
  return (100*size/height/FONT_HEIGHT)+'cqh';
}

function LayoutOverlay({layout,position,review}:{layout:LayoutPreview;position:number;review:Review}) {
  const now=position*1e6, nowCs=position*100, style=normalizeStyle(review.style);
  const x=(px:number)=>(px/layout.width*100)+'%';
  const y=(px:number)=>(px/layout.height*100)+'%';
  const dots=layout.countdowns?.[0];
  const showDots=countdownOn(review)&&dots&&dots.lineId===review.lines[0]?.id&&now>=dots.startUs&&now<dots.endUs;
  const shadow='0 0 0.09em '+cssColor(style.outlineColor)+',0 0 0.16em '+cssColor(style.outlineColor);
  return <div className="layout-overlay" aria-hidden="true">
    {showDots&&Array.from({length:Math.min(dots.dots,Math.ceil((dots.endUs-now)/1e6))},(_,i)=>
      <i className="layout-dot" key={i} style={{left:x(dots.x+i*(2*dots.radius+dots.gap)),top:y(dots.y),
        width:x(2*dots.radius),height:y(2*dots.radius),background:cssColor(style.textColor),
        boxShadow:'0 0 0 '+(dots.border/layout.height*100)+'cqh '+cssColor(style.outlineColor)}}/>)}
    {layout.cues.filter(cue=>now>=cue.visibleStartUs&&now<cue.visibleEndUs).map(cue=>
      cue.runs.map((run,i)=>{
        const fill=!karaokeOn(review)?0:run.fillCurve?curveProgress(run.fillCurve,nowCs):run.fillCs?Math.max(0,Math.min(1,(nowCs-run.fillCs[0])/Math.max(1,run.fillCs[1]-run.fillCs[0]))):0;
        const base=run.kind==='ruby'?style.rubyColor:style.textColor;
        return <span key={cue.lineId+'-'+i} className={'layout-run layout-'+run.kind}
          style={{left:x(run.x),top:y(run.y),fontSize:stageSize(run.size,layout.height),lineHeight:FONT_HEIGHT,
            color:cssColor(fill>=1?style.sungColor:base),textShadow:shadow}}>
          {run.text}{fill>0&&fill<1&&<span className="layout-fill" style={{color:cssColor(style.sungColor),clipPath:'inset(-20% '+100*(1-fill)+'% -20% 0)'}}>{run.text}</span>}
        </span>;
      }))}
  </div>;
}
/**
 * 视频上的字幕层。按 pair layout 决定左右两句或单句；倒计时圆点单独一行，
 * 出现时对应歌词已经显示。
 */
function StagePreview({review,windows,video,engineLayout,sizeBasis}:{video:React.RefObject<HTMLVideoElement|null>;sizeBasis:number;review:Review;windows:SubtitleWindow[];engineLayout?:LayoutPreview|null}) {
  // 逐帧刷新字幕层，避免让整个编辑器和波形跟着每帧重绘。
  const [position,setPosition]=useState(0);
  useEffect(()=>{
    const v=video.current;
    if(!v)return;
    let frame=0;
    const tick=()=>{
      setPosition(v.currentTime);
      if(!v.paused&&!v.ended)frame=requestAnimationFrame(tick);
    };
    function update(){cancelAnimationFrame(frame);tick();}
    const events=['play','pause','seeked','ended','loadedmetadata','emptied'];
    events.forEach(event=>v.addEventListener(event,update));
    update();
    return ()=>{cancelAnimationFrame(frame);events.forEach(event=>v.removeEventListener(event,update));};
  },[video]);
  const style=normalizeStyle(review.style);
  const layout=stageLayout(review), now=position*1e6;
  const countdown=countdownOn(review);
  if(engineLayout)return <LayoutOverlay layout={engineLayout} position={position} review={review}/>;
  const active=windows.find(w=>now>=w.appearUs&&now<w.untilUs);
  if(!active)return null;
  const lines=review.lines, group=active.indexes;
  const dots=countdownState(lines,now,countdown,layout);
  const fillPosition=(line:ReviewLine)=>position+effectiveFillLeadMs(line,active,review.fillLeadMs)/1000;
  const reserveDots=!!dots||(countdown&&countdownEligible(lines,group[0]));
  const paired=group.length===2;
  const left=paired?lines[group[0]]:undefined;
  const right=paired?lines[group[1]]:undefined;
  const single=!paired?lines[group[0]]:undefined;
  const margin=style.safeMarginYPx/sizeBasis*100+'%';
  const overlayStyle={color:cssColor(style.textColor),fontSize:stageSize(style.fontSizePx,sizeBasis),
    '--ruby-size':stageSize(style.rubySizePx,sizeBasis),'--ruby-color':cssColor(style.rubyColor),'--sung-color':cssColor(style.sungColor),
    bottom:style.position==='bottom'?margin:'auto',top:style.position==='top'?margin:style.position==='middle'?'50%':'auto',
    transform:style.position==='middle'?'translateY(-50%)':undefined} as const;
  return <div className={'subtitle-overlay pos-'+style.position+(paired?' pair':'')} style={overlayStyle}>
    {reserveDots&&<div className="countdown-row" aria-hidden="true">{dots&&<div className={'countdown-dots '+dots.side}>{Array.from({length:dots.remaining},(_,i)=><i key={i}/>)}</div>}</div>}
    {paired?<>
      <div className="pair-left">{left&&<LineView line={left} mode={review.mode} karaoke={karaokeOn(review)} position={fillPosition(left)} review={review}/>}</div>
      <div className="pair-right">{right&&<LineView line={right} mode={review.mode} karaoke={karaokeOn(review)} position={fillPosition(right)} review={review}/>}</div>
    </>:single&&<LineView line={single} mode={review.mode} karaoke={karaokeOn(review)} position={fillPosition(single)} review={review}/>}
  </div>;
}
/** 微秒转秒的展示文案；未设置时返回「未设置」。 */
function seconds(us:number|null) {return us===null?'未设置':`${(us/1e6).toFixed(2)} 秒`;}

/**
 * 逐句检查时间：缺时间、越界、起止颠倒、与前一句重叠（含 ASS 百分秒精度）。
 * 返回与 `review.lines` 等长的问题文案，空字符串表示通过。
 */
export function timeIssues(review:Review,duration:number) {
  let last=0,assLast=0;
  return review.lines.map(l=>{
    if(l.startUs===null||l.endUs===null||l.startUs<0||l.startUs>=l.endUs||l.endUs>duration)return '缺少时间或时间超出范围';
    const a=Math.floor((l.startUs+5000)/10000),b=Math.max(a+1,Math.floor((l.endUs+5000)/10000));
    const issue=l.startUs<last||a<assLast?'与前一句时间重叠':'';
    last=Math.max(last,l.endUs);assLast=Math.max(assLast,b);return issue;
  });
}
/** 按 `ruby` 或括号模式渲染一行注音。`start`/`end` 是码点下标。 */
export function LyricRuby({line,mode}:{line:ReviewLine;mode:Review['mode']}) {
  const chars=Array.from(line.surface),parts=[];let cursor=0;
  for(const r of line.readings){
    parts.push(chars.slice(cursor,r.start).join(''));
    const base=chars.slice(r.start,r.end).join('');
    parts.push(mode==='ruby'?<ruby key={r.start}>{base}<rp>(</rp><rt>{r.reading}</rt><rp>)</rp></ruby>:`${base}（${r.reading}）`);
    cursor=r.end;
  }
  parts.push(chars.slice(cursor).join(''));return <span lang="ja">{parts}</span>;
}
/**
 * 校对主界面。`dirty` 表示本地 Review 与已保存快照不一致。
 * 编辑会把 `confirmed` 清掉，除非补丁显式带上 confirmed。
 */
export function ReviewStep({generated,savedReadingCheck,readingSummary,review,media,duration,videoWidth,videoHeight,busy,dirty,onChange,onSave,onContinue,onRefine,onCheckReadings,onAlignMora,progress,onCancel,engineLayout,layoutPending}: {
  savedReadingCheck?:Workspace['reviewReadingCheck'];
  generated?:GeneratedLine[];readingSummary?:ReadingSummary;review:Review;media:ReviewMedia|null;duration:number;videoWidth?:number;videoHeight?:number;busy:boolean;dirty:boolean;
  onChange:(review:Review)=>void;onSave:()=>void;onContinue:()=>void;
  onAlignMora:()=>Promise<MoraReport|null>;progress:string;onCancel:()=>void;
  onCheckReadings:()=>Promise<ReadingReport|null>;
  onRefine:(id:string,lastId?:string)=>Promise<TimingProposal|null>;
  engineLayout?:LayoutPreview|null;layoutPending?:boolean;
}) {
  const [selected,setSelected]=useState(0),[position,setPosition]=useState(0),[loop,setLoop]=useState(false);
  const [wide,setWide]=useState(false);
  const [aligning,setAligning]=useState(false);
  const [moraMessage,setMoraMessage]=useState('');
  const direct=review.moraMode==='direct';
  const moraOn=review.moraEnabled!==false;
  const moraCount=useMemo(()=>review.lines.filter(l=>l.mora&&moraCurves(l,review.moraMode)).length,[review.lines,review.moraMode]);
  const needsDirect=direct&&moraOn&&!moraCount&&review.lines.some(l=>l.mora?.curves);
  async function calculateMora(){
    setAligning(true);setMoraMessage('');
    try{
      const report=await onAlignMora();
      if(!report)return;
      setMoraMessage(report.message);
      if(report.count){
        remember();
        onChange({...review,lines:report.lines,moraEnabled:true});
      }
    } finally {setAligning(false);}
  }
  const [tool,setTool]=useState<'style'|'timeline'|'readings'>('style');
  const workspace=useRef<HTMLDivElement>(null);
  const originalScroll=useRef<number|null>(null);
  function toggleWide(){
    if(!wide)originalScroll.current=window.scrollY;
    setWide(value=>!value);
  }
  useLayoutEffect(()=>{
    if(wide)workspace.current?.scrollIntoView({block:'start'});
    else if(originalScroll.current!==null){
      window.scrollTo(0,originalScroll.current);
      originalScroll.current=null;
    }
  },[wide]);
  const [listen,setListen]=useState<'original'|'instrumental'|'vocals'>('original');
  const [playError,setPlayError]=useState('');
  const [frameReady,setFrameReady]=useState(false),[buffering,setBuffering]=useState(true);
  const [volume,setVolume]=useState(1),[muted,setMuted]=useState(false);
  const [cursor,setCursor]=useState(0),[editError,setEditError]=useState('');
  const [proposal,setProposal]=useState<{base:Review;next:Review;located?:boolean}|null>(null);
  const [readingPass,setReadingPass]=useState<{base:Review;report:ReadingReport}|null>(()=>
    savedReadingCheck?.generationId===review.generationId && savedReadingCheck.revision===review.revision
      ? {base:review,report:savedReadingCheck.report} : null);
  const [rangeEnd,setRangeEnd]=useState('');
  const [span,setSpan]=useState<{start:number;end:number}|null>(null),[reading,setReading]=useState('');
  const [onlyIssues,setOnlyIssues]=useState(false);
  const video=useRef<HTMLVideoElement>(null),audio=useRef<HTMLAudioElement>(null),textArea=useRef<HTMLTextAreaElement>(null);
  const index=Math.min(selected,Math.max(0,review.lines.length-1));
  const line=review.lines[index],issues=timeIssues(review,duration);
  const timingHints=useMemo(()=>{
    const timings=new Map(generated?.map(l=>[l.id,l.timing]));
    return review.lines.map(l=>timingHint(l,timings.get(l.id)));
  },[review.lines,generated]);
  const warnings=useMemo(()=>new Map(generated?.map(l=>[l.id,(l.timing?.issues||[]).filter(code=>code!=='alignment-needs-review').map(issueLabel).join(' · ')])),[generated]);
  const audible=listen==='original'?undefined:media?.[listen];
  const ranges=useMemo(()=>displayRanges(review.lines,review.leadInMs),[review.lines,review.leadInMs]);
  const windows=useMemo(()=>subtitleWindows(review.lines,ranges,stageLayout(review),countdownOn(review),
    {holdMs:review.holdMs,durationUs:duration}),[review,ranges,duration]);
  async function proposeTimes(first:string,last:string) {
    setEditError(''); setProposal(null);
    const value=await onRefine(first,last);
    if (!value) return;
    try { setProposal({base:review,next:applyTimingProposal(review,value,duration)}); }
    catch(error) { setEditError((error as Error).message); }
  }
  const locatedPreview=useMemo(()=>previewVocalLocations(review,generated??[],duration),[review,generated,duration]);
  const preview=proposal?.base===review ? proposal.next : null;
  // 保存只会推进 revision。每条候选仍需匹配原句、起止时间和当前读音。
  const [checkError,setCheckError]=useState('');
  const checked=readingPass?.base.generationId===review.generationId?readingPass:null;
  const coverage=checked?.report??(readingSummary&&'checked' in readingSummary?readingSummary:null);
  const checkedIds=useMemo(()=>new Set(coverage?.checkedIds),[coverage]);
  const readingDiffs=useMemo(()=>{
    const byId=new Map(review.lines.map((row,i)=>[row.id,{row,i}]));
    const original=checked ? new Map(checked.base.lines.map(row=>[row.id,row]))
      : new Map(generated?.map(row=>[row.id,row.timing]));
    const changes=checked?.report.changes??generated?.flatMap(row=>row.readingChanges||[])??[];
    return changes.flatMap(change=>{
      const item=byId.get(change.id);
      if(!item||item.row.surface!==change.surface)return [];
      const {row,i}=item, old=original.get(row.id);
      if(old&&(row.startUs!==old.startUs||row.endUs!==old.endUs))return [];
      const status=readingStatus(row.readings,change);
      if(status==='stale')return [];
      return [{change,index:i,applied:status==='applied',protected:!!(row.confirmed||row.readingsConfirmed)}];
    }).sort((a,b)=>Number(!!a.change.retain)-Number(!!b.change.retain));
  },[review,generated,checked]);
  async function checkKana(){
    setCheckError('');
    try{
      const report=await onCheckReadings();
      if(report)setReadingPass({base:review,report});
    }catch(error){
      setCheckError(error instanceof Error?error.message:'核对未完成，请重试。');
    }
  }
  function applyKana(choice:ReadingChoice){
    const next=applyReadingChoice(review.lines,choice);
    const changed=next.findIndex((row,i)=>row!==review.lines[i]);
    if(changed<0)return;
    remember();onChange({...review,lines:next});
    if(choice.kind!=='batch')select(changed,false);
  }
  const strongChanges=readingDiffs.filter(d=>!d.applied&&(!checked||checkedIds.has(d.change.id))&&
    canBatchAdopt(review.lines[d.index],d.change)).map(d=>d.change);
  /** 同时跳转视频和试听音轨。 */
  function seek(seconds:number){if(video.current)video.current.currentTime=Math.max(0,Math.min(seconds,duration/1e6));if(audio.current)audio.current.currentTime=Math.max(0,seconds);}
  /** 选中一句；`jump` 为真时跳到该句显示起点。 */
  function select(index:number,jump=true){setSelected(index);setRangeEnd('');setSpan(null);setReading('');setCursor(0);setLoop(false);setEditError('');if(!jump)return;const start=ranges[index].startUs;if(start!==null&&start>=0)seek(start/1e6);}
  /** 试听音轨与视频偏差超过 0.15 秒时对齐。 */
  function sync(){const v=video.current,a=audio.current;if(!v||!a||!audible||a.readyState<1)return;if(Math.abs(a.currentTime-v.currentTime)>.15)a.currentTime=v.currentTime;}
  async function play(){if(!video.current)return;try{await video.current.play();}catch{setPlayError('无法播放该视频，请检查文件是否仍存在或编码是否受支持');}}
  function playAudio(){if(audible&&audio.current){sync();audio.current.play().catch(()=>setPlayError('音轨播放失败，请重新选择音轨'));}}
  useEffect(()=>{setFrameReady(false);setBuffering(true);setPlayError('');},[media?.video]);
  useEffect(()=>{if(video.current){video.current.volume=volume;video.current.muted=muted||listen!=='original';}if(audio.current){audio.current.volume=volume;audio.current.muted=muted;}},[volume,muted,listen]);
  useEffect(()=>{
    if(frameReady||!media?.video)return;
    const timer=setTimeout(()=>setPlayError('视频画面加载超时。请尝试播放；若仍无画面，请确认素材可正常打开。'),15000);
    return()=>clearTimeout(timer);
  },[frameReady,media?.video]);
  // 波形与编辑控件每 50ms 同步位置，字幕层单独逐帧刷新。循环本句时到达结束时间就跳回显示起点。
  useEffect(()=>{const timer=setInterval(()=>{const v=video.current;if(!v||v.paused)return;sync();setPosition(v.currentTime);
    if(loop&&ranges[index]?.startUs!==null&&line?.endUs!==null&&line&&v.currentTime>=line.endUs!/1e6)seek(ranges[index].startUs!/1e6);
  },50);return()=>clearInterval(timer);},[loop,index,line?.endUs,ranges[index]?.startUs,audible]);
  useEffect(()=>{
    const v=video.current,a=audio.current;if(!v||!a)return;
    if(!audible){a.pause();return;}
    let cancelled=false;
    const start=()=>{if(cancelled)return;a.currentTime=v.currentTime;a.playbackRate=v.playbackRate;a.volume=volume;a.muted=muted;if(!v.paused)a.play().catch(()=>{if(!cancelled)setPlayError('音轨播放失败，请重新选择音轨');});};
    a.addEventListener('loadedmetadata',start);if(a.readyState>=1)start();
    return()=>{cancelled=true;a.removeEventListener('loadedmetadata',start);a.pause();};
  },[audible]);
  useEffect(()=>{const v=video.current,a=audio.current;return()=>{v?.pause();a?.pause();};},[]);
  const [undo,setUndo]=useState<Review[]>([]);
  const [redo,setRedo]=useState<Review[]>([]);
  function remember(){setUndo(current=>[...current.slice(-29),structuredClone(review)]);setRedo([]);}
  /** 校对编辑：先把当前 Review 深拷贝进撤销栈（最多 30 步），再改当前句。 */
  function edit(patch:Partial<ReviewLine>){
    try {
      const updated=editLine(line,patch);
      setEditError('');remember();
      onChange({...review,lines:review.lines.map((l,i)=>i===index?updated:l)});
    } catch (error) {setEditError((error as Error).message);}
  }
  /** 波形拖动开始时压入撤销栈，拖动过程中不再重复压栈。 */
  function beginTimingDrag(){remember();}
  /** 波形拖动中实时改某句起止，并取消该句确认。 */
  function dragLineTimes(lineIndex:number,startUs:number,endUs:number){onChange({...review,lines:review.lines.map((l,i)=>i===lineIndex?editLine(l,{startUs:l.startLocked?l.startUs:startUs,endUs:l.endLocked?l.endUs:endUs}):l)});}
  /** 拆句/合并/删除。失败时把错误显示在检查器里。 */
  function structural(operation:()=>Review){try{const next=operation();remember();onChange(next);setRangeEnd('');setSelected(Math.min(index,Math.max(0,next.lines.length-1)));setLoop(false);setSpan(null);setCursor(0);setEditError('');}catch(e){setEditError((e as Error).message);}}
  /** 撤销时保留当前 revision，避免和已保存快照的乐观锁错位。 */
  function restoreEdit(snapshot:Review){
    // 撤销旧稿里的锁定时，显式传 false，区分用户解锁和旧客户端漏传字段。
    onChange({...snapshot,revision:review.revision,lines:snapshot.lines.map(line=>({
      ...line,startLocked:!!line.startLocked,endLocked:!!line.endLocked
    }))});
    setRangeEnd('');
  }
  function undoEdit(){const previous=undo.at(-1);if(!previous)return;setRedo(current=>[...current.slice(-29),structuredClone(review)]);restoreEdit(previous);setSelected(Math.min(index,Math.max(0,previous.lines.length-1)));setUndo(undo.slice(0,-1));setLoop(false);}
  function redoEdit(){const next=redo.at(-1);if(!next)return;setUndo(current=>[...current.slice(-29),structuredClone(review)]);restoreEdit(next);setSelected(Math.min(index,Math.max(0,next.lines.length-1)));setRedo(redo.slice(0,-1));setLoop(false);}
  // 快捷键：空格播放、I/O 打点、上下切句。输入框内不拦截。
  useEffect(()=>{
    function keydown(e:KeyboardEvent){
      if(document.querySelector('dialog[open]')||document.fullscreenElement||e.isComposing||e.defaultPrevented)return;
      if(wide&&e.code==='Escape'&&!e.repeat){toggleWide();return;}
      if(busy)return;
      const typing=e.target instanceof HTMLElement && (e.target.closest('input,textarea,select,[contenteditable]')|| (e.code==='Space'&&e.target.closest('button,video,summary')));
      if((e.metaKey||e.ctrlKey)&&e.code==='KeyZ'){if(typing)return;e.shiftKey?redoEdit():undoEdit();e.preventDefault();return;}
      if((e.metaKey||e.ctrlKey)&&e.code==='KeyY'){if(typing)return;redoEdit();e.preventDefault();return;}
      if(!line||busy||e.repeat||e.altKey||e.metaKey||e.ctrlKey||e.shiftKey||typing)return;
      const now=Math.round((video.current?.currentTime??position)*1e6);
      switch(e.code){
        case 'KeyT': toggleWide();break;
        case 'Space': if(video.current?.paused)void play();else video.current?.pause();break;
        case 'KeyI': edit({startUs:now});break;
        case 'KeyO': edit({endUs:now});break;
        case 'ArrowUp': select(Math.max(0,index-1));break;
        case 'ArrowDown': select(Math.min(review.lines.length-1,index+1));break;
        default:return;
      }
      e.preventDefault();
    }
    window.addEventListener('keydown',keydown);
    return ()=>window.removeEventListener('keydown',keydown);
  });
  const fillSource=useMemo(()=>line&&fillPlan(line,moraOn,review.moraMode).source,[line,moraOn,review.moraMode]);
  if(!line)return <section className="editor-panel"><h1>歌词已全部删除</h1><p>可以撤销恢复内容，或保存这份空白校对草稿。</p><button disabled={!undo.length||busy} onClick={undoEdit}>撤销修改</button><button disabled={!redo.length||busy} onClick={redoEdit}>重做</button><button disabled={!dirty||busy} onClick={onSave}>保存校对</button></section>;
  const timingWindow=windows.find(w=>w.indexes.includes(index));
  const actualFill=effectiveFillLeadMs(line,timingWindow,review.fillLeadMs);
  const page=outputFrame(review.style, videoWidth, videoHeight);
  return <>
    <section className="page-heading"><div><p className="eyebrow">STEP 04 · REVIEW</p><h1>逐句校对</h1><p>播放 MV，检查歌词、时间和平假名。修改会单独保存，保留原始生成结果。</p></div><button disabled={busy||!dirty} onClick={onSave}>{dirty?'保存校对':'校对已保存'}</button></section>
    <div ref={workspace} className={'review-workspace'+(wide?' review-wide':'')}>
      <div className={wide?'playback-panel':'editor-panel playback-panel'}>
        <section className={wide?'editor-panel review-screen':'review-screen'} aria-label="视频预览">
          <PreviewPlayer ratio={page.width/page.height} wide={wide} onToggleWide={toggleWide}>
            <video ref={video} controls controlsList="nofullscreen" preload="auto" src={media?.video} muted={muted||listen!=='original'}
              onLoadedData={()=>{setFrameReady(true);setBuffering(false);setPlayError('');}} onWaiting={()=>{setBuffering(true);audio.current?.pause();}} onCanPlay={()=>setBuffering(false)} onPlaying={()=>{setFrameReady(true);setBuffering(false);setPlayError('');playAudio();}}
              onError={()=>setPlayError('视频加载失败，请检查素材是否仍存在或编码是否受支持')}
              onPlay={()=>{if(audible&&audio.current){sync();audio.current.play().catch(()=>setPlayError('音轨播放失败，请重新选择音轨'));}}}
              onPause={()=>audio.current?.pause()} onSeeked={()=>{sync();if(video.current)setPosition(video.current.currentTime);if(video.current&&!video.current.paused)playAudio();}} onSeeking={()=>{audio.current?.pause();sync();}} onVolumeChange={()=>{const v=video.current;if(!v)return;setVolume(v.volume);if(listen==='original')setMuted(v.muted);else if(!v.muted)v.muted=true;}} onRateChange={()=>{if(audio.current&&video.current)audio.current.playbackRate=video.current.playbackRate;}}
              onTimeUpdate={()=>{const v=video.current;if(!v)return;setPosition(v.currentTime);sync();if(loop&&ranges[index].startUs!==null&&line.endUs!==null&&v.currentTime>=line.endUs/1e6)seek(ranges[index].startUs!/1e6);}}/>
            {(!frameReady||buffering)&&!playError&&<div className="video-loading" role="status">{frameReady?'正在缓冲画面…':'正在加载视频画面…'}</div>}
            <StagePreview windows={windows} sizeBasis={page.width===videoWidth&&page.height===videoHeight?1080:1080*page.height/Math.min(page.width,page.height)} review={review} video={video} engineLayout={engineLayout}/>
          </PreviewPlayer>
          <audio ref={audio} src={audible} preload="metadata" onError={()=>setPlayError('生成音轨读取失败，请检查产物是否仍存在')}/>
          {playError&&<p role="alert" className="warning">{playError}</p>}
          <div className="review-controls"><button onClick={()=>{if(ranges[index].startUs!==null)seek(ranges[index].startUs!/1e6);play();}}>播放本句</button><label className="checkbox"><input type="checkbox" checked={loop} disabled={!!issues[index]} onChange={e=>setLoop(e.target.checked)}/>循环本句</label><button disabled={!undo.length||busy} onClick={undoEdit}>撤销修改</button><button disabled={!redo.length||busy} onClick={redoEdit}>重做</button>
            {wide&&<button className="wide-save" disabled={busy||!dirty} onClick={onSave}>{dirty?'保存校对':'校对已保存'}</button>}
          </div>
        </section>
        <section className={wide?'editor-panel review-tools':'review-tools'} aria-label="校对工具">
          {wide&&<div className="seg review-tool-switch" role="group" aria-label="选择校对工具">
            {([['style','画面设置'],['timeline','波形与歌词'],['readings','平假名核对']] as const).map(([id,name])=>
              <button type="button" key={id} className={tool===id?'on':''} aria-pressed={tool===id}
                onClick={()=>setTool(id)}>{name}</button>)}
          </div>}
          <div hidden={wide&&tool!=='style'}>
            {layoutPending&&<p className="help" role="status">正在按成片规则计算预览排版，完成后会自动切换。你可以先继续校对。</p>}
            {!layoutPending&&engineLayout&&<p className="help">当前预览使用与导出相同的排版坐标。修改样式或时间后请先保存，再刷新对照。</p>}
            {!layoutPending&&!engineLayout&&<p className="help">保存校对且时间有效后，预览会切换到与成片一致的引擎排版。</p>}
            <div className="mora-panel">
              <div className="field-row">
                <label className="stage-field">变色依据
                  <select disabled={busy} value={moraOn?(review.moraMode??'guarded'):'words'}
                    onChange={e=>{
                      const mode=e.target.value;
                      remember();setMoraMessage('');
                      onChange({...review,moraEnabled:mode!=='words',moraMode:mode==='words'?review.moraMode:mode==='direct'?'direct':'guarded'});
                    }}>
                    <option value="guarded">稳健音拍（默认）</option>
                    <option value="direct">直接用 SOFA</option>
                    <option value="words">词时间 / 读音估算</option>
                  </select>
                </label>
                {aligning?<button type="button" onClick={onCancel}>取消计算</button>:
                  <button type="button" disabled={busy||dirty} onClick={()=>void calculateMora()}>{moraCount?'重新计算音拍':'计算音拍'}</button>}
              </div>
              {moraOn&&<p className="help">{direct?'直接采用 SOFA 测得的起止时间，不平滑音拍。':'稳健模式保留稳定起点，其余音拍沿用原节奏。'}
                已有 {moraCount}/{review.lines.length} 句可用。缺少音拍时优先按词时间变色，再按读音长度估算。</p>}
              <p className="help" role="status">{aligning?progress:dirty?'保存后即可计算音拍。':
                moraMessage||(needsDirect?'当前稿没有直接音拍，请点击「计算音拍」。':'计算需安装 SOFA，只影响变色，不改歌词和句子时间。')}</p>
              {!karaokeOn(review)&&<p className="help">开启「渐进变色」后可查看变色效果。</p>}
            </div>
            <StageControl review={review} disabled={busy} onChange={onChange} listen={listen} media={media} volume={volume} muted={muted} position={position} videoWidth={videoWidth} videoHeight={videoHeight}
              onListen={value=>{setListen(value);setPlayError('');}} onVolume={setVolume} onMuted={setMuted}/>
          </div>
          <div hidden={wide&&tool!=='timeline'}>
            <WaveformTimeline durationUs={duration} position={position} lines={review.lines} selected={index}
              sourceUrl={media?.vocals||media?.video} disabled={busy}
              onSeek={seconds=>{setLoop(false);seek(seconds);}} onSelect={lineIndex=>select(lineIndex,false)}
              onDragStart={beginTimingDrag} onDrag={dragLineTimes}/>
          </div>
          <section className="kana-check" hidden={wide&&tool!=='readings'}>
            <div className="field-row"><strong>平假名核对</strong>
              <button disabled={busy||dirty} onClick={()=>void checkKana()}>按音频核对平假名</button></div>
            {checkError&&<p role="alert">{checkError}</p>}
            <p className="help" role="status">{coverage
              ? (checked?'上次核对':'生成时')+'已听取 '+coverage.checked+' / '+review.lines.length+' 句，当前已采用 '+readingDiffs.filter(d=>d.applied).length+' 处候选。'
              : readingSummary&&'error' in readingSummary?'上次生成时未完成核对，可在这里重试。':''}
              手动核对包含已确认的句子，只提供候选。
              {dirty&&'保存后可重新核对。'}
              {readingDiffs.some(d=>d.protected)&&'批量采用会跳过已确认的读音。单独改用或还原后，请重新确认该句读音。'}</p>
            {coverage&&checkedIds.size<review.lines.length&&<details className="help">
              <summary>查看未听取的句子</summary>
              第 {review.lines.flatMap((line,i)=>checkedIds.has(line.id)?[]:[i+1]).join('、')} 句。请检查演唱时间、注音和单词锁定状态。
            </details>}
            {coverage&&!readingDiffs.length&&<p className="help">{coverage.checked?'未找到能可靠定位的读音差异，仍请听音确认。':'没有可核对的日语注音，请检查演唱时间和注音。'}</p>}
            {strongChanges.length>0&&<button disabled={busy} onClick={()=>applyKana({kind:'batch',changes:strongChanges})}>采用 {strongChanges.length} 处高可信候选</button>}
            {!!readingDiffs.length&&<div className="kana-diffs">{readingDiffs.map(({change:c,index:i,applied,protected:locked})=>
              <div key={c.id+'-'+c.start}>
                <div><button className="text-button" onClick={()=>select(i)}>第 {i+1} 句 · {c.word}　{c.before} → {c.reading}</button><ReadingEvidence change={c}/></div>
                <div className="kana-action">
                  {checked&&!checkedIds.has(c.id)&&<small>上次候选</small>}
                  {(locked||applied)&&<small>{[applied&&'已采用',locked&&'已确认'].filter(Boolean).join(' · ')}</small>}
                  <button disabled={busy} onClick={()=>applyKana({kind:applied?'restore':'adopt',change:c})}>
                    {applied?'还原':locked?'改用候选':c.retain?'仍要采用':'采用'}
                  </button>
                </div>
              </div>)}</div>}
          </section>
          <div hidden={wide&&tool!=='timeline'}>
            <div className="field-row"><strong>歌词列表 · {review.lines.filter(l=>l.confirmed).length}/{review.lines.length} 已确认</strong><label className="checkbox"><input type="checkbox" checked={onlyIssues} onChange={e=>setOnlyIssues(e.target.checked)}/>仅待处理</label></div>
            <div className="review-line-list">{review.lines.map((l,i)=>(!onlyIssues||!l.confirmed||issues[i]||timingHints[i])&&<button className={i===selected?'selected':''} key={l.id} onClick={()=>select(i)}><span>{i+1}</span><div>{l.surface}<small>{issues[i]||timingHints[i]||(!l.confirmed?(warnings.get(l.id)||'待确认'):confirmationLabel(l))}{checkedIds.has(l.id)&&(checked?' · 上次已听取':' · 生成时已听取')}</small></div></button>)}</div>
          </div>
        </section>
      </div>
      <section className="editor-panel line-inspector">
        <div className="field-row"><h2>第 {index+1} 句</h2><div><button disabled={!index} onClick={()=>select(index-1)}>上一句</button><button disabled={index===review.lines.length-1} onClick={()=>select(index+1)}>下一句</button></div></div>
        {karaokeOn(review)&&line.startUs!==null&&line.endUs!==null&&<p className="help">
          {fillSource==='direct'?'直接用 SOFA · '+line.mora!.count+' 拍。':fillSource==='mora'?'稳健音拍 · '+line.mora!.count+' 拍，'+line.mora!.stable+' 个稳定起点。':fillSource==='words'?'本句按对齐词时间变色，词内进度按文字位置估算。':'本句没有可匹配的词时间，按读音长度估算变色进度。'}
          {timingWindow&&<>本句{fillTimingLabel(actualFill)}。{actualFill!==fillLeadMs(review.fillLeadMs)&&
            (actualFill>fillLeadMs(review.fillLeadMs)?'句尾可用的停留时间不足，已缩短延后时间。':'受字幕出现时间限制，已缩短提前时间。')}</>}
        </p>}
        {stageLayout(review)==='pair'&&index<review.lines.length-1&&<div className="line-pair-choice"><span className="label">本句显示</span><div className="seg" role="group" aria-label="本句显示">
          <button type="button" className={pairsWithNext(review.lines,index,'pair')?'on':''} disabled={busy} aria-pressed={pairsWithNext(review.lines,index,'pair')} onClick={()=>onChange({...review,lines:review.lines.map((item,i)=>i===index?{...item,pairWithNext:true}:item)})}>与下一句左右排布</button>
          <button type="button" className={line.pairWithNext===false?'on':''} disabled={busy} aria-pressed={line.pairWithNext===false} onClick={()=>onChange({...review,lines:review.lines.map((item,i)=>i===index?{...item,pairWithNext:false}:item)})}>本句单独一行</button>
        </div></div>}
        <fieldset disabled={busy}>
          <label className="label" htmlFor="review-surface">歌词正文</label><textarea id="review-surface" ref={textArea} lang="ja" rows={3} value={line.surface} onSelect={()=>{
            const field=textArea.current;if(!field)return;
            setCursor(Array.from(field.value.slice(0,field.selectionStart)).length);
            setSpan(field.selectionStart===field.selectionEnd?null:{start:Array.from(field.value.slice(0,field.selectionStart)).length,end:Array.from(field.value.slice(0,field.selectionEnd)).length});
          }} onChange={e=>{edit({surface:e.target.value,readings:[]});setSpan(null);}}/>
          <p className="help">修改正文会清除本句旧注音。可在上方选中汉字，再添加新的平假名。</p>
          <div className="review-controls"><button onClick={()=>structural(()=>deleteLine(review,index))}>删除本句</button><button disabled={index>=review.lines.length-1} onClick={()=>structural(()=>mergeLine(review,index))}>与下一句合并</button><button onClick={()=>structural(()=>splitLine(review,index,cursor,Math.round(position*1e6),crypto.randomUUID()))}>在光标处拆句</button></div>
          <p className="help">拆句：将文字光标放到分界处，再将视频定位到对应演唱时间。删除和合并均可撤销。</p>{editError&&<p className="warning" role="alert">{editError}</p>}
          <div className="timing-fields">
            {(['start','end'] as const).map(edge=>{
              const lock=edge==='start'?'startLocked':'endLocked',key=edge==='start'?'startUs':'endUs';
              const value=line[key],label=edge==='start'?'开始':'结束';
              return <div key={edge}>
                <label>演唱{label}（秒）<input type="number" disabled={line[lock]} min="0" step="0.01" value={value===null?'':value/1e6}
                  onChange={e=>edit({[key]:e.target.value===''?null:Math.round(Number(e.target.value)*1e6)})}/></label>
                <button disabled={line[lock]} onClick={()=>edit({[key]:Math.round(position*1e6)})}>用当前播放位置</button>
                <label className="checkbox"><input type="checkbox" checked={!!line[lock]} disabled={value===null&&!line[lock]}
                  onChange={e=>edit({[lock]:e.target.checked})}/>锁定{label}</label>
              </div>;
            })}
          </div>
          <p className="help">本句演唱从 {seconds(line.startUs)} 到 {seconds(line.endUs)}。{ranges[index].limited?'为保留上一句的结束时间，本句提前量已缩短。':''}</p>
          {(issues[index]||timingHints[index])&&<p className="warning">{issues[index]||timingHints[index]}</p>}
          <div className="review-controls">
            <label>从第 {index+1} 句到 <select value={rangeEnd||line.id} onChange={e=>setRangeEnd(e.target.value)}>
              {review.lines.slice(index).map((item,k)=><option key={item.id} value={item.id}>第 {index+k+1} 句</option>)}
            </select></label>
            <button disabled={dirty||busy||((!rangeEnd||rangeEnd===line.id)&&fixedTime(line))}
              onClick={()=>void proposeTimes(line.id,rangeEnd||line.id)}>{rangeEnd&&rangeEnd!==line.id?'校准所选区间':'仅重新校准本句'}</button>
            <button disabled={dirty||busy} onClick={()=>void proposeTimes(review.lines[0].id,review.lines.at(-1)!.id)}>校准全曲未锁定时间</button>
          </div>
          <p className="help">先保存校对。重算会跳过已确认的时间，单独锁定的起点或终点也会保留。</p>
          {locatedPreview && !preview && <button disabled={busy} onClick={()=>setProposal({base:review,next:locatedPreview,located:true})}>预览全曲定位候选</button>}
          {preview&&<div className="timing-preview">
            {proposal?.located && <p className="warning">应用后会更新下列句子的时间和逐词变色，并取消这些句子的时间确认。保留原文、读音、锁定和手动改过的时间。</p>}
            <strong>校准预览 · {preview.lines.filter((l,i)=>l!==review.lines[i]).length} 句</strong>
            <ol>{preview.lines.map((next,i)=>next===review.lines[i]?null:<li key={next.id}>
              <strong>第 {i+1} 句</strong> {next.surface}<br/>
              {seconds(review.lines[i].startUs)} – {seconds(review.lines[i].endUs)} → {seconds(next.startUs)} – {seconds(next.endUs)}
            </li>)}</ol>
            <button onClick={()=>{remember();onChange(preview);setProposal(null);}}>{proposal?.located?'采用全曲定位并重新核对':'应用时间候选'}</button>
            <button onClick={()=>setProposal(null)}>暂不使用</button>
          </div>}
          <label className="label" htmlFor="review-translation">译文 <span>选填</span></label><input id="review-translation" placeholder="输入本句译文，勾选「显示译文」后显示" value={line.translation||''} onChange={e=>edit({translation:e.target.value})}/>
          <label className="label" htmlFor="review-chorus">合唱 / 另一声部 <span>选填</span></label><input id="review-chorus" lang="ja" value={line.chorus||''} onChange={e=>edit({chorus:e.target.value})}/>
          <label className="label" htmlFor="review-romaji">罗马字覆盖 <span>选填，留空则按读音生成</span></label><input id="review-romaji" value={line.romaji||''} onChange={e=>edit({romaji:e.target.value})}/>
          <h3>汉字读音</h3>{line.readings.map((r,i)=><div className="reading-row" key={i}><span>{Array.from(line.surface).slice(r.start,r.end).join('')}</span><input aria-label={`读音 ${i+1}`} value={r.reading} onChange={e=>edit({readings:line.readings.map((x,j)=>j===i?{...x,reading:e.target.value}:x)})}/><button onClick={()=>edit({readings:line.readings.filter((_,j)=>j!==i)})}>移除</button></div>)}
          <div className="reading-row"><span>{span?Array.from(line.surface).slice(span.start,span.end).join(''):'先选中文字'}</span><input aria-label="新增平假名" placeholder="平假名" value={reading} onChange={e=>setReading(e.target.value)}/><button disabled={!span||!reading.trim()} onClick={()=>{if(!span)return;edit({readings:[...line.readings.filter(r=>r.end<=span.start||r.start>=span.end),{...span,reading:reading.trim()}].sort((a,b)=>a.start-b.start)});setReading('');}}>添加/替换</button></div>
          <div className="ruby-preview"><LyricRuby line={line} mode={review.mode}/></div>
          <div className="review-controls">
            {(['textConfirmed','readingsConfirmed','timingConfirmed'] as const).map((flag,i)=>
              <label key={flag} className="checkbox"><input type="checkbox" checked={!!(line.confirmed||line[flag])}
                disabled={flag==='timingConfirmed'&&!!issues[index]&&!line[flag]&&!line.confirmed}
                onChange={e=>edit({[flag]:e.target.checked})}/>{['正文','读音','时间'][i]}{line.confirmed||line[flag]?' · '+confirmationLabel(line,flag):'已确认'}</label>)}
          </div>
          <label className="checkbox"><input type="checkbox" checked={!!line.confirmed} disabled={!!issues[index]&&!line.confirmed} onChange={e=>edit({confirmed:e.target.checked})}/>这句歌词、读音与时间已校对</label>
        </fieldset>
        <p className="help">当前还有 {issues.filter(Boolean).length} 句时间问题。可先保存中间修改，导出前必须修正无效时间。</p>
      </section>
    </div>
    <div className="step-footer"><button disabled={busy||!dirty} onClick={onSave}>保存校对</button><button className="primary" disabled={busy||issues.some(Boolean)} onClick={onContinue}>保存并进入导出 →</button></div>
  </>;
}

/**
 * 导出页：确认画面样式、选择输出音轨、允许未确认句后导出。
 * `review` 变化时重置「允许未确认」勾选。
 */
export function ExportStep({review,duration,busy,dirty,progress,lastExport,hasInstrumental,onChange,onSave,onExport,onExportSidecar,onReveal,onBack}: {
  review:Review;duration:number;busy:boolean;dirty:boolean;progress:string;lastExport?:{name:string;generationId:string;revision:number}|null;
  hasInstrumental:boolean;
  onChange:(review:Review)=>void;onSave:()=>void;onExport:(allow:boolean)=>void;onExportSidecar:(kind:'ass'|'srt'|'instrumental')=>void;onReveal:()=>void;onBack:()=>void;
}) {
  const [allow,setAllow]=useState(false);
  useEffect(()=>setAllow(false),[review]);
  const missing=review.lines.filter(l=>!l.confirmed).length,invalid=timeIssues(review,duration).filter(Boolean).length;
  return <><section className="page-heading"><div><p className="eyebrow">STEP 05 · EXPORT</p><h1>导出字幕视频</h1><p>画面样式已在校对页确认。这里选择输出音轨，并保存成片。</p></div><button onClick={onBack}>← 返回校对</button></section>
    <section className="editor-panel export-form"><fieldset disabled={busy}>
      <div className="export-style-summary"><span className="label">当前画面</span><strong>{styleSummary(review)}</strong><button type="button" onClick={onBack}>返回校对修改画面</button></div>
      {review.lines[0]&&<div className={'ruby-preview'+(stageLayout(review)==='pair'?' pair-sample':'')}>
        <div><LyricRuby line={review.lines[0]} mode={review.mode}/></div>
        {stageLayout(review)==='pair'&&review.lines[1]&&<div className="pair-right"><LyricRuby line={review.lines[1]} mode={review.mode}/></div>}
      </div>}
      <label className="label" htmlFor="export-audio">输出音轨</label><select id="export-audio" value={review.audio} onChange={e=>onChange({...review,audio:e.target.value as Review['audio']})}><option value="original">原声（包含人声）</option>{hasInstrumental&&<option value="instrumental">生成的伴奏（去除人声）</option>}</select>
      <p className="help">按校对页选定的画面宽高输出 H.264 / AAC MP4，时长与原视频相同。原画面等比放入，空余留边。ASS 和布局记录使用同一份校对快照。</p>
      <p>{review.lines.length} 句 · {missing} 句尚未确认 · {invalid} 句时间问题</p>
      {missing>0&&<label className="checkbox"><input type="checkbox" checked={allow} onChange={e=>setAllow(e.target.checked)}/>我已了解仍有未确认内容，本次使用这些候选导出</label>}
      {dirty&&<button onClick={onSave}>保存样式与校对</button>}
      <button className="primary" disabled={dirty||!review.lines.length||invalid>0||(missing>0&&!allow)} onClick={()=>onExport(allow)}>选择保存位置并导出 MP4</button>
      <div className="review-controls">
        <button disabled={dirty||invalid>0} onClick={()=>onExportSidecar('ass')}>导出 ASS</button>
        <button disabled={dirty||invalid>0} onClick={()=>onExportSidecar('srt')}>导出 SRT</button>
        <button disabled={!hasInstrumental} onClick={()=>onExportSidecar('instrumental')}>导出伴奏 WAV</button>
      </div>
    </fieldset>{busy&&<div className="job-progress compact"><span className="spinner" aria-hidden="true"/><div><strong>{progress||'正在导出视频…'}</strong><p>导出完成前请不要关闭窗口。完成后会在{window.kana?.fileManager || 'Finder'}中显示文件。</p><div className="job-progress-bar" aria-hidden="true"><span/></div></div></div>}
    {lastExport&&<div className="notice"><span>已导出：{lastExport.name}{lastExport.revision!==review.revision||lastExport.generationId!==review.generationId?'（历史版本）':''}</span><button onClick={onReveal}>在{window.kana?.fileManager || 'Finder'}中查看</button></div>}</section></>;
}
