import {useEffect, useRef, useState, type ReactNode} from 'react';

/** Keep the video, subtitles and countdown in the same fullscreen element. */
export function PreviewPlayer({ratio,wide,onToggleWide,children}:{
  ratio:number;wide:boolean;onToggleWide:()=>void;children:ReactNode;
}) {
  const player=useRef<HTMLDivElement>(null);
  const idleTimer=useRef<number | undefined>(undefined);
  const [fullscreen,setFullscreen]=useState(false);
  const [idle,setIdle]=useState(false);
  const [error,setError]=useState('');

  function showControls(){
    clearTimeout(idleTimer.current);
    setIdle(false);
    if(document.fullscreenElement===player.current)
      idleTimer.current=window.setTimeout(()=>setIdle(true),2500);
  }
  useEffect(()=>{
    function changed(){
      const active=document.fullscreenElement===player.current;
      setFullscreen(active);
      setError('');
      showControls();
      if(active)player.current?.querySelector('video')?.focus({preventScroll:true});
    }
    document.addEventListener('fullscreenchange',changed);
    return ()=>{
      document.removeEventListener('fullscreenchange',changed);
      clearTimeout(idleTimer.current);
    };
  },[]);

  async function toggle(){
    const element=player.current;
    if(!element)return;
    setError('');
    try {
      if(document.fullscreenElement===element)await document.exitFullscreen();
      else await element.requestFullscreen();
    } catch {
      setError('无法切换全屏，请重试');
    }
  }

  const label=fullscreen?'退出全屏':'全屏预览';
  const wideLabel=wide?'还原布局':'大屏预览';
  return <div ref={player} className={'preview-player'+(fullscreen&&idle?' controls-idle':'')}
    style={{['--frame-ratio' as string]:ratio, ['--wide-height' as string]:ratio<1?'75vh':'62vh'}}
    onPointerMove={fullscreen?showControls:undefined}
    onDoubleClick={event=>{
      if(event.target instanceof HTMLVideoElement){event.preventDefault();void toggle();}
    }}
    onKeyDownCapture={event=>{
      if(event.code==='KeyF'&&!event.altKey&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey){
        event.preventDefault();
        if(!event.repeat)void toggle();
      }
    }}>
    <div className="video-stage">
      {children}
      {!fullscreen&&<button type="button" className="wide-toggle" aria-pressed={wide}
        title={wideLabel+' (T)'} onClick={onToggleWide}>
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <rect x="2" y="5" width="20" height="14" rx="2"/>
          {wide&&<path d="M15 5v14"/>}
        </svg>
        {wideLabel}
      </button>}
      <button type="button" className="fullscreen-toggle" aria-label={label} title={label+' (F)'}
        onClick={()=>void toggle()}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={fullscreen?'M9 4v5H4m11-5v5h5M4 15h5v5m6 0v-5h5':'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5'}/>
        </svg>
      </button>
      {error&&<span className="fullscreen-error" role="alert">{error}</span>}
    </div>
  </div>;
}
