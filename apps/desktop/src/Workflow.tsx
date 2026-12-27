/**
 * 制作流程的展示组件：步骤导航、导入 MV、生成字幕与伴奏、任务进度。
 *
 * 这些组件本身不调用 `window.kana`。真正的 IPC 由父组件 `App` 完成，再通过
 * props / 回调传入。`ProcessingStep` 会读 `window.kana?.fileManager` 显示
 * 本机文件管理器名称。
 *
 * React：`ProcessingStep` 用 `useState` 保存歌词 SHA-256，用 `useEffect` 在
 * 正文变化时重新计算 digest，以判断生成结果是否过期。
 */
import {ReadingEvidence} from './ReadingEvidence';
import type { Workspace, Generation, GenerationOptions, GeneratedLine, GenerationPreflight, KanaAPI } from './types';
import {unwrap} from './types';
import { useEffect, useState } from 'react';
import {ASR_MODELS, SEPARATOR_MODEL, SOFA_MODEL} from '../shared/models.mjs';
import {issueLabel} from '../shared/lyric-compare.mjs';

/** 制作步骤 id。设置页不在此联合类型中，由导航单独处理。 */
export type WorkflowPage = 'media' | 'lyrics' | 'processing' | 'review' | 'export';
/** 步骤中文标题，供侧栏和面包屑使用。 */
export const workflowLabels: Record<WorkflowPage, string> = {
  media: '导入 MV', lyrics: '准备歌词', processing: '生成字幕与伴奏', review:'校对预览', export:'导出视频',
};

/** 任务进度条。`ratio` 未知时显示滑动动画和已用时。 */
export function JobProgress({message, elapsedMs, ratio, onCancel}: {message: string; elapsedMs: number; ratio?: number | null; onCancel?: () => void}) {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const known = typeof ratio === 'number' && Number.isFinite(ratio);
  const percent = known ? Math.max(0, Math.min(100, Math.round(ratio * 100))) : null;
  return <div role="status" className="job-progress">
    <span className="spinner" aria-hidden="true"/>
    <div>
      <strong>{message || '任务处理中…'}</strong>
      <p>{percent===null ? `已用时 ${clock}。处理还在继续，完成后会自动进入下一步。` : `${percent}% · 已用时 ${clock}`}</p>
      <div className={'job-progress-bar'+(known?' known':'')} aria-hidden="true"><span style={known?{width:percent+'%'}:undefined}/></div>
    </div>
    {onCancel && <button onClick={onCancel}>取消任务</button>}
  </div>;
}

/**
 * 侧栏步骤导航。未导入视频时后续步骤禁用；没有可校对行或任务仍在跑时，
 * 校对/导出禁用。
 */
export function WorkflowNav({page, hasVideo, canReview, onNavigate}: {
  page: WorkflowPage | 'settings'; hasVideo: boolean; canReview:boolean; onNavigate: (page: WorkflowPage | 'settings') => void;
}) {
  return <>
    <nav aria-label="制作步骤">
      {(Object.entries(workflowLabels) as [WorkflowPage, string][]).map(([id, label], index) =>
        <button key={id} className={page === id ? 'nav active' : 'nav'}
          aria-current={page === id ? 'step' : undefined} disabled={(id !== 'media' && !hasVideo) || (['review','export'].includes(id) && !canReview)}
          onClick={() => onNavigate(id)}><span>0{index + 1}</span>{label}</button>)}
    </nav>
    <div className="settings-nav"><button className={page === 'settings' ? 'nav active' : 'nav'}
      aria-current={page === 'settings' ? 'page' : undefined} onClick={() => onNavigate('settings')}>
      <span aria-hidden="true">⚙</span>模型设置</button></div>
  </>;
}

/** 第一步：选择或更换本地 MV。`desktop` 为 false 时禁用选文件。 */
export function MediaStep({video, ready, busy, desktop, onChoose, onInspect, onRelocate, onContinue}: {
  video: Workspace['video']; ready: boolean; busy: boolean; desktop: boolean;
  onChoose: () => void; onInspect: () => void; onRelocate: () => void; onContinue: () => void;
}) {
  return <>
    <section className="page-heading"><div><p className="eyebrow">STEP 01 · IMPORT</p>
      <h1>导入音乐视频</h1><p>选择本地视频，制作带日语注音的 KTV 字幕。</p></div></section>
    <div className="workspace-grid">
      <section className="editor-panel media-panel">
        <div className="record-art" aria-hidden="true"><div className="disc"/><div className="sleeve"><b>せ</b><span>SEIKO / 01</span></div></div>
        <h2>{video ? '当前项目视频' : '选择视频文件'}</h2>
        <p className="media-name">{video?.name || 'MP4、MOV、M4V · 空白项目可多选，每支 MV 单独建项'}</p>
        {video?.metadata && <MediaFacts video={video}/>}
        {video && !video.metadata && <button disabled={busy || !desktop} onClick={onInspect}>检测当前素材</button>}
        {video?.missing && <p className="warning">原来的视频文件找不到了。如果只是移动了位置，可以重新定位，不必重做歌词。</p>}
        {video && <button className={video.missing ? 'primary' : ''} disabled={!ready || !desktop || busy} onClick={onRelocate}>重新定位 MV</button>}
        <button className={video ? '' : 'primary'} disabled={!ready || !desktop || busy} onClick={onChoose}>
          {video ? '更换 MV' : '＋ 选择本地 MV'}</button>
        <p className="help">视频保留在本机。使用在线音频识别时，会另行确认发送到哪个服务。</p>
        {video && <p className="help">更换视频会保留歌词草稿，请重新确认是否对应这首歌及其版本。</p>}
        {!desktop && <p className="help">请在桌面应用中选择本地视频。</p>}
        {video && <div className="step-actions"><button className="primary" disabled={!ready || busy}
          onClick={onContinue}>下一步：准备歌词 →</button></div>}
      </section>
      <aside className="review-panel"><span className="mini-label">WORKFLOW</span><h2>接下来的步骤</h2>
        <ol className="journey-list">
          <li><strong>准备歌词</strong><p>粘贴歌词、导入字幕，或从音轨听写。</p></li>
          <li><strong>生成字幕与伴奏</strong><p>对齐演唱时间，按音频核对平假名，按需分离人声与伴奏。</p></li>
          <li><strong>校对与导出</strong><p>检查错字、读音和时间，选择注音样式，试听伴奏并生成视频。</p></li>
        </ol>
      </aside>
    </div>
  </>;
}

/** 展示时长、分辨率、编码、声道和文件大小。没有 metadata 时不渲染。 */
export function MediaFacts({video}: {video: Workspace['video']}) {
  const m = video?.metadata;
  if (!m) return null;
  return <div className="media-facts"><span>{formatTime(m.durationUs)}</span><span>{m.width} × {m.height}</span><span>{m.videoCodec}</span><span>{m.audioCodec ? `${m.audioCodec} · ${m.channels} 声道` : '没有音轨'}</span><span>{(m.byteSize / 1024 / 1024).toFixed(1)} MB</span></div>;
}
/** 微秒格式化为 `m:ss.ss`。 */
function formatTime(us: number) {
  const seconds = us / 1e6;
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(2).padStart(5, '0')}`;
}
/** 用 HTML `<ruby>` 渲染生成结果中的平假名。`start`/`end` 是码点下标。 */
function RubyLine({line}: {line: GeneratedLine}) {
  const chars = Array.from(line.surface);
  let cursor = 0;
  const parts = [];
  for (const r of line.readings || []) {
    parts.push(chars.slice(cursor, r.start).join(''));
    parts.push(<ruby key={r.start}>{chars.slice(r.start, r.end).join('')}<rp>(</rp><rt>{r.reading}</rt><rp>)</rp></ruby>);
    cursor = r.end;
  }
  parts.push(chars.slice(cursor).join(''));
  return <span lang="ja">{parts}</span>;
}
/** 生成阶段状态到中文标签。未知状态原样显示。 */
const phaseStatus: Record<string, string> = {pending:'等待', running:'处理中', succeeded:'已生成', skipped:'已跳过', failed:'失败', partial:'部分完成', 'needs-review':'待校对', cancelled:'已取消', interrupted:'已中断'};
/**
 * 第三步：确认素材、选择生成选项、查看阶段状态和逐行结果。
 * `stale` 为真表示当前视频或歌词 digest 与这份生成结果不一致。
 */
export function ProcessingStep({video, text, lineCount, dirty, busy, desktop, options, onOptions, generation, progress, elapsedMs, ratio, importedInstrumental, onStart, onCancel, onReveal, onSave, onInspect, onImportInstrumental, onLyrics, onMedia, onReview, revision, checkGeneration, onModels}: {
  video: Workspace['video']; text: string; lineCount: number; dirty: boolean; busy: boolean; desktop: boolean;
  options: GenerationOptions; onOptions: (value: GenerationOptions) => void; generation?: Generation | null;
  progress?: string; elapsedMs?: number; ratio?: number | null; importedInstrumental?: Workspace['importedInstrumental'];
  onStart: () => void; onCancel: () => void; onReveal: () => void; onSave: () => void; onInspect: () => void;
  onImportInstrumental: () => void; onLyrics: () => void; onMedia: () => void; onReview:()=>void;
  revision: number; checkGeneration?: KanaAPI['checkGeneration']; onModels: () => void;
}) {
  const [digest, setDigest] = useState('');
  // 正文变化时重新计算 SHA-256。`current` 防止过期的异步结果覆盖新 digest。
  useEffect(() => {
    let current = true;
    const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').normalize('NFC');
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized)).then(bytes => {
      if (current) setDigest(Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join(''));
    }).catch(() => { if (current) setDigest(''); });
    return () => { current = false; };
  }, [text]);
  const stale = generation && (generation.timingChanged || generation.videoId !== video?.id || generation.textDigest !== digest);
  const canCheck = desktop && !busy && !dirty && lineCount > 0 && Boolean(video?.metadata?.audioCodec)
    && (options.audio !== 'imported' || Boolean(importedInstrumental));
  const [check, setCheck] = useState<GenerationPreflight | null>(null);
  const [checkError, setCheckError] = useState('');
  const [retry, setRetry] = useState(0);
  const videoId = video?.id;
  // 快速切换选项时只检查最后一次。开始生成时主进程仍会用当时的磁盘状态再检查。
  useEffect(() => {
    setCheck(null);
    setCheckError('');
    if (!canCheck || !videoId || !checkGeneration) return;
    let current = true;
    const timer = window.setTimeout(() => {
      unwrap(checkGeneration({videoId, revision, options})).then(result => {
        if (current) setCheck(result);
      }).catch(error => { if (current) setCheckError(error.message || '模型检查失败'); });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [canCheck, videoId, revision, options, checkGeneration, retry, importedInstrumental?.sha256]);
  const canStart = canCheck && !!check && !checkError;
  return <>
    <section className="page-heading"><div><p className="eyebrow">STEP 03 · GENERATE</p>
      <h1>生成字幕与伴奏</h1><p>确认素材与生成内容，处理结果会作为可检查的候选保存。</p></div>
      <button onClick={onLyrics}>← 返回准备歌词</button></section>
    {busy && <JobProgress message={progress || '正在生成字幕与伴奏…'} elapsedMs={elapsedMs || 0} ratio={ratio} onCancel={onCancel}/>}
    <div className="workspace-grid">
      <section className="editor-panel">
        <h2>本次制作的素材</h2>
        <div className="input-summary"><div><span className="label">MV</span><strong>{video?.name || '尚未导入'}</strong><MediaFacts video={video}/></div><button onClick={onMedia}>查看素材</button></div>
        {video && !video.metadata && <div className="warning">素材尚未检测。<button disabled={busy || !desktop} onClick={onInspect}>检测素材</button></div>}
        {video?.metadata && !video.metadata.audioCodec && <p className="warning">视频没有音轨，无法进行演唱对齐或人声分离，请更换带音轨的 MV。</p>}
        <div className="input-summary"><div><span className="label">歌词正文</span><strong>{lineCount ? `${lineCount} 行 · ${dirty ? '有未保存修改' : '草稿已保存'}` : '尚未准备歌词'}</strong></div><button onClick={onLyrics}>返回编辑</button></div>
        {dirty && <button disabled={busy} onClick={onSave}>保存当前歌词</button>}
        <fieldset className="generation-options" disabled={busy}>
          <legend>本次生成内容</legend>
          <div className="source-box"><strong>平假名读音</strong><p className="help">
            {check?.useImportedTiming || options.align
              ? '先生成词典注音，再用本机已安装的模型复听差异。对比原声、可用的人声和静音后的评分，证据充分才自动修正。'
              : '本次只生成词典注音。手动标记演唱时间并保存后，可在校对页按音频核对。'}
          </p></div>
          {check?.useImportedTiming ? <>
            {check.canLocateVocals && <>
              <label className="label" htmlFor="imported-timing">导入时间轴</label>
              <select id="imported-timing" value={options.align && options.vocalLocation?'locate':check.canRefineLrc && options.align?'local':'keep'}
                onChange={e=>onOptions({...options,align:e.target.value!=='keep',vocalLocation:e.target.value==='locate'})}>
                <option value="keep">沿用原时间</option>
                {check.canRefineLrc && <option value="local">按音频校准 LRC 句首句尾</option>}
                <option value="locate">全曲人声定位 · 逐句校准</option>
              </select>
            </>}
            <p className="help">{check.canLocateVocals && options.align && options.vocalLocation
              ? '先听完整首歌，再按歌词顺序寻找开唱位置，可跨出原句时间。已有逐词时间和证据不足的句子保留原时间。已确认的旧稿可在逐句校对中预览并选用新时间。'
              : check.canRefineLrc && options.align ? '只在各句时间范围内校准，保留已有的逐词时间。' : '保留导入时间轴。'}仅使用已安装的模型，缺少时保留原时间和词典注音。</p>
            <select aria-label="定位与注音核对模型" value={options.model} onChange={e=>onOptions({...options,model:e.target.value})}>{ASR_MODELS.map(model=><option key={model.id} value={model.id}>{model.name}</option>)}</select></> : <>
            <label className="checkbox"><input type="checkbox" checked={options.align} onChange={e=>onOptions({...options, align:e.target.checked})}/>生成演唱时间候选</label>
            {options.align ? <>
              <label className="label" htmlFor="alignment-mode">对齐方式</label>
              <select id="alignment-mode" value={options.smartAlignment===undefined?'default':options.smartAlignment?'smart':'global'}
                onChange={e=>onOptions({...options,smartAlignment:e.target.value==='default'?undefined:e.target.value==='smart'})}>
                <option value="default">跟随启动配置（默认全曲）</option>
                <option value="global">全曲对齐 · 异常片段复核</option>
                <option value="smart">分段对齐 · 实验性</option>
              </select>
              <p className="help">{options.smartAlignment?'先用本地听写定位，再分段校准。适合长间奏或重复副歌，处理可能更久。':'优先按全曲歌词对齐，必要时复核异常片段。'}</p>
              <label className="label" htmlFor="alignment-model">对齐模型</label>
              <select id="alignment-model" aria-label="对齐模型" value={options.model} onChange={e=>onOptions({...options,model:e.target.value})}>{ASR_MODELS.map(model=><option key={model.id} value={model.id}>{model.name}</option>)}</select><p className="help">使用已安装的本地模型。歌唱对齐仍属实验功能，无效时间会标为失败并保留问题，不能直接成片。</p></> : <p className="help">跳过对齐后，请在校对页逐句标记起止时间。</p>}
          </>}
          <label className="label" htmlFor="generation-audio">成片音轨</label>
          <select id="generation-audio" value={options.audio} onChange={e=>onOptions({...options,audio:e.target.value as GenerationOptions['audio']})}><option value="separate">生成伴奏 · 去除人声</option><option value="original">保留原声 · 跳过分离</option><option value="imported">使用已导入伴奏</option></select>
          <label className="checkbox"><input type="checkbox" id="mora-alignment"
            checked={!!options.moraAlignment && !!(options.align||check?.useImportedTiming)}
            disabled={!options.align&&!check?.useImportedTiming}
            onChange={e=>onOptions({...options,moraAlignment:e.target.checked})}/>精细音拍对齐</label>
          {options.moraAlignment&&(options.align||check?.useImportedTiming)&&
            <select aria-label="音拍模式" value={options.moraMode??'guarded'} onChange={e=>onOptions({...options,moraMode:e.target.value==='direct'?'direct':'guarded'})}>
              <option value="guarded">稳健音拍（默认）</option>
              <option value="direct">直接用 SOFA</option>
            </select>}
          <p className="help">{options.align||check?.useImportedTiming
            ? (options.moraAlignment&&options.moraMode==='direct'
              ? '直接按 SOFA 测得的音拍变色，可能受长音或伴奏干扰。整句无法对齐时优先用词时间，再按读音估算。'
              : 'SOFA 优先分析分离人声，无人声轨时使用原声。稳健模式下不稳定的音拍沿用原节奏。')
            : '手动校时后，可在逐句校对中单独计算音拍。'}</p>
          <div className="review-controls"><button type="button" disabled={!desktop||busy} onClick={onImportInstrumental}>导入自备伴奏</button>{importedInstrumental&&<span className="help">已导入：{importedInstrumental.name}</span>}</div>
          {options.audio==='imported'&&!importedInstrumental&&<p className="warning">请先导入与这支 MV 等长的伴奏。时长不一致时会拒绝，不会自动拉伸。</p>}
          {canCheck && <div className="source-box" role="status">
            <strong>本地模型检查</strong>
            {checkError ? <p className="warning">{checkError}</p> : !check ? <p className="help">正在检查所选项需要的模型…</p>
              : check.required.length ? check.required.map(item => <p className="help" key={item.id}>
                {item.name} · {check.missing.some(m=>m.id===item.id) ? '缺少模型' : item.id===SEPARATOR_MODEL && check.reuseStems ? '已校验可复用的伴奏和人声' : '已安装'}
              </p>) : !check.locationModel && <p className="help">当前选项无需安装分离或对齐模型。</p>}
            {check?.locationModel && <p className={check.locationModel.installed?'help':'warning'}>
              {check.locationModel.name} · {check.locationModel.installed?'已安装，可进行全曲人声定位':'未安装，继续生成会跳过全曲定位，保留原时间。'}
            </p>}
            {check?.locationModel?.installed===false && !check.missing.length &&
              <button type="button" onClick={onModels}>前往模型设置</button>}
            {(checkError || check?.missing.length) ? <div className="review-controls">
              {!!check?.missing.length && <p className="help">开始生成时可一次下载所缺模型，完成后自动继续。</p>}
              <button type="button" onClick={onModels}>前往模型设置</button>
              {check?.missing.some(m=>m.id===SOFA_MODEL) && <button type="button" onClick={()=>onOptions({...options,moraAlignment:false})}>改用词级变色</button>}
              {check?.missing.some(m=>m.id===SEPARATOR_MODEL) && <button type="button" onClick={()=>onOptions({...options,audio:'original'})}>改用原声</button>}
              {check?.missing.some(m=>m.id===options.model) && <button type="button" onClick={()=>onOptions({...options,align:false})}>改为手动校时</button>}
              <button type="button" onClick={()=>setRetry(n=>n+1)}>重新检查</button>
            </div> : null}
          </div>}
          <p className="help">生成过程在本机执行，不发送歌词或音频。</p>
        </fieldset>
        <div className="step-actions"><button className="primary" disabled={!canStart} onClick={onStart}>{busy ? '正在处理…' : check?.missing.length ? '下载所需模型并生成' : generation ? '重新生成候选' : '开始生成'}</button>{busy && <button onClick={onCancel}>取消任务</button>}
          <p className="help">修改歌词后需先保存。每次生成使用独立结果目录，保留已有正文与历史产物。</p></div>
      </section>
      <aside className="review-panel"><span className="mini-label">任务与结果</span><h2>{generation ? phaseStatus[generation.status] || generation.status : '准备好后开始生成'}</h2>
        {generation ? <>
          {generation.status==='interrupted' && <p className="warning">上次生成意外中断。检查素材和模型后，点击「重新生成候选」重试。已有伴奏和人声通过校验后会自动复用。</p>}
          {stale && <p className="warning">当前素材、歌词或导入时间轴与这份结果不一致。以下显示历史候选，请为当前输入重新生成。</p>}
          <ol className="phase-list">{generation.phases.map(p=><li key={p.id}><strong>{p.label}</strong><span className={'badge phase-'+p.status}>{phaseStatus[p.status] || p.status}</span>{p.message && <p>{p.message}</p>}</li>)}</ol>
          {generation.error && generation.status!=='interrupted' && <p className="warning">{generation.error}</p>}
          {generation.artifacts.length > 0 && <p className="help">已保存：{generation.artifacts.map(a=>a.name==='instrumental.wav'?'伴奏':'人声').join('、')}</p>}
          {generation.lines.some(line=>line.timing?.issues?.length)&&<p className="warning">对齐提示：{Object.entries(generation.lines.reduce((counts,line)=>{for(const issue of line.timing?.issues||[])counts[issue]=(counts[issue]||0)+1;return counts;},{} as Record<string,number>)).map(([issue,count])=>`${issueLabel(issue)} ×${count}`).join('，')}。请在校对页逐句确认，模型精度不会因为提示变多而自动变准。</p>}
          <div className="review-actions"><button className="primary" disabled={!desktop||busy||generation.status==='running'||!!stale} onClick={onReview}>进入逐句校对 →</button><button disabled={!desktop} onClick={onReveal}>在{window.kana?.fileManager || 'Finder'}中查看结果</button></div>
          <p className="help">{busy ? (progress || '正在处理当前阶段。分离和对齐可能持续几分钟，右侧状态会更新。') : '生成已结束。进入校对可播放视频、修改时间和读音，再保存并导出。'}</p>
        </> : <><p>先检查视频、歌词和处理选项，再开始生成。没有歌词时请返回上一步准备。</p><div className="next-step"><strong>已有歌词始终保留原文</strong><p>实验模式可用本地听写辅助定位。更改样式不需要重跑音频识别。</p></div></>}
      </aside>
    </div>
    {generation && <section className="editor-panel generated-results"><h2>生成结果 · {generation.lines.length} 行</h2><p className="help">保留重复段落与原始歌词。点击「进入逐句校对」可修改时间、正文和平假名。</p>
      <div className="generated-lines">{generation.lines.map((line,i)=><div className={'generated-line'+(line.paragraphBreakBefore?' paragraph-break':'')} key={line.id}>
        <span className="line-number">{i+1}</span>
        <div className="generated-reading"><RubyLine line={line}/>{line.translation && <p className="help">{line.translation}</p>}
          {line.readingChanges?.map(change=>{
            const applied=line.readings?.some(r=>r.start===change.start&&r.end===change.end&&r.reading===change.reading);
            return <div key={change.start}><small className={applied?'corrected':''}>{applied?'自动修正':change.retain?'保留原读音':'待试听'} · {change.word}　{change.before} → {change.reading}</small><ReadingEvidence change={change}/></div>;
          })}
        </div>
        <div className="line-timing">{line.timing ? <><span>{line.timing.valid && line.timing.startUs!==null && line.timing.endUs!==null ? `${formatTime(line.timing.startUs)} – ${formatTime(line.timing.endUs)}` : '时间无效'}</span>{line.timing.location && <small>原 {formatTime(line.timing.location.original.startUs)} – {formatTime(line.timing.location.original.endUs)}</small>}<small>{line.timing.issues.includes('vocal-location-uncertain') ? '保留原时间 · 待试听' : line.timing.location ? '全曲定位 · 待试听' : line.timing.valid ? '待校对' : '需重新对齐'}{line.timing.issues.includes('zero-duration-token') ? ' · 含零时长片段' : ''}</small></> : <span>尚无时间</span>}</div>
      </div>)}</div></section>}
  </>;
}
