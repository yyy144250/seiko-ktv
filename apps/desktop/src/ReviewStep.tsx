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
import {useEffect,useMemo,useRef,useState} from 'react';
import type {GeneratedLine,LayoutPreview,Review,ReviewLine,ReviewMedia} from './types';
import {displayRanges,leadInMs} from '../shared/timing.mjs';
import {countdownEligible,countdownOn,countdownState,karaokeOn,pairGroups,pairsWithNext,stageLayout,visibleIndexes} from '../shared/karaoke.mjs';
import {deleteLine,splitLine,mergeLine} from '../shared/review-edit.mjs';
import {groupProgress,lyricGroups} from '../shared/karaoke-fill.mjs';
import {cssColor,normalizeStyle,outputFrame,letterbox,FRAME_PRESETS,BUNDLED_FONT} from '../shared/style.mjs';
import {lineRomaji} from '../shared/romaji.mjs';
import {issueLabel} from '../shared/lyric-compare.mjs';
import {WaveformTimeline} from './WaveformTimeline';

/** 导出页用的画面样式摘要。 */
function styleSummary(review:Review) {
  return [
    stageLayout(review)==='pair'?'左右双句':'单句居中',
    review.mode==='ruby'?'汉字上方平假名':'括号平假名',
    karaokeOn(review)?'渐进变色':'不变色',
    countdownOn(review)?'倒计时圆点':'无倒计时',
    leadInMs(review.leadInMs)===0?'不提前':`提前 ${(leadInMs(review.leadInMs)/1000).toFixed(1)} 秒`,
    `${normalizeStyle(review.style).fontSizePx}px`,
    normalizeStyle(review.style).position==='top'?'靠上':normalizeStyle(review.style).position==='middle'?'居中':'靠下',
    FRAME_PRESETS.find(item=>item.id===normalizeStyle(review.style).frame)?.label||'跟随原视频',
  ].join(' · ');
}

/**
 * karaoke 填色：把一句拆成注音组，再按播放进度从左到右裁剪高亮层。
 * `clipPath` 的 remaining 是尚未唱到的右侧百分比。
 */
function SingingLine({line,mode,position}:{line:ReviewLine;mode:Review['mode'];position:number}) {
  const chars=Array.from(line.surface);
  const groups:ReviewLine[]=[];
  const names=lyricGroups(line);
  const segmenter=new Intl.Segmenter('ja',{granularity:'grapheme'});
  function plain(text:string){
    for(const {segment} of segmenter.segment(text))groups.push({...line,surface:segment,readings:[]});
  }
  let cursor=0;
  for(const r of line.readings){
    plain(chars.slice(cursor,r.start).join(''));
    groups.push({...line,surface:chars.slice(r.start,r.end).join(''),readings:[{...r,start:0,end:r.end-r.start}]});
    cursor=r.end;
  }
  plain(chars.slice(cursor).join(''));
  const count=groups.length||names.length;
  return <>{groups.map((group,i)=>{
    const remaining=100*(1-groupProgress(line,i,count,position*1e6));
    return <span className="sing-group" key={i}><LyricRuby line={group} mode={mode}/>
      <span aria-hidden="true" style={{clipPath:'inset(-100% '+remaining+'% -20% 0)'}}><LyricRuby line={group} mode={mode}/></span>
    </span>;
  })}</>;
}

/** 画面设置条：pair/single、注音样式、karaoke、倒计时、提前量、试听音轨和音量。 */
function StageControl({review,disabled,onChange,listen,media,volume,muted,position,videoWidth,videoHeight,onListen,onVolume,onMuted}:{
  review:Review;disabled:boolean;onChange:(review:Review)=>void;
  listen:'original'|'instrumental'|'vocals';media:ReviewMedia|null;volume:number;muted:boolean;position:number;
  videoWidth?:number;videoHeight?:number;
  onListen:(value:'original'|'instrumental'|'vocals')=>void;onVolume:(value:number)=>void;onMuted:(value:boolean)=>void;
}) {
  const layout=stageLayout(review);
  const style=normalizeStyle(review.style);
  const frame=outputFrame(style, videoWidth, videoHeight);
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
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={countdownOn(review)} onChange={e=>onChange({...review,countdown:e.target.checked})}/>倒计时圆点</label>
    </div>
    <div className="stage-grid">
      <label className="stage-field">字幕提前<select id="subtitle-lead-in" disabled={disabled} value={leadInMs(review.leadInMs)} onChange={e=>onChange({...review,leadInMs:Number(e.target.value)})}>
        {[0,100,200,300,400,500,800,1000,1500].map(ms=><option key={ms} value={ms}>{ms===0?'不提前':`提前 ${(ms/1000).toFixed(1)} 秒`}{ms===300?'（默认）':''}</option>)}
      </select></label>
      <label className="stage-field">试听音轨<select id="listen-track" value={listen} onChange={e=>onListen(e.target.value as typeof listen)}>
        <option value="original">原声</option>{media?.instrumental&&<option value="instrumental">伴奏</option>}{media?.vocals&&<option value="vocals">人声</option>}
      </select></label>
    </div>
    <div className="stage-listen"><label htmlFor="preview-volume">音量</label><input id="preview-volume" type="range" min="0" max="1" step="0.05" value={volume} onChange={e=>onVolume(Number(e.target.value))}/><button type="button" onClick={()=>onMuted(!muted)}>{muted?'开启声音':'静音'}</button><span>{position.toFixed(2)} 秒</span></div>
    <div className="stage-grid">
      <label className="stage-field">正文字号<input type="range" min="28" max="96" value={normalizeStyle(review.style).fontSizePx} disabled={disabled} onChange={e=>onChange({...review,style:{...normalizeStyle(review.style),fontSizePx:Number(e.target.value),rubySizePx:Math.round(Number(e.target.value)*26/56)}})}/></label>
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
    <p className="help">字体使用{BUNDLED_FONT.name}，与成片烧录字形一致。字号、颜色和位置会同时用于预览和导出。</p>
    <div className="stage-toggles">
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={!!review.showRomaji} onChange={e=>onChange({...review,showRomaji:e.target.checked})}/>显示罗马字</label>
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={!!review.showTranslation} onChange={e=>onChange({...review,showTranslation:e.target.checked})}/>显示译文</label>
      <label className="checkbox"><input type="checkbox" disabled={disabled} checked={!!review.showChorus} onChange={e=>onChange({...review,showChorus:e.target.checked})}/>显示合唱行</label>
    </div>
    <p className="help">左右双句时左边是上一句、右边偏下一句。倒计时单独占一行，出现时歌词已经在画面上，方便提前准备。圆点只出现在第一句，以及新段落或较长间奏后的第一句。</p>
  </section>;
}

type ReviewStylePosition = 'top'|'middle'|'bottom';
/** 一行字幕：正在唱且开启 karaoke 时走填色，唱完后加 `sung-line`。 */
function LineView({line,mode,karaoke,position,review}:{line:ReviewLine;mode:Review['mode'];karaoke:boolean;position:number;review:Review}) {
  const now=position*1e6;
  const extra=<>
    {review.showChorus&&line.chorus&&<small className="overlay-extra">{line.chorus}</small>}
    {review.showRomaji&&<small className="overlay-extra">{lineRomaji(line)}</small>}
    {review.showTranslation&&line.translation&&<small className="overlay-extra">{line.translation}</small>}
  </>;
  if(karaoke&&line.startUs!==null&&line.endUs!==null&&now>=line.startUs&&now<line.endUs)return <span><SingingLine line={line} mode={mode} position={position}/>{extra}</span>;
  const sung=karaoke&&line.endUs!==null&&now>=line.endUs;
  return <span className={sung?'sung-line':undefined}><LyricRuby line={line} mode={mode}/>{extra}</span>;
}

function LayoutOverlay({layout,position,review}:{layout:LayoutPreview;position:number;review:Review}) {
  const host=useRef<HTMLDivElement>(null);
  const [frame,setFrame]=useState({left:0,top:0,width:0,height:0});
  const now=position*1e6, nowCs=Math.round(position*100), style=normalizeStyle(review.style), karaoke=karaokeOn(review);
  // 坐标和字号必须按同一块视频画面缩放。cqh 会落到窗口高度，字比行距大，注音和正文就会叠在一起。
  useEffect(()=>{
    const node=host.current, stage=node?.parentElement, video=stage?.querySelector('video');
    if(!node||!stage)return;
    const update=()=>{
      const sw=stage.clientWidth, sh=stage.clientHeight;
      const scale=Math.min(sw/Math.max(1,layout.width), sh/Math.max(1,layout.height));
      const width=layout.width*scale, height=layout.height*scale;
      setFrame({left:(sw-width)/2, top:(sh-height)/2, width, height});
    };
    update();
    const observer=new ResizeObserver(update);
    observer.observe(stage);
    video?.addEventListener('loadedmetadata',update);
    return()=>{observer.disconnect();video?.removeEventListener('loadedmetadata',update);};
  },[layout.width,layout.height]);
  const scale=frame.height/Math.max(1,layout.height);
  const shadow=`0 1px 3px ${cssColor(style.outlineColor)},1px 0 2px ${cssColor(style.outlineColor)},-1px 0 2px ${cssColor(style.outlineColor)}`;
  return <div ref={host} className="layout-overlay" aria-hidden="true">{frame.height>0&&layout.cues.filter(cue=>now>=cue.visibleStartUs&&now<cue.visibleEndUs).map(cue=>{
    const lyric=cue.runs.filter(run=>run.kind==='body'||run.kind==='ruby');
    const extra=cue.runs.filter(run=>run.kind!=='body'&&run.kind!=='ruby');
    const units:{body:typeof lyric[number];ruby?:typeof lyric[number]}[]=[];
    for(const run of lyric){
      if(run.kind==='ruby'&&units.length) units[units.length-1].ruby=run;
      else if(run.kind==='body') units.push({body:run});
    }
    const box=lyric.map(run=>run.bounds).filter((bounds):bounds is [number,number,number,number]=>!!bounds);
    const left=box.length?Math.min(...box.map(bounds=>bounds[0])):Math.min(...lyric.map(run=>run.x));
    const top=box.length?Math.min(...box.map(bounds=>bounds[1])):Math.min(...lyric.map(run=>run.y));
    const bodySize=(lyric.find(run=>run.kind==='body')?.size||style.fontSizePx)*scale;
    const rubySize=(lyric.find(run=>run.kind==='ruby')?.size||style.rubySizePx)*scale;
    return <div key={cue.lineId}>
      <div className="layout-line" style={{left:frame.left+left/layout.width*frame.width,top:frame.top+top/layout.height*frame.height,fontSize:bodySize,color:cssColor(style.textColor),textShadow:shadow}}>
        {units.map((unit,i)=>{
          const fill=karaoke&&unit.body.fillCs?Math.max(0,Math.min(1,(nowCs-unit.body.fillCs[0])/Math.max(1,unit.body.fillCs[1]-unit.body.fillCs[0]))):0;
          const sung=cssColor(style.sungColor);
          return <span className="layout-unit" key={i}>
            {unit.ruby&&<span className="layout-ruby" style={{fontSize:rubySize,color:fill>=1?sung:cssColor(style.rubyColor)}}>{unit.ruby.text}</span>}
            <span style={{color:fill>=1?sung:cssColor(style.textColor)}}>{unit.body.text}</span>
            {fill>0&&fill<1&&<span className="layout-fill" style={{clipPath:`inset(0 ${100*(1-fill)}% 0 0)`,color:sung}}>{unit.ruby&&<span className="layout-ruby" style={{fontSize:rubySize}}>{unit.ruby.text}</span>}<span>{unit.body.text}</span></span>}
          </span>;
        })}
      </div>
      {extra.map((run,i)=><span key={cue.lineId+'-extra-'+i} style={{left:frame.left+run.x/layout.width*frame.width,top:frame.top+run.y/layout.height*frame.height,fontSize:run.size*scale,color:cssColor(style.textColor),textShadow:shadow}}>{run.text}</span>)}
    </div>;
  })}</div>;
}
/**
 * 视频上的字幕层。按 pair layout 决定左右两句或单句；倒计时圆点单独一行，
 * 出现时对应歌词已经显示。
 */
function StagePreview({review,lines,ranges,position,engineLayout}:{review:Review;lines:ReviewLine[];ranges:{startUs:number|null;endUs:number|null}[];position:number;engineLayout?:LayoutPreview|null}) {
  const style=normalizeStyle(review.style);
  const layout=stageLayout(review), now=position*1e6;
  const countdown=countdownOn(review);
  const shown=visibleIndexes(lines,ranges,now,layout,countdown);
  const dots=countdownState(lines,now,countdown,layout);
  if(engineLayout)return <>
    {dots&&<div className={'subtitle-overlay pos-'+style.position}><div className="countdown-row" aria-hidden="true"><div className={'countdown-dots '+dots.side}>{Array.from({length:dots.remaining},(_,i)=><i key={i}/>)}</div></div></div>}
    <LayoutOverlay layout={engineLayout} position={position} review={review}/>
  </>;
  if(!shown.length&&!dots)return null;
  const group=pairGroups(lines,layout).find(item=>item.some(index=>shown.includes(index)))||shown;
  const paired=group.length===2;
  const left=paired?lines[group[0]]:undefined;
  const right=paired?lines[group[1]]:undefined;
  const single=!paired?lines[group[0]]:undefined;
  const overlayStyle={color:cssColor(style.textColor),fontSize:Math.max(14,style.fontSizePx*0.32),bottom:style.position==='bottom'?`${Math.max(8,style.safeMarginYPx/12)}%`:undefined,top:style.position==='top'?`${Math.max(8,style.safeMarginYPx/12)}%`:style.position==='middle'?'40%':undefined} as const;
  return <div className={'subtitle-overlay pos-'+style.position+(paired?' pair':'')} style={overlayStyle}>
    {dots&&<div className="countdown-row" aria-hidden="true"><div className={'countdown-dots '+dots.side}>{Array.from({length:dots.remaining},(_,i)=><i key={i}/>)}</div></div>}
    {paired?<>
      <div className="pair-left">{left&&<LineView line={left} mode={review.mode} karaoke={karaokeOn(review)} position={position} review={review}/>}</div>
      <div className="pair-right">{right&&<LineView line={right} mode={review.mode} karaoke={karaokeOn(review)} position={position} review={review}/>}</div>
    </>:single&&<LineView line={single} mode={review.mode} karaoke={karaokeOn(review)} position={position} review={review}/>}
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
export function ReviewStep({generated,review,media,duration,videoWidth,videoHeight,busy,dirty,onChange,onSave,onContinue,onRefine,engineLayout,layoutPending}: {
  generated?:GeneratedLine[];review:Review;media:ReviewMedia|null;duration:number;videoWidth?:number;videoHeight?:number;busy:boolean;dirty:boolean;
  onChange:(review:Review)=>void;onSave:()=>void;onContinue:()=>void;
  onRefine:(id:string)=>Promise<{startUs:number;endUs:number;readings:ReviewLine['readings'];issues:string[];words?:ReviewLine['words']}|null>;
  engineLayout?:LayoutPreview|null;layoutPending?:boolean;
}) {
  const [selected,setSelected]=useState(0),[position,setPosition]=useState(0),[loop,setLoop]=useState(false);
  const [listen,setListen]=useState<'original'|'instrumental'|'vocals'>('original');
  const [playError,setPlayError]=useState('');
  const [frameReady,setFrameReady]=useState(false),[buffering,setBuffering]=useState(true);
  const [volume,setVolume]=useState(1),[muted,setMuted]=useState(false);
  const [cursor,setCursor]=useState(0),[editError,setEditError]=useState('');
  const [proposal,setProposal]=useState<{id:string;surface:string;startUs:number;endUs:number;readings:ReviewLine['readings'];issues:string[];words?:ReviewLine['words']}|null>(null);
  const [span,setSpan]=useState<{start:number;end:number}|null>(null),[reading,setReading]=useState('');
  const [onlyIssues,setOnlyIssues]=useState(false);
  const video=useRef<HTMLVideoElement>(null),audio=useRef<HTMLAudioElement>(null),textArea=useRef<HTMLTextAreaElement>(null);
  const index=Math.min(selected,Math.max(0,review.lines.length-1));
  const line=review.lines[index],issues=timeIssues(review,duration);
  const warnings=useMemo(()=>new Map(generated?.map(l=>[l.id,(l.timing?.issues||[]).filter(code=>code!=='alignment-needs-review').map(issueLabel).join(' · ')])),[generated]);
  const audible=listen==='original'?undefined:media?.[listen];
  const ranges=displayRanges(review.lines,review.leadInMs);
  /** 更新当前句。默认把 confirmed 清为 false，除非补丁显式指定。 */
  function updateLine(patch:Partial<ReviewLine>){onChange({...review,lines:review.lines.map((l,i)=>i===index?{...l,...patch,confirmed:patch.confirmed??false,words:patch.surface!==undefined&&patch.surface!==l.surface?undefined:patch.words??l.words}:l)});}
  /** 同时跳转视频和试听音轨。 */
  function seek(seconds:number){if(video.current)video.current.currentTime=Math.max(0,Math.min(seconds,duration/1e6));if(audio.current)audio.current.currentTime=Math.max(0,seconds);}
  /** 选中一句；`jump` 为真时跳到该句显示起点。 */
  function select(index:number,jump=true){setSelected(index);setSpan(null);setReading('');setCursor(0);setLoop(false);setEditError('');if(!jump)return;const start=ranges[index].startUs;if(start!==null&&start>=0)seek(start/1e6);}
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
  // 播放中每 50ms 同步位置；循环本句时到达结束时间就跳回显示起点。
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
  function edit(patch:Partial<ReviewLine>){remember();updateLine(patch);}
  /** 波形拖动开始时压入撤销栈，拖动过程中不再重复压栈。 */
  function beginTimingDrag(){remember();}
  /** 波形拖动中实时改某句起止，并取消该句确认。 */
  function dragLineTimes(lineIndex:number,startUs:number,endUs:number){onChange({...review,lines:review.lines.map((l,i)=>i===lineIndex?{...l,startUs,endUs,confirmed:false}:l)});}
  /** 拆句/合并/删除。失败时把错误显示在检查器里。 */
  function structural(operation:()=>Review){try{const next=operation();remember();onChange(next);setSelected(Math.min(index,Math.max(0,next.lines.length-1)));setLoop(false);setSpan(null);setCursor(0);setEditError('');}catch(e){setEditError((e as Error).message);}}
  /** 撤销时保留当前 revision，避免和已保存快照的乐观锁错位。 */
  function undoEdit(){const previous=undo.at(-1);if(!previous)return;setRedo(current=>[...current.slice(-29),structuredClone(review)]);onChange({...previous,revision:review.revision});setSelected(Math.min(index,Math.max(0,previous.lines.length-1)));setUndo(undo.slice(0,-1));setLoop(false);}
  function redoEdit(){const next=redo.at(-1);if(!next)return;setUndo(current=>[...current.slice(-29),structuredClone(review)]);onChange({...next,revision:review.revision});setSelected(Math.min(index,Math.max(0,next.lines.length-1)));setRedo(redo.slice(0,-1));setLoop(false);}
  // 快捷键：空格播放、I/O 打点、上下切句。输入框内不拦截。
  useEffect(()=>{
    function keydown(e:KeyboardEvent){
      const typing=e.target instanceof HTMLElement && (e.target.closest('input,textarea,select,[contenteditable]')|| (e.code==='Space'&&e.target.closest('button,video,summary')));
      if((e.metaKey||e.ctrlKey)&&e.code==='KeyZ'){if(typing)return;e.shiftKey?redoEdit():undoEdit();e.preventDefault();return;}
      if((e.metaKey||e.ctrlKey)&&e.code==='KeyY'){if(typing)return;redoEdit();e.preventDefault();return;}
      if(!line||busy||e.repeat||e.altKey||e.metaKey||e.ctrlKey||e.shiftKey||typing)return;
      const now=Math.round((video.current?.currentTime??position)*1e6);
      switch(e.code){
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
  if(!line)return <section className="editor-panel"><h1>歌词已全部删除</h1><p>可以撤销恢复内容，或保存这份空白校对草稿。</p><button disabled={!undo.length||busy} onClick={undoEdit}>撤销修改</button><button disabled={!redo.length||busy} onClick={redoEdit}>重做</button><button disabled={!dirty||busy} onClick={onSave}>保存校对</button></section>;
  const page=outputFrame(review.style, videoWidth, videoHeight);
  const fitted=letterbox(page.width, page.height, videoWidth||page.width, videoHeight||page.height);
  return <>
    <section className="page-heading"><div><p className="eyebrow">STEP 04 · REVIEW</p><h1>逐句校对</h1><p>播放 MV，检查歌词、时间和平假名。修改会单独保存，保留原始生成结果。</p></div><button disabled={busy||!dirty} onClick={onSave}>{dirty?'保存校对':'校对已保存'}</button></section>
    <div className="review-workspace">
      <section className="editor-panel playback-panel">
        <div className="video-stage" style={{['--frame-ratio' as string]: page.width / page.height}}>
          <video ref={video} controls preload="auto" src={media?.video} muted={muted||listen!=='original'}
          style={{left:`${fitted.left}%`, top:`${fitted.top}%`, width:`${fitted.width}%`, height:`${fitted.height}%`}}
          onLoadedData={()=>{setFrameReady(true);setBuffering(false);setPlayError('');}} onWaiting={()=>{setBuffering(true);audio.current?.pause();}} onCanPlay={()=>setBuffering(false)} onPlaying={()=>{setFrameReady(true);setBuffering(false);setPlayError('');playAudio();}}
          onError={()=>setPlayError('视频加载失败，请检查素材是否仍存在或编码是否受支持')}
          onPlay={()=>{if(audible&&audio.current){sync();audio.current.play().catch(()=>setPlayError('音轨播放失败，请重新选择音轨'));}}}
          onPause={()=>audio.current?.pause()} onSeeked={()=>{sync();if(video.current)setPosition(video.current.currentTime);if(video.current&&!video.current.paused)playAudio();}} onSeeking={()=>{audio.current?.pause();sync();}} onVolumeChange={()=>{const v=video.current;if(!v)return;setVolume(v.volume);if(listen==='original')setMuted(v.muted);else if(!v.muted)v.muted=true;}} onRateChange={()=>{if(audio.current&&video.current)audio.current.playbackRate=video.current.playbackRate;}}
          onTimeUpdate={()=>{const v=video.current;if(!v)return;setPosition(v.currentTime);sync();if(loop&&ranges[index].startUs!==null&&line.endUs!==null&&v.currentTime>=line.endUs/1e6)seek(ranges[index].startUs!/1e6);}}/>
          {(!frameReady||buffering)&&!playError&&<div className="video-loading" role="status">{frameReady?'正在缓冲画面…':'正在加载视频画面…'}</div>}
          <StagePreview review={review} lines={review.lines} ranges={ranges} position={position} engineLayout={engineLayout}/>
        </div>
        <audio ref={audio} src={audible} preload="metadata" onError={()=>setPlayError('生成音轨读取失败，请检查产物是否仍存在')}/>
        {playError&&<p role="alert" className="warning">{playError}</p>}
        <div className="review-controls"><button onClick={()=>{if(ranges[index].startUs!==null)seek(ranges[index].startUs!/1e6);play();}}>播放本句</button><label className="checkbox"><input type="checkbox" checked={loop} disabled={!!issues[index]} onChange={e=>setLoop(e.target.checked)}/>循环本句</label><button disabled={!undo.length||busy} onClick={undoEdit}>撤销修改</button><button disabled={!redo.length||busy} onClick={redoEdit}>重做</button></div>
        {layoutPending&&<p className="help" role="status">正在按成片规则计算预览排版，完成后会自动切换。你可以先继续校对。</p>}
        {!layoutPending&&engineLayout&&<p className="help">当前预览使用与导出相同的排版坐标。修改样式或时间后请先保存，再刷新对照。</p>}
        {!layoutPending&&!engineLayout&&<p className="help">保存校对且时间有效后，预览会切换到与成片一致的引擎排版。</p>}
        <StageControl review={review} disabled={busy} onChange={onChange} listen={listen} media={media} volume={volume} muted={muted} position={position} videoWidth={videoWidth} videoHeight={videoHeight}
          onListen={value=>{setListen(value);setPlayError('');}} onVolume={setVolume} onMuted={setMuted}/>
        <WaveformTimeline durationUs={duration} position={position} lines={review.lines} selected={index}
          sourceUrl={media?.vocals||media?.video} disabled={busy}
          onSeek={seconds=>{setLoop(false);seek(seconds);}} onSelect={lineIndex=>select(lineIndex,false)}
          onDragStart={beginTimingDrag} onDrag={dragLineTimes}/>
        <div className="field-row"><strong>歌词列表 · {review.lines.filter(l=>l.confirmed).length}/{review.lines.length} 已确认</strong><label className="checkbox"><input type="checkbox" checked={onlyIssues} onChange={e=>setOnlyIssues(e.target.checked)}/>仅待处理</label></div>
        <div className="review-line-list">{review.lines.map((l,i)=>(!onlyIssues||!l.confirmed||issues[i])&&<button className={i===selected?'selected':''} key={l.id} onClick={()=>select(i)}><span>{i+1}</span><div>{l.surface}<small>{issues[i]||(!l.confirmed?(warnings.get(l.id)||'待确认'):'已确认')}</small></div></button>)}</div>
      </section>
      <section className="editor-panel line-inspector">
        <div className="field-row"><h2>第 {index+1} 句</h2><div><button disabled={!index} onClick={()=>select(index-1)}>上一句</button><button disabled={index===review.lines.length-1} onClick={()=>select(index+1)}>下一句</button></div></div>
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
          <div className="timing-fields"><label>演唱开始（秒）<input type="number" min="0" step="0.01" value={line.startUs===null?'':line.startUs/1e6} onChange={e=>edit({startUs:e.target.value===''?null:Math.round(Number(e.target.value)*1e6)})}/><button onClick={()=>edit({startUs:Math.round(position*1e6)})}>用当前播放位置</button></label><label>结束（秒）<input type="number" min="0" step="0.01" value={line.endUs===null?'':line.endUs/1e6} onChange={e=>edit({endUs:e.target.value===''?null:Math.round(Number(e.target.value)*1e6)})}/><button onClick={()=>edit({endUs:Math.round(position*1e6)})}>用当前播放位置</button></label></div>
          <p className="help">本句字幕：{seconds(ranges[index].startUs)}出现 → {seconds(line.endUs)}结束。{ranges[index].limited?'为保留上一句的结束时间，本句提前量已缩短。':''}</p>
          {issues[index]&&<p className="warning">{issues[index]}</p>}
          {index>0&&countdownOn(review)&&countdownEligible(review.lines,index)&&line.startUs!==null&&review.lines[index-1].endUs!==null&&<p className="warning">与上一句间隔 {((line.startUs-review.lines[index-1].endUs!)/1e6).toFixed(2)} 秒，开唱前会出现倒计时。如果这里不该停顿，请重新校准本句开始时间。</p>}
          <button disabled={dirty||busy} onClick={async()=>{const value=await onRefine(line.id);if(value)setProposal({...value,id:line.id,surface:line.surface});}}>仅重新校准本句</button><p className="help">先保存校对。在上一句结束到下一句开始之间重新对齐本句，复用已有音轨；候选由你决定是否应用。</p>
          {proposal?.id===line.id&&proposal.surface===line.surface&&<div className="notice"><span>时间候选：{seconds(proposal.startUs)} → {seconds(proposal.endUs)}{proposal.issues.length?' · 仍需听音校对':''}</span><button onClick={()=>{edit({startUs:proposal.startUs,endUs:proposal.endUs,words:proposal.words});setProposal(null);}}>应用时间候选</button><button onClick={()=>setProposal(null)}>暂不使用</button></div>}
          <label className="label" htmlFor="review-translation">译文 <span>选填</span></label><input id="review-translation" value={line.translation||''} onChange={e=>edit({translation:e.target.value})}/>
          <label className="label" htmlFor="review-chorus">合唱 / 另一声部 <span>选填</span></label><input id="review-chorus" lang="ja" value={line.chorus||''} onChange={e=>edit({chorus:e.target.value})}/>
          <label className="label" htmlFor="review-romaji">罗马字覆盖 <span>选填，留空则按读音生成</span></label><input id="review-romaji" value={line.romaji||''} onChange={e=>edit({romaji:e.target.value})}/>
          <h3>汉字读音</h3>{line.readings.map((r,i)=><div className="reading-row" key={i}><span>{Array.from(line.surface).slice(r.start,r.end).join('')}</span><input aria-label={`读音 ${i+1}`} value={r.reading} onChange={e=>edit({readings:line.readings.map((x,j)=>j===i?{...x,reading:e.target.value}:x)})}/><button onClick={()=>edit({readings:line.readings.filter((_,j)=>j!==i)})}>移除</button></div>)}
          <div className="reading-row"><span>{span?Array.from(line.surface).slice(span.start,span.end).join(''):'先选中文字'}</span><input aria-label="新增平假名" placeholder="平假名" value={reading} onChange={e=>setReading(e.target.value)}/><button disabled={!span||!reading.trim()} onClick={()=>{if(!span)return;edit({readings:[...line.readings.filter(r=>r.end<=span.start||r.start>=span.end),{...span,reading:reading.trim()}].sort((a,b)=>a.start-b.start)});setReading('');}}>添加/替换</button></div>
          <div className="ruby-preview"><LyricRuby line={line} mode={review.mode}/></div>
          <label className="checkbox"><input type="checkbox" checked={line.confirmed} disabled={!!issues[selected]} onChange={e=>edit({confirmed:e.target.checked})}/>这句歌词、读音与时间已校对</label>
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
