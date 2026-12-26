/**
 * 校对页的波形时间轴：全曲概览、当前窗口细节波形、可拖动的字幕时间块。
 *
 * 本组件不调用 `window.kana`。音轨通过 `sourceUrl`（通常是 `kana.reviewMedia`
 * 返回的本地 URL）用 `fetch` + Web Audio 解码。拖动结果通过 `onDrag` 回写
 * 父组件的 Review state。
 *
 * React：`useState` 保存峰值、视口和跟随开关；`useRef` 保存拖动会话；
 * `useEffect` 负责加载峰值、跟随播放、重绘画布、监听滚轮缩放。
 */
import {useEffect, useMemo, useRef, useState, type PointerEvent} from 'react';
import type {ReviewLine} from './types';
import {
  DEFAULT_WINDOW_US, MIN_WINDOW_US, applyCueDrag, clampView, hitTestCue, mixToMono,
  neighborBounds, peaksFromSamples, timeToX, visibleCues, xToTime,
} from '../shared/waveform.mjs';

/** 一次字幕块拖动会话。`mode` 为整块移动或改起点/终点。 */
type Drag = {index: number; mode: 'move' | 'start' | 'end'; originX: number; startUs: number; endUs: number};

/** 微秒格式化为 `m:ss.ss`。 */
function formatClock(us: number) {
  const total = Math.max(0, us) / 1e6;
  const minutes = Math.floor(total / 60);
  const seconds = total - minutes * 60;
  return `${minutes}:${seconds.toFixed(2).padStart(5, '0')}`;
}

/** 拉取音轨、解码、混成单声道并提取峰值。用完关闭 AudioContext。 */
async function loadPeaks(url: string, peakCount: number) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('音轨读取失败');
  const bytes = await response.arrayBuffer();
  const context = new AudioContext();
  try {
    const buffer = await context.decodeAudioData(bytes.slice(0));
    return peaksFromSamples(mixToMono(buffer), peakCount);
  } finally {
    await context.close();
  }
}

/** 在 canvas 上绘制当前视口的波形，并标出已播放区域和播放头。 */
function drawWaveform(canvas: HTMLCanvasElement, peaks: Float32Array | null, viewStartUs: number, viewDurationUs: number, durationUs: number, positionUs: number, color: string) {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth, height = canvas.clientHeight;
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = '#fff5f9';
  ctx.fillRect(0, 0, width, height);
  const mid = height / 2;
  if (peaks?.length) {
    const start = Math.max(0, Math.floor((viewStartUs / Math.max(1, durationUs)) * peaks.length));
    const end = Math.min(peaks.length, Math.ceil(((viewStartUs + viewDurationUs) / Math.max(1, durationUs)) * peaks.length));
    const span = Math.max(1, end - start);
    ctx.fillStyle = color;
    for (let x = 0; x < width; x++) {
      const peak = peaks[start + Math.min(span - 1, Math.floor((x / width) * span))] || 0;
      const amp = Math.max(1, peak * (height * 0.42));
      ctx.fillRect(x, mid - amp, 1, amp * 2);
    }
  } else {
    ctx.strokeStyle = '#f0d7e4';
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(width, mid);
    ctx.stroke();
  }
  const played = timeToX(positionUs, viewStartUs, viewDurationUs, width);
  if (played > 0) {
    ctx.fillStyle = '#ff6f9c22';
    ctx.fillRect(0, 0, Math.min(width, played), height);
  }
  ctx.fillStyle = '#e25586';
  ctx.fillRect(Math.max(0, Math.min(width - 2, played)), 0, 2, height);
}

/**
 * 波形时间轴。点波形跳转播放位置；拖字幕块改时间。
 * `onDragStart` 在真正开始拖动时调用，供父组件压入撤销栈。
 */
export function WaveformTimeline({durationUs, position, lines, selected, sourceUrl, disabled, onSeek, onSelect, onDragStart, onDrag}: {
  durationUs: number; position: number; lines: ReviewLine[]; selected: number; sourceUrl?: string; disabled: boolean;
  onSeek: (seconds: number) => void; onSelect: (index: number) => void;
  onDragStart: () => void; onDrag: (index: number, startUs: number, endUs: number) => void;
}) {
  const overview = useRef<HTMLCanvasElement>(null), detail = useRef<HTMLCanvasElement>(null), cues = useRef<HTMLDivElement>(null);
  const [peaks, setPeaks] = useState<Float32Array | null>(null);
  const [status, setStatus] = useState(sourceUrl ? '正在绘制波形…' : '没有可绘制的音轨，仍可拖动字幕块改时间。');
  const [windowUs, setWindowUs] = useState(() => Math.min(durationUs || DEFAULT_WINDOW_US, DEFAULT_WINDOW_US));
  const [viewStartUs, setViewStartUs] = useState(0);
  const [follow, setFollow] = useState(true);
  const [cueWidth, setCueWidth] = useState(1);
  const drag = useRef<Drag | null>(null);
  const seeking = useRef(false);
  const dragged = useRef(false);
  const view = useMemo(() => clampView(viewStartUs, windowUs, durationUs), [viewStartUs, windowUs, durationUs]);
  const positionUs = Math.round(position * 1e6);
  const cueItems = visibleCues(lines, view.startUs, view.durationUs, cueWidth);

  // 曲目或音轨变化时重置视口。
  useEffect(() => {
    setWindowUs(Math.min(durationUs || DEFAULT_WINDOW_US, DEFAULT_WINDOW_US));
    setViewStartUs(0);
  }, [durationUs, sourceUrl]);

  // 字幕轨道宽度变化时更新，用于把时间映射成像素。
  useEffect(() => {
    const node = cues.current;
    if (!node) return;
    const update = () => setCueWidth(Math.max(1, node.clientWidth));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // 音轨 URL 变化时重新解码峰值。`cancelled` 防止卸载后 setState。
  useEffect(() => {
    if (!sourceUrl) {
      setPeaks(null);
      setStatus('没有可绘制的音轨，仍可拖动字幕块改时间。');
      return;
    }
    let cancelled = false;
    setStatus('正在绘制波形…');
    loadPeaks(sourceUrl, 2400).then(value => {
      if (cancelled) return;
      setPeaks(value);
      setStatus('');
    }).catch(() => {
      if (cancelled) return;
      setPeaks(null);
      setStatus('波形暂时画不出来，仍可拖动字幕块改时间。');
    });
    return () => { cancelled = true; };
  }, [sourceUrl]);

  // 跟随播放：播放头离开当前窗口时，把窗口挪到播放头前方约 30% 处。
  useEffect(() => {
    if (!follow) return;
    if (positionUs < view.startUs || positionUs > view.startUs + view.durationUs) {
      setViewStartUs(clampView(positionUs - view.durationUs * 0.3, view.durationUs, durationUs).startUs);
    }
  }, [follow, positionUs, view.startUs, view.durationUs, durationUs]);

  // 选中句不在视口内时，把窗口滚到该句起点附近。
  useEffect(() => {
    const line = lines[selected];
    if (!line || !Number.isSafeInteger(line.startUs)) return;
    if (line.startUs! < view.startUs || line.startUs! > view.startUs + view.durationUs) {
      setViewStartUs(clampView(line.startUs! - view.durationUs * 0.2, view.durationUs, durationUs).startUs);
    }
  }, [selected]);

  // 峰值、视口或播放位置变化时重绘两块 canvas。
  useEffect(() => {
    if (overview.current) drawWaveform(overview.current, peaks, 0, durationUs || 1, durationUs || 1, positionUs, '#f3a8c2');
    if (detail.current) drawWaveform(detail.current, peaks, view.startUs, view.durationUs, durationUs || 1, positionUs, '#ee8aaf');
  }, [peaks, view.startUs, view.durationUs, durationUs, positionUs, cueWidth]);

  // 细节波形上滚轮缩放，并以指针下的时间为锚点。
  useEffect(() => {
    const node = detail.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = node.getBoundingClientRect();
      const x = Math.max(0, Math.min(box.width, event.clientX - box.left));
      const anchor = xToTime(x, view.startUs, view.durationUs, node.clientWidth);
      const nextWindow = Math.max(MIN_WINDOW_US, Math.min(durationUs, Math.round(view.durationUs * (event.deltaY > 0 ? 1.2 : 1 / 1.2))));
      const next = clampView(anchor - (x / node.clientWidth) * nextWindow, nextWindow, durationUs);
      setWindowUs(next.durationUs);
      setViewStartUs(next.startUs);
    };
    node.addEventListener('wheel', onWheel, {passive: false});
    return () => node.removeEventListener('wheel', onWheel);
  }, [view.startUs, view.durationUs, durationUs]);

  /** 指针相对元素左缘的 x，夹在元素宽度内。 */
  function localX(event: PointerEvent<HTMLElement>, node: HTMLElement) {
    const box = node.getBoundingClientRect();
    return Math.max(0, Math.min(box.width, event.clientX - box.left));
  }

  /** 把视口内的 x 转成秒并通知父组件 seek。 */
  function seekAt(x: number, width: number, startUs: number, spanUs: number) {
    onSeek(Math.max(0, Math.min(durationUs, xToTime(x, startUs, spanUs, width))) / 1e6);
  }

  return <div className="wave-timeline">
    <div className="wave-toolbar">
      <strong>波形时间轴</strong>
      <span>{formatClock(positionUs)} / {formatClock(durationUs)}</span>
      <button type="button" disabled={disabled || view.durationUs <= MIN_WINDOW_US} onClick={() => setWindowUs(current => Math.max(MIN_WINDOW_US, Math.round(current / 1.6)))}>放大</button>
      <button type="button" disabled={disabled || view.durationUs >= durationUs} onClick={() => setWindowUs(current => Math.min(durationUs, Math.round(current * 1.6)))}>缩小</button>
      <button type="button" disabled={disabled} onClick={() => { setWindowUs(durationUs); setViewStartUs(0); }}>全曲</button>
      <label className="checkbox"><input type="checkbox" checked={follow} onChange={e => setFollow(e.target.checked)}/>跟随播放</label>
    </div>
    <canvas ref={overview} className="wave-overview" aria-label="全曲波形概览" onPointerDown={event => {
      if (disabled || !overview.current) return;
      const time = xToTime(localX(event, overview.current), 0, durationUs || 1, overview.current.clientWidth);
      onSeek(time / 1e6);
      setViewStartUs(clampView(time - view.durationUs * 0.3, view.durationUs, durationUs).startUs);
    }}/>
    <canvas ref={detail} className="wave-detail" aria-label="当前窗口波形" onPointerDown={event => {
      if (disabled || !detail.current) return;
      seeking.current = true;
      detail.current.setPointerCapture(event.pointerId);
      seekAt(localX(event, detail.current), detail.current.clientWidth, view.startUs, view.durationUs);
    }} onPointerMove={event => {
      if (!seeking.current || !detail.current) return;
      seekAt(localX(event, detail.current), detail.current.clientWidth, view.startUs, view.durationUs);
    }} onPointerUp={() => { seeking.current = false; }}/>
    {/* 字幕块拖动：按下命中后记录会话；移动超过 3px 才算拖动并压入撤销栈。 */}
    <div ref={cues} className="wave-cues" aria-label="字幕时间块" onPointerDown={event => {
      if (disabled || !cues.current) return;
      const width = cues.current.clientWidth || 1;
      const hit = hitTestCue(localX(event, cues.current), visibleCues(lines, view.startUs, view.durationUs, width));
      if (!hit) {
        seekAt(localX(event, cues.current), width, view.startUs, view.durationUs);
        return;
      }
      const line = lines[hit.index];
      if (!Number.isSafeInteger(line.startUs) || !Number.isSafeInteger(line.endUs)) return;
      onSelect(hit.index);
      if ((line.startLocked && hit.mode !== 'end') || (line.endLocked && hit.mode !== 'start')) return;
      dragged.current = false;
      drag.current = {index: hit.index, mode: hit.mode, originX: event.clientX, startUs: line.startUs!, endUs: line.endUs!};
      cues.current.setPointerCapture(event.pointerId);
    }} onPointerMove={event => {
      const current = drag.current;
      if (!current || !cues.current) return;
      const width = cues.current.clientWidth || 1;
      const deltaUs = ((event.clientX - current.originX) / width) * view.durationUs;
      if (!dragged.current && Math.abs(event.clientX - current.originX) < 3) return;
      if (!dragged.current) {
        dragged.current = true;
        onDragStart();
      }
      const bounds = neighborBounds(lines, current.index, durationUs);
      const next = applyCueDrag({mode: current.mode, startUs: current.startUs, endUs: current.endUs, deltaUs, ...bounds});
      onDrag(current.index, next.startUs, next.endUs);
      onSeek((current.mode === 'end' ? next.endUs : next.startUs) / 1e6);
    }} onPointerUp={() => { drag.current = null; dragged.current = false; }}>
      {cueItems.map(cue =>
        <div key={cue.id} className={cue.index === selected ? 'wave-cue selected' : 'wave-cue'}
          style={{left: cue.left, width: Math.max(10, cue.right - cue.left)}} title={cue.surface}>
          <span>{cue.surface}</span>
        </div>)}
    </div>
    {status && <p className="help">{status}</p>}
    <p className="help">点波形跳转。拖字幕块移动整句，拖两边改起点或终点。滚轮或放大缩小可看清气口。空格 播放 / 暂停　 ↑ ↓ 切句　 I 起点　 O 终点</p>
  </div>;
}
