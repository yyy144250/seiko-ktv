/**
 * 桌面 UI 入口与工作室主状态机。
 *
 * Electron preload 把主进程能力挂到 `window.kana`。本文件几乎所有持久化、选文件、
 * 模型调用、生成、校对保存和导出都通过 `window.kana` 发 IPC。浏览器预览没有
 * `window.kana`，只能改本地 state。
 *
 * React：`Studio` 用 `useState` 在项目库和工作室之间切换。`App` 持有工作区、
 * 页面、草稿、校对、忙碌状态；多个 `useEffect` 负责加载工作区、订阅进度、
 * 切页滚顶、任务计时、离开页面前拦截，以及脏数据自动保存。
 */
import { createRoot } from 'react-dom/client';
import { useEffect, useMemo, useRef, useState } from 'react';
import {looksLikeLrc,parseLrc} from '../shared/lrc.mjs';
import type { Candidate, ProfileInput, Workspace, GenerationOptions, Review, ReviewMedia, LocalModels, LyricSearch, LayoutPreview } from './types';
import {compareLyrics} from '../shared/lyric-compare.mjs';
import { unwrap } from './types';
import { JobProgress, MediaStep, ProcessingStep, WorkflowNav, workflowLabels } from './Workflow';
import type { WorkflowPage } from './Workflow';
import {ReviewStep, ExportStep} from './ReviewStep';
import './review.css';
import './style.css';
import './workflow.css';
import './studio.css';
import {Library} from './Library';
import {ClientGuide} from './ClientGuide';
import {Brand} from './Brand';
import {ASR_MODELS, DEFAULT_ASR_MODEL, canonicalAsrModel} from '../shared/models.mjs';

/** 空工作区，加载完成前作为初始 state。 */
const empty: Workspace = {version: 1, revision: 0, title: '', text: '', source: 'paste', video: null, profiles: [], candidates: []};
/** 模型配置表单的空白值。 */
const freshProfile: ProfileInput = {name: '', baseUrl: '', model: '', kind: 'text', apiKey: ''};

/**
 * 根组件。桌面模式先显示项目库；浏览器预览直接进入工作室。
 * `editing` 为 true 时渲染 `App`。
 */
function Studio(){
  const [editing,setEditing]=useState(!window.kana);
  return editing?<App back={()=>setEditing(false)}/>:<Library enter={()=>setEditing(true)}/>;
}
/** 工作室：五步流程 + 模型设置。`back` 返回项目库。 */
function App({back}:{back:()=>void}) {
  const api = window.kana;
  const [workspace, setWorkspace] = useState<Workspace>(empty);
  const [page, setPage] = useState<WorkflowPage | 'settings'>('media');
  const [settingsReturn, setSettingsReturn] = useState<WorkflowPage>('media');
  const [tab, setTab] = useState<'paste' | 'model' | 'video' | 'website'>('paste');
  const [models,setModels]=useState<LocalModels|null>(null),[search,setSearch]=useState<LyricSearch|null>(null),[sourceUrl,setSourceUrl]=useState('');
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [source, setSource] = useState('paste');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [choosingVideo, setChoosingVideo] = useState(false);
  const [generationOptions, setGenerationOptions] = useState<GenerationOptions>({align: true, audio: 'separate', model: DEFAULT_ASR_MODEL});
  const [progress, setProgress] = useState('');
  const [progressRatio, setProgressRatio] = useState<number|null>(null);
  const [jobStarted, setJobStarted] = useState<number|null>(null);
  const [now, setNow] = useState(Date.now());
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [candidateBase, setCandidateBase] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [textModel, setTextModel] = useState('');
  const [audioModel, setAudioModel] = useState('local');
  const [localModel, setLocalModel] = useState(DEFAULT_ASR_MODEL);
  const fileManager = api?.fileManager || 'Finder';
  const [allowUpload, setAllowUpload] = useState(false);
  const [instructions, setInstructions] = useState('整理日语歌词，每句一行；保留重复段，无法确定的内容不要补写。');
  const [form, setForm] = useState<ProfileInput>({...freshProfile});
  const [saving, setSaving] = useState(false);
  const [review, setReview] = useState<Review|null>(null);
  const [reviewMedia, setReviewMedia] = useState<ReviewMedia|null>(null);
  const [engineLayout, setEngineLayout] = useState<LayoutPreview|null>(null);
  const [layoutPending, setLayoutPending] = useState(false);
  const layoutSeq = useRef(0);
  const [lyricSource, setLyricSource] = useState<'utaten'|'jlyric'>('utaten');
  const [artist, setArtist] = useState('');
  const [compareText, setCompareText] = useState('');
  const [ready, setReady] = useState(!api);
  const [agentStatus, setAgentStatus] = useState<{active:boolean;message?:string}|null>(null);
  const file = useRef<HTMLInputElement>(null);
  // 挂载时加载工作区，并订阅任务进度与生成状态。卸载时取消订阅。
  useEffect(() => {
    if (!api) return;
    unwrap(api.load()).then(data => {
      setWorkspace(data); setText(data.text); setTitle(data.title); setSource(data.source);
      setPage(data.generation ? 'processing' : data.video ? 'lyrics' : 'media');
      if (data.generation?.options?.model) setGenerationOptions(current => ({...current, smartAlignment:undefined, vocalLocation:false, moraAlignment:false, moraMode:'guarded', ...data.generation!.options, model: canonicalAsrModel(data.generation!.options.model) || DEFAULT_ASR_MODEL}));
      if (data.candidates.length) setCandidate(data.candidates[data.candidates.length-1]);
      setTextModel(data.profiles.find(p => p.kind === 'text')?.id || '');
      setReady(true);
    }).catch(e => setError(e.message));
    const offProgress = api.onProgress(value => {
      if (typeof value === 'string') { setProgress(value); setProgressRatio(null); return; }
      setProgress(value.message || '');
      setProgressRatio(typeof value.ratio === 'number' ? value.ratio : null);
    });
    const offGeneration = api.onGeneration(generation => {
      setWorkspace(current => ({...current, generation, review:undefined, recoveredFromBackup:false}));
      setReview(null); setReviewMedia(null); setEngineLayout(null);
    });
    const offAgent = api.onAgent(value => setAgentStatus(value.active ? value : null));
    const offAgentReload = api.onAgentReload(data => {
      setWorkspace(data); setText(data.text); setTitle(data.title); setSource(data.source);
      setReview(data.review || null);
      setEngineLayout(null);
      if (!data.review) setReviewMedia(null);
      if (data.generation?.options?.model) setGenerationOptions(current => ({...current, smartAlignment:undefined, vocalLocation:false, moraAlignment:false, moraMode:'guarded', ...data.generation!.options, model: canonicalAsrModel(data.generation!.options.model) || DEFAULT_ASR_MODEL}));
      setPage(current => {
        if ((current === 'review' || current === 'export') && data.review && data.generation) return current;
        if (data.generation) return 'processing';
        if (data.video) return current === 'media' ? 'media' : 'lyrics';
        return 'media';
      });
      if (data.review && data.generation) {
        void unwrap(api.reviewMedia({generationId: data.generation.id})).then(setReviewMedia).catch(() => setReviewMedia(null));
        void refreshLayout(data.generation.id);
      }
    });
    return () => { offProgress(); offGeneration(); offAgent(); offAgentReload(); };
  }, []);
  useEffect(()=>{window.scrollTo(0,0);},[page]);
  // 忙碌或正在选视频时记下任务开始时间，供进度条显示已用时。
  useEffect(()=>{
    if(busy||choosingVideo){setJobStarted(current=>current??Date.now());return;}
    setJobStarted(null);
  },[busy,choosingVideo]);
  useEffect(()=>{
    if(!jobStarted)return;
    const timer=window.setInterval(()=>setNow(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[jobStarted]);
  const elapsedMs=jobStarted?Math.max(0,now-jobStarted):0;
  // dirty-state：校对草稿与已保存快照的 JSON 不一致即视为未保存。
  const reviewDirty = !!review && JSON.stringify(review)!==JSON.stringify(workspace.review);
  // dirty-state：歌词正文、标题或来源相对工作区有改动。
  const dirty = workspace.text !== text || workspace.title !== title || workspace.source !== source;
  const savedProfile = workspace.profiles.find(p => p.id === form.id);
  // dirty-state：模型表单有新密钥、勾选清除，或字段相对已保存配置有变化。
  const profileDirty = Boolean(form.apiKey || form.clearKey || (savedProfile
    ? form.name !== savedProfile.name || form.baseUrl !== savedProfile.baseUrl || form.model !== savedProfile.model || form.kind !== savedProfile.kind
    : form.name || form.baseUrl || form.model));
  // 有未保存修改或任务进行中时，拦截关闭窗口。
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => { if (dirty || reviewDirty || profileDirty || busy || saving || choosingVideo) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty, reviewDirty, profileDirty, busy, saving, choosingVideo]);
  useEffect(() => { void api?.setDirty(dirty || reviewDirty || profileDirty); }, [api, dirty, reviewDirty, profileDirty]);
  const durationUs=workspace.video?.metadata?.durationUs;
  const lrc=useMemo(()=>{
    if(source!=='paste' || !looksLikeLrc(text)) return null;
    if(!durationUs) return {notice:'检测到 LRC，导入 MV 后将解析时间轴。'};
    try {return {parsed:parseLrc(text,durationUs)};}
    catch(error) {return {error:(error as Error).message};}
  },[text,source,durationUs]);
  const lines = (lrc?.parsed?.text??text).split('\n').filter(x => x.trim());
  const profiles = workspace.profiles;
  const selectedTextModel = profiles.find(p => p.id === textModel);
  const selectedAudioModel = profiles.find(p => p.id === audioModel);
  /** 切页。进入校对/导出前先打开 Review；进入设置时记住返回页。 */
  function navigate(next: WorkflowPage | 'settings') {
    if (next === 'settings' && page !== 'settings') setSettingsReturn(page);
    if(next==='review'||next==='export') { void enterReview(next); return; }
    setPage(next);
  }
  /**
   * 后台计算与成片一致的预览坐标。不占用 busy，校对页可以先用近似排版继续改。
   * 后一次请求会让前一次的结果作废，避免旧 revision 的坐标盖住新稿。
   */
  async function refreshLayout(generationId:string) {
    if(!api)return;
    const seq=++layoutSeq.current;
    setLayoutPending(true);
    try{
      const layout=await unwrap(api.reviewLayout({generationId}));
      if(seq===layoutSeq.current)setEngineLayout(layout);
    }catch{
      if(seq===layoutSeq.current)setEngineLayout(null);
    }finally{
      if(seq===layoutSeq.current)setLayoutPending(false);
    }
  }
  /** 打开校对草稿和预览媒体。先进入校对页，排版在后台计算。歌词未保存时拒绝进入。 */
  async function enterReview(target:'review'|'export'='review') {
    if(!api||!workspace.generation||busy)return;
    if(dirty){setError('请先保存歌词；如果正文已变化，需要重新生成后校对');return;}
    setBusy(true);setProgress('正在打开校对…');setProgressRatio(null);
    let generationId='';
    await action(async()=>{
      const data=await unwrap(api.openReview({generationId:workspace.generation!.id}));
      generationId=data.generationId;
      if(review?.generationId!==data.generationId) {
        const media=await unwrap(api.reviewMedia({generationId:data.generationId}));
        setWorkspace(current=>({...current,review:data}));setReview(data);setReviewMedia(media);
      }
      setPage(target);
    });
    setBusy(false);
    if(generationId)void refreshLayout(generationId);
  }
  /**
   * 保存校对。若保存期间用户又改了 review，只更新 revision，避免覆盖新编辑。
   * 保存成功后立刻返回，预览排版在后台刷新。
   */
  async function saveReview(continueToExport=false) {
    if(!api||!review||busy)return false;
    let success=false;
    let generationId='';
    setSaving(true);
    await action(async()=>{
      const updated=await unwrap(api.saveReview(review));
      generationId=updated.generationId;
      setWorkspace(current=>({...current,review:updated,recoveredFromBackup:false}));setReview(current=>current===review?updated:current&&{...current,revision:updated.revision});
      success=true;
      setNotice('校对已保存，不需要重新运行生成任务');
      setEngineLayout(null);
      if(continueToExport)setPage('export');
    });
    setSaving(false);
    if(success&&generationId)void refreshLayout(generationId);
    return success;
  }
  /** 导出成片。校对仍 dirty 时直接返回。 */
  async function exportReview(allowUnreviewed:boolean) {
    if(!api||!review||reviewDirty||busy)return;
    setBusy(true);setProgress('正在准备导出…');setProgressRatio(null);
    await action(async()=>{
      const record=await unwrap(api.exportReview({generationId:review.generationId,revision:review.revision,allowUnreviewed}));
      if(record){setWorkspace(current=>({...current,exportRecord:record}));setNotice('视频已导出');}
    });
    setBusy(false);
  }
  /** 只核对已保存版本，建议由校对页显式采用。 */
  async function alignMora(){
    if(!api||!review||reviewDirty||busy)return null;
    setBusy(true);setError('');setNotice('');setProgress('正在计算音拍…');
    try{return await unwrap(api.alignMora({generationId:review.generationId,revision:review.revision}));}
    catch(error){fail(error);return null;}finally{setBusy(false);}
  }
  async function checkReadings(){
    if(!api||!review||reviewDirty||busy)return null;
    setBusy(true);setError('');setNotice('');setProgress('正在核对平假名…');
    try{
      const {generationId,revision}=review;
      const report=await unwrap(api.checkReadings({generationId,revision}));
      setWorkspace(current=>({...current,reviewReadingCheck:{generationId,revision,report}}));
      return report;
    }finally{setBusy(false);}
  }
  async function refineLine(lineId:string,lastId?:string){
    if(!api||!review||reviewDirty||busy)return null;
    setBusy(true);setError('');
    try{return await unwrap(api.refineLine({generationId:review.generationId,revision:review.revision,lineId,lastId}));}
    catch(error){fail(error);return null;}finally{setBusy(false);}
  }
  /** 选择并导入 MV。歌词或校对未保存时拒绝更换。 */
  async function chooseVideo() {
    if (!api) return;
    if(reviewDirty||dirty){setError('请先保存歌词和校对，再更换视频');return;}
    setError(''); setNotice('');
    try {
      const picked = await unwrap(api.pickVideos());
      if (!picked?.length) return;
      setChoosingVideo(true);
      setProgress(picked.length>1 ? `已选择 ${picked.length} 个视频，开始检测…` : `已选择 ${picked[0]}，开始检测…`);
      setProgressRatio(0);
      await action(async () => {
        const updated = await unwrap(api.chooseVideo());
        if (!updated) return;
        if(!title)setTitle(updated.title);
        setWorkspace(updated); setText(updated.text);
        setAllowUpload(false); setReplace(false);
        setNotice(text.trim() ? 'MV 已导入，已有歌词已保留，请确认歌曲和版本一致' : 'MV 已导入，下一步准备歌词');
      });
    } catch (e) { fail(e); }
    setChoosingVideo(false);
  }
  /** 重新探测当前视频元数据。 */
  async function relocateVideo() {
    if (!api) return;
    if(reviewDirty||dirty){setError('请先保存歌词和校对，再重新定位视频');return;}
    await action(async () => {
      const updated = await unwrap(api.relocateVideo());
      setWorkspace(updated);
      if(updated.video?.missing) setNotice('仍未找到可用视频');
      else setNotice(updated.generation ? '视频已重新定位，原生成结果仍可继续校对' : '视频已重新定位。文件内容已变化，需要重新生成');
    });
  }
  async function importInstrumental() {
    if (!api) return;
    await action(async () => {
      const updated = await unwrap(api.importInstrumental());
      setWorkspace(updated);
      if (updated.importedInstrumental) setGenerationOptions(current => ({...current, audio: 'imported'}));
      setNotice(updated.importedInstrumental ? `已导入伴奏：${updated.importedInstrumental.name}` : '未选择伴奏');
    });
  }
  async function inspectVideo() {
    if (!api) return;
    setChoosingVideo(true);
    setProgress('开始检测素材…');
    setProgressRatio(0);
    await action(async () => {
      const video = await unwrap(api.inspectVideo());
      setWorkspace(current => ({...current, video}));
      setAllowUpload(false); setReplace(false);
      setNotice('素材检测完成');
    });
    setChoosingVideo(false);
  }
  async function acknowledgeRecovery() {
    const projectId=workspace.projectId;
    if (!api || !projectId || busy || saving) return;
    await action(async()=>{
      await unwrap(api.acknowledgeRecovery({projectId}));
      setWorkspace(current=>({...current,recoveredFromBackup:false}));
    });
  }
  async function restoreGeneration() {
    const projectId=workspace.projectId, generationId=workspace.generation?.id;
    if (!api || !projectId || !generationId || busy || saving || dirty || reviewDirty || profileDirty) return;
    setBusy(true); setProgress('正在核对原视频和上一版生成记录…'); setProgressRatio(null);
    await action(async()=>{
      const restored=await unwrap(api.restoreGeneration({projectId,generationId}));
      setWorkspace(restored);
      setReview(null); setReviewMedia(null); setEngineLayout(null);
      if (restored.generation) setGenerationOptions({...restored.generation.options,
        model:canonicalAsrModel(restored.generation.options.model)||DEFAULT_ASR_MODEL});
      setNotice(restored.review?'已恢复上一版生成结果和校对稿，可继续逐句校对':'已恢复上一版生成结果，可进入校对');
    });
    setBusy(false);
  }
  /** 启动生成。歌词未保存或校对 dirty 时拒绝。 */
  async function startGeneration() {
    if (!api || !workspace.video || dirty || busy) return;
    if(reviewDirty){setError('校对页有未保存修改，请先保存校对再重新生成');return;}
    setBusy(true); setProgress('正在确认生成素材…'); setProgressRatio(null);
    await action(async () => {
      const generation = await unwrap(api.startGeneration({videoId: workspace.video!.id, revision: workspace.revision, text, options: generationOptions}));
      setWorkspace(current => ({...current, generation}));
      setNotice(generation.status === 'needs-review' ? '生成结果已保存，请检查读音与时间候选' : '本次任务已结束，详情见各阶段状态');
    });
    setBusy(false);
  }
  function fail(e: unknown) { setError(e instanceof Error ? e.message : '操作失败'); }
  /** 统一清提示、跑异步操作、把异常写到 error。 */
  async function action(fn: () => Promise<void>) { setError(''); setNotice(''); try { await fn(); } catch(e) { fail(e); } }
  /**
   * 保存歌词草稿。浏览器预览只写入内存。保存期间若用户继续输入，不覆盖正在编辑的 text/title。
   */
  async function save() {
    let success = false;
    setSaving(true);
    await action(async () => {
      if (!api) { setWorkspace({...workspace, text, title, source}); setNotice('已保存到当前预览会话；关闭页面后不会保留'); success = true; return; }
      const updated = await unwrap(api.saveDraft({revision: workspace.revision, text, title, source}));
      setWorkspace(current => ({...current, revision: updated.revision, text: updated.text, title: updated.title, source: updated.source, generation:updated.generation, importedSubtitles:updated.importedSubtitles, recoveredFromBackup:updated.recoveredFromBackup}));
      setText(current => current === text ? updated.text : current);
      setTitle(current => current === title ? updated.title : current);
      setNotice(lrc?.parsed ? 'LRC 已保存，正文和时间轴已分开。' : '歌词草稿已保存到本机工作区');
      success = true;
    });
    setSaving(false);
    return success;
  }
  /** 进入生成步。有未保存歌词时先保存。 */
  async function continueToProcessing() {
    if (!workspace.video || !text.trim() || busy || saving) return;
    if (dirty && !await save()) return;
    setPage('processing');
  }
  /** 导入 TXT。浏览器预览走隐藏 file input。 */
  async function importText() {
    if (!api) { file.current?.click(); return; }
    await action(async () => { const value = await unwrap(api.importText()); if (value !== null) {setText(value); setSource('paste');} });
  }
  /** 导入带时间轴的字幕。未保存的歌词或校对会阻止导入。 */
  async function importSubtitles(){
    if(!api||busy)return;
    if(dirty||reviewDirty){setError('请先保存当前歌词和校对，再导入时间轴字幕');return;}
    await action(async()=>{const data=await unwrap(api.importSubtitles());if(!data)return;setWorkspace(data);setText(data.text);setSource(data.source);setReview(null);setReviewMedia(null);setNotice(data.importedSubtitles?.warning||'字幕已导入');});
  }
  /** 列出或安装本地模型。 */
  async function modelAction(id?:string){
    if(!api||busy)return;setBusy(true);
    setProgress(id?'正在下载并安装本地模型…':'正在检查本地模型…');setProgressRatio(null);
    await action(async()=>{setModels(await unwrap(id?api.installModel({id}):api.listModels()));setNotice(id?'模型已安装，可用于本地处理':'模型状态已刷新');});setBusy(false);
  }
  /**
   * 搜索或抓取网站歌词。抓取时记下当时正文到 `candidateBase`，便于提示「正文已变化」。
   */
  async function lookupLyrics(url?:string){
    if(!api||busy)return;setBusy(true);const captured=text;
    await action(async()=>{if(url){const result=await unwrap(api.fetchLyrics({url,text:captured}));setCandidate(result);setCandidateBase(captured);setReplace(false);}
      else {const value=await unwrap(api.searchLyrics({title,artist,source:lyricSource}));setSearch(value);if(value.status==='source-unavailable')setNotice('网站暂时不可用，可以切换粘贴歌词或从音轨听写');}});setBusy(false);
  }
  async function exportSidecar(kind:'ass'|'srt'|'instrumental'){
    if(!api||!review||reviewDirty||busy)return;
    setBusy(true);
    await action(async()=>{
      const record=await unwrap(api.exportSidecar({generationId:review.generationId,revision:review.revision,kind}));
      if(record)setNotice(`已导出 ${record.name}`);
    });
    setBusy(false);
  }
  async function testProfile(id:string){if(!api||busy)return;setBusy(true);await action(async()=>{const result=await unwrap(api.testProfile({id}));setNotice(result.message);});setBusy(false);}
  /** 保存模型配置。浏览器预览拒绝保存密钥。 */
  async function saveProfile() {
    setSaving(true);
    await action(async () => {
      if (!api) throw new Error('模型配置需在桌面应用中保存；浏览器预览不接收或保存密钥');
      const list = await unwrap(api.saveProfile(form));
      setWorkspace(current => ({...current, profiles: list})); setForm({...freshProfile});
      if (!textModel) setTextModel(list.find(p => p.kind === 'text')?.id || '');
      setNotice('模型配置已保存；如填写了密钥，已使用系统钥匙串加密保护');
    });
    setSaving(false);
  }
  /**
   * 生成歌词候选。结果只写入 `candidate`，不自动覆盖正文。
   * `capturedText` 记录任务开始时的正文，供应用前比较。
   */
  async function generate(mode: 'text' | 'audio') {
    const capturedText = text;
    setBusy(true); setReplace(false); setProgress('');
    await action(async () => {
      if (!api) throw new Error('请从桌面应用调用模型或处理视频');
      const result = mode === 'text' ? await unwrap(api.generate({profileId: textModel, title, instructions, text: capturedText}))
        : await unwrap(api.transcribe({videoId: workspace.video!.id, profileId: audioModel, localModel, text: capturedText, allowAudioUpload: allowUpload}));
      setCandidate(result); setCandidateBase(capturedText);
      setNotice('候选已生成并单独保存，请检查后再应用到歌词');
    });
    setBusy(false);
  }
  // 候选应用规则：听写结果必须对应当前 MV；正文非空时必须勾选替换；忙碌中不可应用。
  const wrongVideoCandidate = candidate?.source === 'asr' && candidate.details.videoId !== workspace.video?.id;
  const canApply = candidate && (!text.trim() || replace) && !busy && !wrongVideoCandidate;
  const pendingSave=useRef('');
  // autosave：就绪且非忙碌时，脏草稿或脏校对在 1200ms 后自动保存。
  // `pendingSave` 记住已排队的快照，避免同一内容重复提交。
  useEffect(()=>{
    if(!ready||!api||busy||saving||choosingVideo||agentStatus?.active||lrc?.error||(!dirty&&!reviewDirty))return;
    const key=JSON.stringify([workspace.revision,text,title,source,review]);
    if(pendingSave.current===key)return;
    const timer=setTimeout(()=>{
      pendingSave.current=key;
      if(dirty)void save();else void saveReview();
    },1200);
    return ()=>clearTimeout(timer);
  },[ready,busy,saving,choosingVideo,agentStatus,dirty,reviewDirty,text,title,source,review,workspace.revision,lrc]);
  /** 返回项目库。模型设置未保存则拦截；歌词/校对 dirty 时先保存。 */
  async function goHome(){
    if(profileDirty){setError('请先保存或取消模型设置');return;}
    if(dirty||reviewDirty){
      if(dirty&&!await save())return;
      if(reviewDirty&&!await saveReview())return;
    }
    back();
  }
  return <div className="shell">
    <aside className="sidebar">
      <Brand/>
      <fieldset className="library" disabled={!api||!ready||busy||saving||choosingVideo||!!agentStatus?.active}>
        <button onClick={goHome}>← 我的项目</button>
        <strong>{workspace.projectName}</strong>
        <button onClick={()=>action(async()=>{await unwrap(api!.project({action:'reveal',id:workspace.projectId}));})}>在{fileManager}中打开</button>
      </fieldset>
      <WorkflowNav page={page} hasVideo={Boolean(workspace.video)} canReview={Boolean(workspace.generation?.lines.length)&&workspace.generation?.status!=='running'&&!busy&&!agentStatus?.active} onNavigate={navigate}/>
      <div className="sidebar-note"><span className="dot"/> {dirty||reviewDirty||profileDirty?'有未保存的更改':saving?'保存中…':'已保存到本机'}</div>
      <div className="build-label">开发预览 {__APP_VERSION__}</div>
    </aside>
    <main>
      <header><div className="breadcrumb">工作室 <span>/</span> {page === 'settings' ? '模型设置' : workflowLabels[page]}</div><div className="location"><ClientGuide/><div className="status">{api ? '桌面模式' : '浏览器界面预览'}</div></div></header>
      {!api && <div className="preview-note">此页面用于预览交互。桌面应用支持本机保存、密钥保护和实际模型调用。</div>}
      {agentStatus?.active && <div role="status" className="notice">{agentStatus.message || 'AI 正在操作当前项目'}。完成后界面会自动刷新。</div>}
      {workspace.recoveredFromBackup && <div className="recovery-banner" role="status">
        <span>项目文件损坏或缺失，已恢复上一次备份。请核对最近的歌词和校对修改。</span>
        <button disabled={busy||saving||!!agentStatus?.active} onClick={acknowledgeRecovery}>已核对</button>
      </div>}
      {page==='processing' && !busy && workspace.generation?.previousId &&
        ['interrupted','cancelled','failed','partial'].includes(workspace.generation.status) &&
        <div className="recovery-banner" role="status">
          <span>本次生成未全部完成。可以重新生成，也可以恢复上次的结果和已保存的校对稿。</span>
          <button disabled={dirty||reviewDirty||profileDirty||saving||!!agentStatus?.active} onClick={restoreGeneration}>恢复上一版</button>
        </div>}
      {error && <div role="alert" className="notice error">{error}<button aria-label="关闭错误" onClick={() => setError('')}>×</button></div>}
      {notice && <div role="status" className="notice">{notice}<button aria-label="关闭提示" onClick={() => setNotice('')}>×</button></div>}
      {choosingVideo && <JobProgress message={progress||'正在检测素材，请稍候…'} elapsedMs={elapsedMs} ratio={progressRatio} onCancel={()=>action(async()=>{await unwrap(api!.cancel());})}/>}
      {busy && page !== 'processing' && page !== 'lyrics' && page !== 'export' && <JobProgress message={progress || '任务处理中…'} elapsedMs={elapsedMs} ratio={progressRatio} onCancel={()=>action(async()=>{await unwrap(api!.cancel());})}/>}
      {page === 'media' ? <MediaStep video={workspace.video} ready={ready} busy={busy || choosingVideo || !!agentStatus?.active} desktop={Boolean(api)} onChoose={chooseVideo} onInspect={inspectVideo} onRelocate={relocateVideo} onContinue={()=>setPage('lyrics')}/>
      : page === 'processing' ? <ProcessingStep revision={workspace.revision} checkGeneration={api?.checkGeneration}
          onModels={()=>{navigate('settings'); void modelAction();}} video={workspace.video} text={text} lineCount={lines.length} dirty={dirty} busy={busy || choosingVideo || !!agentStatus?.active} desktop={Boolean(api)} options={generationOptions} onOptions={setGenerationOptions} generation={workspace.generation} progress={progress} elapsedMs={elapsedMs} ratio={progressRatio} importedInstrumental={workspace.importedInstrumental} onStart={startGeneration} onCancel={()=>action(async()=>{await unwrap(api!.cancel());})} onReveal={()=>action(async()=>{await unwrap(api!.revealGeneration({id:workspace.generation!.id}));})} onSave={save} onInspect={inspectVideo} onImportInstrumental={importInstrumental} onLyrics={()=>setPage('lyrics')} onMedia={()=>setPage('media')} onReview={()=>enterReview()}/>
      : page === 'review' && review ? <ReviewStep key={review.generationId} savedReadingCheck={workspace.reviewReadingCheck} readingSummary={workspace.generation?.readingCheck} generated={workspace.generation?.lines} review={review} media={reviewMedia} duration={workspace.video!.metadata!.durationUs} videoWidth={workspace.video?.metadata?.width} videoHeight={workspace.video?.metadata?.height} busy={busy||saving||!!agentStatus?.active} dirty={reviewDirty} engineLayout={reviewDirty?null:engineLayout} layoutPending={layoutPending&&!reviewDirty} onChange={setReview} onSave={()=>saveReview()} onContinue={()=>saveReview(true)} onRefine={refineLine} onAlignMora={alignMora} progress={progress} onCancel={()=>action(async()=>{await unwrap(api!.cancel());})} onCheckReadings={checkReadings}/>
      : page === 'export' && review ? <ExportStep review={review} duration={workspace.video!.metadata!.durationUs} busy={busy||saving||!!agentStatus?.active} dirty={reviewDirty} progress={progress} lastExport={workspace.exportRecord} hasInstrumental={Boolean(reviewMedia?.instrumental)} onChange={setReview} onSave={()=>saveReview()} onExport={exportReview} onExportSidecar={exportSidecar} onReveal={()=>action(async()=>{await unwrap(api!.revealExport());})} onBack={()=>setPage('review')}/>
      : page === 'lyrics' ? <fieldset className="lyrics-lock" disabled={!!agentStatus?.active}>
        <section className="page-heading"><div><p className="eyebrow">STEP 02 · LYRICS</p><h1>准备这支 MV 的歌词</h1><p>先确定唱的内容，下一步再生成字幕时间、平假名和伴奏。</p></div><button disabled={!ready || saving || !dirty || !!agentStatus?.active} onClick={save}>{saving ? '保存中…' : dirty ? '保存草稿' : '草稿已保存'}</button></section>
        <div className="project-context"><div><span>当前 MV</span><strong>{workspace.video?.name}</strong></div><button className="text-button" onClick={()=>setPage('media')}>返回素材步骤</button></div>
        <div className="workspace-grid">
          <section className="editor-panel">
            <label className="label" htmlFor="song-title">歌曲信息 <span>选填</span></label>
            <input id="song-title" placeholder="歌名 / 歌手 / 版本" maxLength={300} value={title} onChange={e => setTitle(e.target.value)}/>
            <div className="tabs" role="tablist" aria-label="歌词来源">
              {([['paste','粘贴歌词'],['website','查找歌词'],['model','模型辅助'],['video','从音轨听写']] as const).map(([id,label]) => <button role="tab" aria-selected={tab===id} className={tab===id?'selected':''} key={id} onClick={() => setTab(id)}>{label}</button>)}
            </div>
            {tab === 'paste' && <div className="source-info"><p>每句一行，空行分段。可直接粘贴 LRC，自动识别时间轴。</p><button className="text-button" onClick={importText}>导入 TXT</button><button className="text-button" disabled={!api||busy} onClick={importSubtitles}>导入 SRT / LRC / ASS</button><input ref={file} hidden type="file" accept=".txt" onChange={e => action(async () => { const f=e.target.files?.[0]; if(f) {if(f.size>400000) throw new Error('文件过大');setText(await f.text());setSource('paste');} })}/></div>}
            {tab === 'model' && <div className="source-box">
              <div className="field-row"><label className="label" htmlFor="text-model">文本模型</label><button className="text-button" onClick={() => navigate('settings')}>配置模型 ↗</button></div>
              <select id="text-model" value={textModel} onChange={e => setTextModel(e.target.value)}><option value="">选择已配置的文本模型</option>{profiles.filter(p=>p.kind==='text').map(p=><option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}</select>
              <label className="label" htmlFor="instructions">希望模型做什么</label><textarea id="instructions" className="instructions" maxLength={4000} value={instructions} onChange={e=>setInstructions(e.target.value)}/>
              <p className="help">{selectedTextModel ? `将向 ${new URL(selectedTextModel.baseUrl).host} 发送歌曲信息、要求及下方歌词，不发送视频。` : '文字模型可整理、纠错或提出草稿；识别演唱请使用音频模型。'} 只提供歌名时，返回内容需核实。</p>
              <button className="primary" disabled={busy || !api || !textModel || (!title.trim()&&!text.trim())} onClick={()=>generate('text')}>生成歌词候选</button>
            </div>}
            {tab==='website'&&<div className="source-box"><p className="help">可查询 UtaTen 或 J-Lyric。先核对歌手和版本，再读取候选。仅发送歌名和歌手，不上传视频。</p>
              <div className="stage-grid"><label className="stage-field">来源<select value={lyricSource} onChange={e=>setLyricSource(e.target.value as 'utaten'|'jlyric')}><option value="utaten">UtaTen</option><option value="jlyric">J-Lyric</option></select></label>
              <label className="stage-field">歌手 <span>选填</span><input value={artist} onChange={e=>setArtist(e.target.value)} placeholder="用于缩小搜索范围"/></label></div>
              <button disabled={!api||busy||!title.trim()} onClick={()=>lookupLyrics()}>搜索 {lyricSource==='jlyric'?'J-Lyric':'UtaTen'}</button>{search?.status==='no-match'&&<p>未找到匹配，可粘贴歌词或从音轨听写。</p>}{search?.candidates?.map(item=><div className="model-item" key={item.url}><strong>{item.title}</strong><p>{item.artist}</p><button disabled={busy} onClick={()=>lookupLyrics(item.url)}>读取这首歌词</button></div>)}<label className="label" htmlFor="source-url">已有歌词详情链接</label><input id="source-url" value={sourceUrl} onChange={e=>setSourceUrl(e.target.value)} placeholder="https://utaten.com/lyric/…/ 或 https://j-lyric.net/artist/…"/><button disabled={!api||busy||!sourceUrl.trim()} onClick={()=>lookupLyrics(sourceUrl)}>读取链接</button></div>}
            {tab === 'video' && <div className="source-box">
              <p className="help">从当前 MV 的音轨识别歌词，不需要画面字幕。有现成歌词时，可直接粘贴后进入下一步。</p>
              <label className="label" htmlFor="audio-model">识别方式</label><select id="audio-model" value={audioModel} onChange={e=>{setAudioModel(e.target.value);setAllowUpload(false);}}><option value="local">本地识别 · 不上传音频</option>{profiles.filter(p=>p.kind==='audio').map(p=><option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}</select>
              {audioModel==='local' ? <><select aria-label="本地识别模型" value={localModel} onChange={e=>setLocalModel(e.target.value)}>{ASR_MODELS.map(model=><option key={model.id} value={model.id}>{model.name}</option>)}</select><p className="help">使用已安装的本地模型。识别结果会作为待校对候选，不自动替换歌词。</p></> : <label className="checkbox"><input type="checkbox" checked={allowUpload} onChange={e=>setAllowUpload(e.target.checked)}/>本次将提取的音频发送至 {selectedAudioModel ? new URL(selectedAudioModel.baseUrl).host : '所选服务'} 进行识别</label>}
              <button className="primary" disabled={busy || !api || !workspace.video || (audioModel!=='local'&&!allowUpload)} onClick={()=>generate('audio')}>听写歌词候选</button>
            </div>}
            <div className="field-row editor-label"><label className="label" htmlFor="lyrics">歌词正文</label><span>{lines.length} 行 · {source==='asr'?'音频识别':source==='model'?'模型候选':'手动编辑'}</span></div>
            {lrc?.error ? <p role="alert" className="warning">{lrc.error}。尚未保存，请修改后重试。</p>
              : lrc ? <p role="status" className="help">{lrc.parsed?.warning??lrc.notice}</p>
              : workspace.importedSubtitles && (workspace.text!==text
                ? <p className="warning">正文已改动，保存后会移除导入时间轴。可在逐句校对时修改并保留时间。</p>
                : <div className="help"><p>{workspace.importedSubtitles.warning} 修改正文会解除时间轴关联。</p>
                  {workspace.importedSubtitles.raw && <details><summary>查看原始 LRC</summary><pre className="lrc-source">{workspace.importedSubtitles.raw}</pre></details>}</div>)}
            <textarea id="lyrics" className="lyrics-input" lang="ja" spellCheck={false} maxLength={100000} placeholder={'在这里粘贴日语歌词或 LRC\n\n没有歌词也没关系，可使用模型辅助或从音轨听写。'} value={text} onChange={e=>{setText(e.target.value);setSource('paste');}}/>
            <div className="editor-footer"><span>{dirty ? '有未保存的修改' : '当前草稿已保存'} · {text.length} 字符</span><button disabled={!text.trim() || !api} onClick={()=>action(async()=>{if(await unwrap(api!.exportText({text})))setNotice('歌词已导出');})}>导出 TXT</button></div>
            <label className="label" htmlFor="compare-lyrics">对照另一版本歌词</label>
            <textarea id="compare-lyrics" className="lyrics-input" rows={4} placeholder="粘贴现场版、专辑版或另一来源的歌词，检查是否拿错版本。" value={compareText} onChange={e=>setCompareText(e.target.value)}/>
            {compareText.trim()&&(()=>{const diff=compareLyrics(text,compareText);return <p className={diff.mismatch?'warning':'help'}>{diff.same?'两份歌词行内容一致。':`行数 ${diff.leftCount} / ${diff.rightCount}，不同 ${diff.changed.length} 行，仅当前稿 ${diff.onlyLeft.length} 行，仅对照稿 ${diff.onlyRight.length} 行。${diff.mismatch?'差异较大，可能是专辑版与现场版不一致。':''}`}</p>;})()}
          </section>
          <aside className="review-panel">
            <div className="review-heading"><span className="mini-label">候选与校对</span><h2>{candidate ? '检查模型结果' : '每种来源，都可以修改'}</h2></div>
            {busy && <div className="job-state"><span className="spinner"/><p>{progress || '正在处理…'}</p><button onClick={()=>action(async()=>{await unwrap(api!.cancel());})}>取消任务</button></div>}
            {candidate ? <>
              <div className="candidate-meta"><span className="badge">未校对</span><span>{candidate.source==='asr'?'音频识别':candidate.source==='website'?'网站歌词':'文本模型'}</span></div>{candidate.details.url&&<p className="help">来源：{candidate.details.url}</p>}
              {candidate.details.evidence==='title-only-unverified' && <p className="warning">这份结果仅依据歌曲信息生成，尚无音频或可靠歌词来源佐证。</p>}
              {candidate.details.fallback && <p className="warning">{candidate.details.fallback}</p>}
              {wrongVideoCandidate && <p className="warning">这份听写未关联到当前 MV。请重新听写，或核对后手动粘贴所需内容。</p>}
              {candidateBase !== null && candidateBase !== text && <p className="warning">正文在任务开始后已变化，应用前请比较当前内容。</p>}
              <pre className="candidate-text" lang="ja">{candidate.text}</pre>
              {text.trim() && candidate && (()=>{const diff=compareLyrics(text,candidate.text);return !diff.same?<p className="warning">与当前正文对照：行数 {diff.leftCount} / {diff.rightCount}，不同 {diff.changed.length} 行。{diff.mismatch?'差异较大，请确认是不是同一版本。':''}</p>:null;})()}
              {text.trim() && <label className="checkbox"><input type="checkbox" checked={replace} onChange={e=>setReplace(e.target.checked)}/>我已检查，使用候选替换当前正文</label>}
              <button className="primary full" disabled={!canApply} onClick={()=>{setText(candidate.text);setSource(candidate.source);setReplace(false);setNotice('候选已应用到编辑区，请检查并保存草稿');}}>应用到歌词正文</button>
              <button className="text-button full" onClick={()=>setCandidate(null)}>暂不使用</button>
            </> : <><div className="empty-symbol">♪<span>歌</span></div><p className="review-copy">手动粘贴的歌词可直接编辑。模型生成的内容会先出现在这里，由你决定是否应用。</p><div className="next-step"><strong>这一步只需准备歌词正文</strong><p>不用手动填写时间或平假名。下一步会对齐演唱、生成读音并准备伴奏，再进入校对预览。</p></div></>}
          </aside>
        </div>
        <div className="step-footer"><button onClick={()=>setPage('media')}>← 上一步：导入 MV</button><div><button className="primary" disabled={!ready || !workspace.video || !lines.length || busy || saving || !!agentStatus?.active} onClick={continueToProcessing}>{saving ? '保存中…' : '保存并继续 →'}</button><p className="help">下一步：确认字幕与伴奏的生成素材{!lines.length && ' · 请先准备歌词'}</p></div></div>
      </fieldset> : <>
        <section className="page-heading"><div><p className="eyebrow">MODEL PREFERENCES</p><h1>使用你自己的模型</h1><p>为文字整理和音频识别配置不同服务，随时切换。</p></div><button onClick={()=>setPage(settingsReturn)}>返回{workflowLabels[settingsReturn]}</button></section>
        <div className="settings-grid"><section className="editor-panel">
          <h2>{form.id ? '编辑模型配置' : '添加模型配置'}</h2><p className="help">支持兼容 Chat Completions 或 Audio Transcriptions 的服务。服务能力取决于对应接口和模型。</p>
          <label className="label" htmlFor="profile-name">配置名称</label><input id="profile-name" placeholder="例如：我的日语助手" value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/>
          <label className="label" htmlFor="profile-kind">用途</label><select id="profile-kind" value={form.kind} onChange={e=>setForm({...form,kind:e.target.value as 'text'|'audio'})}><option value="text">文本模型 · 歌词草稿、整理与纠错</option><option value="audio">音频模型 · 识别视频中的演唱</option></select>
          <label className="label" htmlFor="base-url">API Base URL</label><input id="base-url" placeholder="https://your-service.example/v1" value={form.baseUrl} onChange={e=>setForm({...form,baseUrl:e.target.value})}/>
          <label className="label" htmlFor="model-name">模型名称</label><input id="model-name" placeholder="填写服务商提供的模型 ID" value={form.model} onChange={e=>setForm({...form,model:e.target.value})}/>
          <label className="label" htmlFor="api-key">API Key <span>本机无鉴权服务可留空</span></label><input id="api-key" type="password" autoComplete="off" disabled={!api} placeholder={form.id?'留空保留原密钥；更换地址会清除旧密钥':'密钥通过系统加密保存'} value={form.apiKey} onChange={e=>setForm({...form,apiKey:e.target.value})}/>
          {form.id && <label className="checkbox"><input type="checkbox" checked={form.clearKey || false} onChange={e=>setForm({...form,clearKey:e.target.checked})}/>清除已保存密钥</label>}
          <div className="form-actions"><button className="primary" disabled={saving || !api || !form.name || !form.baseUrl || !form.model} onClick={saveProfile}>保存模型配置</button>{form.id && <button onClick={()=>setForm({...freshProfile})}>取消编辑</button>}</div>
          <p className="help">保存配置不会发送歌词或视频。调用前会显示发送内容与目标服务。模型接口的真实可用性在实际请求时检查。</p>
        </section><aside className="review-panel"><span className="mini-label">可用模型</span><h2>本地与自定义服务</h2><div className="model-item"><span className="badge">本地</span><h3>Whisper</h3><p>从视频音轨识别日语<br/>支持已安装的 large-v3 / turbo</p></div>{profiles.map(p=><div className="model-item" key={p.id}><span className="badge">{p.kind==='text'?'文本':'音频'}</span><h3>{p.name}</h3><p>{p.model}<br/>{new URL(p.baseUrl).host}<br/>{p.hasKey?'已保存密钥':'未设置密钥'}</p><button onClick={()=>setForm({id:p.id,name:p.name,baseUrl:p.baseUrl,model:p.model,kind:p.kind,apiKey:''})}>编辑配置</button><button disabled={busy} onClick={()=>testProfile(p.id)}>测试连接</button><p className="help">发送固定测试文字或一秒静音，可能产生少量服务费用。</p></div>)}<div className="next-step"><strong>本地模型管理</strong><p><button disabled={busy||!api} onClick={()=>action(async()=>{const info=await unwrap(api!.cacheInfo());setNotice(`可清理临时缓存 ${(info.bytes/1024**2).toFixed(1)} MB`);})}>查看临时缓存</button><button disabled={busy||!api} onClick={()=>action(async()=>{const info=await unwrap(api!.clearCache());if(info.cleared)setNotice(`已清理 ${(info.bytes/1024**2).toFixed(1)} MB 临时文件`);})}>清理临时缓存</button></p><p>源码版和安装版默认共用模型。首次使用时可按需下载，安装后自动继续。下载不上传歌词或视频。</p><button disabled={busy||!api} onClick={()=>modelAction()}>检查已安装模型</button>{models&&<><p>模型缓存 {(models.bytes/1024**3).toFixed(2)} GB</p>{models.models.map(m=><div className="model-item" key={m.id}><strong>{m.name}</strong><p>{m.installed?'已安装':'未安装'}</p><button disabled={busy||m.installed} onClick={()=>modelAction(m.id)}>{m.installed?'已可使用':'下载并安装'}</button></div>)}</>}</div><div className="next-step"><strong>歌词、读音和时间各有来源</strong><p>文字模型的结果会标为待核实；音频模型的时间也需校对。配置一个模型不会改变已经保存的歌词。</p></div></aside></div>
      </>}
    </main>
  </div>;
}
// 把 React 树挂到 #root。桌面窗口和浏览器预览共用这一入口。
createRoot(document.getElementById('root')!).render(<Studio/>);
