export type Profile = {id: string; name: string; baseUrl: string; model: string; kind: 'text' | 'audio'; hasKey: boolean};
declare global { const __APP_VERSION__:string; }
export type Candidate = {id: string; text: string; source: 'model' | 'asr' | 'website'; baseDigest?: string; createdAt: string; details: {evidence?: string; model?: string; profile?: Profile; videoName?: string; videoId?: string;url?:string;provider?:string;fallback?:string|null}};
export type LocalModels={models:{id:string;name:string;installed:boolean;kind:string}[];bytes:number};
export type LyricSearch={status:string;candidates?:{title:string;artist:string;url:string}[]};
export type MediaMetadata = {durationUs: number; width: number; height: number; videoCodec: string; audioCodec: string | null; channels: number | null; sampleRate: number | null; byteSize: number; sha256: string};
export type GenerationOptions = {align: boolean; audio: 'separate' | 'original'; model: string};
export type GenerationPhase = {id: string; label: string; status: string; message?: string};
export type GeneratedLine = {id: string; surface: string; paragraphBreakBefore: boolean; readings?: {start: number; end: number; reading: string}[]; timing?: {startUs: number; endUs: number; valid: boolean; issues: string[]}};
export type Generation = {id: string; videoId: string; videoName: string; textDigest: string; status: string; options: GenerationOptions; phases: GenerationPhase[]; lines: GeneratedLine[]; artifacts: {name: string; relativePath: string}[]; error?: string};
export type ReviewLine = {id:string;sourceIds?:string[];surface:string;paragraphBreakBefore:boolean;pairWithNext?:boolean;readings:{start:number;end:number;reading:string}[];startUs:number|null;endUs:number|null;confirmed:boolean};
export type Review = {karaoke?:boolean;layout?:'single'|'pair';countdown?:boolean;generationId:string;revision:number;mode:'ruby'|'parentheses';audio:'original'|'instrumental';leadInMs?:number;lines:ReviewLine[]};
export type ReviewMedia = {video:string;instrumental?:string;vocals?:string};
export type ExportRecord = {generationId:string;revision:number;name:string};
export type Workspace = {projectId?:string;projectName?:string;version: number; revision: number; title: string; text: string; source: string; video: {id: string; name: string; metadata?: MediaMetadata} | null; profiles: Profile[]; candidates: Candidate[]; generation?: Generation | null; review?:Review;exportRecord?:ExportRecord|null;importedSubtitles?:{format:string;warning:string}|null};
type Result<T> = {ok: true; value: T} | {ok: false; error: string};
export type ProfileInput = {id?: string; name: string; baseUrl: string; model: string; kind: 'text' | 'audio'; apiKey: string; clearKey?: boolean};
export interface KanaAPI {
  platform: string;
  fileManager: string;
  library():Promise<Result<{root:string;items:SongCard[];folders:SongFolder[]}>>;
  project(value:{action:LibraryAction;id?:string;name?:string;folder?:string|null}):Promise<Result<void>>;
  load(): Promise<Result<Workspace>>;
  saveDraft(value: {revision: number; text: string; title: string; source: string}): Promise<Result<Workspace>>;
  importText(): Promise<Result<string | null>>;
  importSubtitles():Promise<Result<Workspace|null>>;
  listModels():Promise<Result<LocalModels>>;
  installModel(value:{id:string}):Promise<Result<LocalModels>>;
  searchLyrics(value:{title:string}):Promise<Result<LyricSearch>>;
  fetchLyrics(value:{url:string;text:string}):Promise<Result<Candidate>>;
  testProfile(value:{id:string}):Promise<Result<{message:string}>>;
  cacheInfo():Promise<Result<{bytes:number}>>;
  clearCache():Promise<Result<{bytes:number;cleared:boolean}>>;
  pickVideos(): Promise<Result<string[]|null>>;
  chooseVideo(): Promise<Result<Workspace|null>>;
  inspectVideo(): Promise<Result<Workspace['video']>>;
  startGeneration(value: {videoId: string; revision: number; text: string; options: GenerationOptions}): Promise<Result<Generation>>;
  revealGeneration(value: {id: string}): Promise<Result<boolean>>;
  openReview(value:{generationId:string}):Promise<Result<Review>>;
  saveReview(value:Review):Promise<Result<Review>>;
  refineLine(value:{generationId:string;revision:number;lineId:string}):Promise<Result<{id:string;surface:string;startUs:number;endUs:number;readings:ReviewLine['readings'];issues:string[]}>>;
  reviewMedia(value:{generationId:string}):Promise<Result<ReviewMedia>>;
  exportReview(value:{generationId:string;revision:number;allowUnreviewed:boolean}):Promise<Result<ExportRecord|null>>;
  revealExport():Promise<Result<boolean>>;
  onGeneration(handler: (value: Generation) => void): () => void;
  saveProfile(value: ProfileInput): Promise<Result<Profile[]>>;
  generate(value: {profileId: string; title: string; instructions: string; text: string}): Promise<Result<Candidate>>;
  transcribe(value: {videoId: string; profileId: string; localModel: string; text: string; allowAudioUpload: boolean}): Promise<Result<Candidate>>;
  cancel(): Promise<Result<boolean>>;
  exportText(value: {text: string}): Promise<Result<boolean>>;
  onProgress(handler: (value: string | {message?: string; ratio?: number | null}) => void): () => void;
}
declare global { interface Window {kana?: KanaAPI} }
export async function unwrap<T>(promise: Promise<Result<T>>) {
  const result = await promise;
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export type LibraryAction='new'|'open'|'rename'|'copy'|'trash'|'choose'|'default'|'reveal'|'newFolder'|'renameFolder'|'trashFolder'|'move';
export type SongFolder={name:string;count:number;edited:number};
export type SongCard={id:string;name:string;stage:string;edited:number;video?:string;cover?:string;confirmed:number;total:number;broken?:boolean;folder?:string|null};
