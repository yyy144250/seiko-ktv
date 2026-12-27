/**
 * 桌面渲染进程的 TypeScript 类型，以及 `window.kana` 桥接约定。
 *
 * Electron 的 preload 脚本把主进程能力挂到 `window.kana`（类型为 `KanaAPI`）。
 * React 页面只通过这个对象读写本机工作区、调用模型和生成任务；浏览器预览时
 * `window.kana` 为 `undefined`，界面进入只读预览。
 *
 * 本文件不含 React state / effect，只描述数据结构。时间单位：`*Us` 是微秒，
 * `leadInMs` 是毫秒。`Result<T>` 是 preload 统一返回值：成功 `{ok:true,value}`，
 * 失败 `{ok:false,error}`。
 */

/** 已保存的模型配置。`hasKey` 只表示钥匙串里有密钥，不把密钥明文带回 UI。 */
export type Profile = {id: string; name: string; baseUrl: string; model: string; kind: 'text' | 'audio'; hasKey: boolean};
/** 构建时注入的应用版本字符串，供侧栏展示。 */
declare global { const __APP_VERSION__:string; }
/** 歌词候选：模型整理、音轨听写或网站抓取的结果。应用前不会覆盖正文。 */
export type Candidate = {id: string; text: string; source: 'model' | 'asr' | 'website'; baseDigest?: string; createdAt: string; details: {evidence?: string; model?: string; profile?: Profile; videoName?: string; videoId?: string;url?:string;provider?:string;fallback?:string|null}};
/** 本机 ASR 模型安装状态与缓存占用。 */
export type LocalModels={models:{id:string;name:string;installed:boolean;kind:string}[];bytes:number};
/** UtaTen 歌词搜索结果。`status` 可能是命中、无匹配或源站不可用。 */
export type LyricSearch={status:string;provider?:string;candidates?:{title:string;artist:string;url:string}[]};
/** 导入 MV 后探测到的媒体元数据。`durationUs` 为微秒。 */
export type MediaMetadata = {durationUs: number; width: number; height: number; videoCodec: string; audioCodec: string | null; channels: number | null; sampleRate: number | null; byteSize: number; sha256: string};
/** 生成选项：是否对齐演唱时间、成片音轨、对齐用的本地 ASR 模型 id。 */
export type GenerationOptions = {moraMode?:'guarded'|'direct';vocalLocation?:boolean;moraAlignment?:boolean;align: boolean; smartAlignment?:boolean; audio: 'separate' | 'original' | 'imported'; model: string};
type GenerationModel = {id: string; name: string};
export type GenerationPreflight = {
  required: GenerationModel[]; missing: GenerationModel[]; message: string;
  reuseStems: boolean; useImportedTiming: boolean; canRefineLrc?:boolean; canLocateVocals?:boolean; locationModel?:{name:string; installed:boolean};
};
/** 校对/导出字幕样式。字号按 1080p 计。 */
export type ReviewStyle = {fontFamily:string;fontSizePx:number;rubySizePx:number;textColor:string;rubyColor:string;outlineColor:string;sungColor:string;safeMarginYPx:number;position:'top'|'middle'|'bottom';frame?:string;frameWidth?:number;frameHeight?:number};
/** 对齐器逐词时间，单位微秒。 */
export type TimedWord = {text:string;startUs:number;endUs:number};
/** 引擎排版结果，供预览对照导出坐标。 */
export type LayoutPreview = {width:number;height:number;
  countdowns:{lineId:string;startUs:number;endUs:number;dots:number;x:number;y:number;radius:number;gap:number;border:number}[];
  cues:{lineId:string;visibleStartUs:number;visibleEndUs:number;side:string;runs:{kind:string;text:string;x:number;y:number;size:number;bounds?:[number,number,number,number];fillCurve?:import('../shared/karaoke-fill.mjs').MoraCurve;fillCs?:[number,number]}[]}[]};
/** 生成流水线中的一个阶段及其状态。 */
export type GenerationPhase = {id: string; label: string; status: string; message?: string};
/** 生成结果中的一行：正文、注音区间、可选时间轴。`readings` 的 start/end 是 Unicode 码点下标。 */
export type ReadingEvidenceRow = {model:string;track:'original'|'vocals';vote:'candidate'|'original'|'unclear';
  margin:number;gain:number;candidateLogp:number};
export type ReadingChange = {hint?:'unidic'|'supplement'|'confirmed'|null;retry?:boolean;
  parts?:{start:number;end:number;reading:string}[];
  retain?:boolean;reason?:string;evidence?:ReadingEvidenceRow[];id:string;surface:string;start:number;end:number;before:string;reading:string;word:string;strong:boolean};
export type ReadingCoverage = {checked:number;checkedIds:string[]};
export type ReadingReport = ReadingCoverage & {changes:ReadingChange[]};
export type ReadingSummary = (ReadingCoverage & {corrected:number;pending:number;retained?:number}) | {error:string};
export type GeneratedLine = {mora?:import('../shared/karaoke-fill.mjs').MoraTiming;translation?:string;readingChanges?:ReadingChange[];id: string; surface: string; paragraphBreakBefore: boolean; readings?: {start: number; end: number; reading: string}[]; timing?: {location?:{original:{startUs:number;endUs:number};score:number};startUs: number|null; endUs: number|null; valid: boolean; issues: string[]; words?: TimedWord[]}};
/** 一次生成任务的快照。`textDigest` 用于判断歌词是否已与当前草稿不一致。 */
export type Generation = {timingChanged?:boolean;readingCheck?:ReadingSummary;previousId?:string;id: string; videoId: string; videoName: string; textDigest: string; status: string; options: GenerationOptions; phases: GenerationPhase[]; lines: GeneratedLine[]; artifacts: {name: string; relativePath: string}[]; error?: string};
/**
 * 校对草稿中的一行。`startUs`/`endUs` 为演唱时间（微秒），未设置时为 `null`。
 * `pairWithNext` 控制左右双句布局；`confirmed` 表示人工已确认。
 */
export type MoraReport = {lines:ReviewLine[];count:number;message:string};
export type ReviewLine = {confirmationSources?:Partial<Record<'textConfirmed'|'readingsConfirmed'|'timingConfirmed','manual'|'automation'>>;mora?:import('../shared/karaoke-fill.mjs').MoraTiming;startLocked?:boolean;endLocked?:boolean;textConfirmed?:boolean;readingsConfirmed?:boolean;timingConfirmed?:boolean;id:string;sourceIds?:string[];surface:string;paragraphBreakBefore:boolean;pairWithNext?:boolean;readings:{start:number;end:number;reading:string}[];startUs:number|null;endUs:number|null;confirmed:boolean;words?:TimedWord[];translation?:string;chorus?:string;romaji?:string};
/**
 * 校对草稿。`karaoke`/`countdown` 缺省视为开启；`layout` 缺省为左右双句。
 * `revision` 是乐观锁，保存时交给主进程。
 */
export type Review = {moraMode?:'guarded'|'direct';moraEnabled?:boolean;karaoke?:boolean;layout?:'single'|'pair';countdown?:boolean;generationId:string;revision:number;mode:'ruby'|'parentheses';audio:'original'|'instrumental';leadInMs?:number;fillLeadMs?:number;holdMs?:number;style?:ReviewStyle;showRomaji?:boolean;showTranslation?:boolean;showChorus?:boolean;lines:ReviewLine[]};
/** 校对预览可用的媒体 URL：原视频、伴奏、人声。 */
export type ReviewMedia = {video:string;instrumental?:string;vocals?:string};
/** 最近一次导出记录，用于判断成片是否对应当前校对 revision。 */
export type ExportRecord = {generationId:string;revision:number;name:string};
/**
 * 当前项目工作区。`revision` 是草稿乐观锁；`candidates` 单独保存，不自动写入 `text`。
 */
export type Workspace = {reviewReadingCheck?:{generationId:string;revision:number;report:ReadingReport};recoveredFromBackup?:boolean;projectId?:string;projectName?:string;version: number; revision: number; title: string; text: string; source: string; video: {id: string; name: string; metadata?: MediaMetadata; missing?: boolean} | null; importedInstrumental?: {name:string;durationUs:number;sha256:string}|null; profiles: Profile[]; candidates: Candidate[]; generation?: Generation | null; review?:Review;exportRecord?:ExportRecord|null;importedSubtitles?:{format:string;warning:string;raw?:string}|null};
/** preload 调用的统一结果包装。 */
type Result<T> = {ok: true; value: T} | {ok: false; error: string};
/** 模型配置表单。`apiKey` 只在提交时出现；编辑时留空表示保留原密钥。 */
export type ProfileInput = {id?: string; name: string; baseUrl: string; model: string; kind: 'text' | 'audio'; apiKey: string; clearKey?: boolean};
/**
 * `window.kana` 的完整接口。每个方法对应一次 IPC；`onProgress`/`onGeneration`
 * 订阅主进程推送，返回取消订阅函数。
 */
export interface KanaAPI {
  platform: string;
  fileManager: string;
  copyClientGuide():Promise<Result<boolean>>;
  library():Promise<Result<{root:string;items:SongCard[];folders:SongFolder[]}>>;
  project(value:{action:LibraryAction;id?:string;name?:string;folder?:string|null}):Promise<Result<void>>;
  load(): Promise<Result<Workspace>>;
  acknowledgeRecovery(value:{projectId:string}): Promise<Result<boolean>>;
  restoreGeneration(value:{projectId:string;generationId:string}): Promise<Result<Workspace>>;
  saveDraft(value: {revision: number; text: string; title: string; source: string}): Promise<Result<Workspace>>;
  importText(): Promise<Result<string | null>>;
  importSubtitles():Promise<Result<Workspace|null>>;
  listModels():Promise<Result<LocalModels>>;
  installModel(value:{id:string}):Promise<Result<LocalModels>>;
  searchLyrics(value:{title:string;artist?:string;source?:'utaten'|'jlyric'}):Promise<Result<LyricSearch>>;
  fetchLyrics(value:{url:string;text:string}):Promise<Result<Candidate>>;
  batchGenerate(value:{options:GenerationOptions}):Promise<Result<BatchReport>>;
  testProfile(value:{id:string}):Promise<Result<{message:string}>>;
  cacheInfo():Promise<Result<{bytes:number}>>;
  clearCache():Promise<Result<{bytes:number;cleared:boolean}>>;
  pickVideos(): Promise<Result<string[]|null>>;
  chooseVideo(): Promise<Result<Workspace|null>>;
  inspectVideo(): Promise<Result<Workspace['video']>>;
  relocateVideo(): Promise<Result<Workspace>>;
  importInstrumental(): Promise<Result<Workspace>>;
  checkGeneration(value: {videoId: string; revision: number; options: GenerationOptions}): Promise<Result<GenerationPreflight>>;
  startGeneration(value: {videoId: string; revision: number; text: string; options: GenerationOptions}): Promise<Result<Generation>>;
  revealGeneration(value: {id: string}): Promise<Result<boolean>>;
  openReview(value:{generationId:string}):Promise<Result<Review>>;
  saveReview(value:Review):Promise<Result<Review>>;
  alignMora(value:{generationId:string;revision:number}):Promise<Result<MoraReport>>;
  checkReadings(value:{generationId:string;revision:number}):Promise<Result<ReadingReport>>;
  refineLine(value:{generationId:string;revision:number;lineId:string;lastId?:string}):Promise<Result<TimingProposal>>;
  reviewMedia(value:{generationId:string}):Promise<Result<ReviewMedia>>;
  reviewLayout(value:{generationId:string}):Promise<Result<LayoutPreview|null>>;
  exportReview(value:{generationId:string;revision:number;allowUnreviewed:boolean}):Promise<Result<ExportRecord|null>>;
  exportSidecar(value:{generationId:string;revision:number;kind:'ass'|'srt'|'instrumental'}):Promise<Result<{kind:string;name:string}|null>>;
  revealExport():Promise<Result<boolean>>;
  onGeneration(handler: (value: Generation) => void): () => void;
  saveProfile(value: ProfileInput): Promise<Result<Profile[]>>;
  generate(value: {profileId: string; title: string; instructions: string; text: string}): Promise<Result<Candidate>>;
  transcribe(value: {videoId: string; profileId: string; localModel: string; text: string; allowAudioUpload: boolean}): Promise<Result<Candidate>>;
  cancel(): Promise<Result<boolean>>;
  exportText(value: {text: string}): Promise<Result<boolean>>;
  onProgress(handler: (value: string | {message?: string; ratio?: number | null}) => void): () => void;
  setDirty(value:boolean):Promise<Result<boolean>>;
  onAgent(handler:(value:{active:boolean;command?:string;message?:string})=>void):()=>void;
  onAgentReload(handler:(value:Workspace)=>void):()=>void;
}
/** 把 `kana` 声明到 Window 上。桌面模式存在，浏览器预览不存在。 */
declare global { interface Window {kana?: KanaAPI} }
/**
 * 解开 preload 返回的 `Result`。失败时抛出 `Error`，方便 React 的 async 函数用 try/catch。
 */
export async function unwrap<T>(promise: Promise<Result<T>>) {
  const result = await promise;
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export type BatchReport={generated:number;summary:{id:string;name:string;status:string;reason:string|null}[]};
/** 项目库操作名，对应 `api.project({action})`。 */
export type LibraryAction='new'|'open'|'rename'|'copy'|'trash'|'choose'|'default'|'reveal'|'newFolder'|'renameFolder'|'trashFolder'|'move';
/** 项目库中的文件夹卡片。 */
export type SongFolder={name:string;count:number;edited:number};
/** 项目库中的歌曲卡片。`broken` 表示工作区损坏，禁止打开。 */
export type SongCard={recoveredFromBackup?:boolean;id:string;name:string;stage:string;edited:number;video?:string;cover?:string;confirmed:number;total:number;broken?:boolean;folder?:string|null};

export type TimingProposal = {
  generationId:string; revision:number; firstId:string; lastId:string;
  cues:{id:string;surface:string;startUs:number;endUs:number;issues:string[];words?:TimedWord[]}[];
};
