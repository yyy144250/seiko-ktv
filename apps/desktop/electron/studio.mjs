/**
 * 无界面工作室：命令行和 MCP 通过这里操作项目库、生成、校对和导出。
 *
 * 在应用中的位置：
 * - `cli/seiko.mjs` 和 `cli/mcp.mjs` 调用本模块；
 * - 图形界面开着时，本模块不直接写盘，而是把命令交给窗口里的控制服务，避免两份内存状态互相覆盖。
 *
 * 给 Go/Node 读者的概念：
 * - 这里不依赖 Electron。检测、生成、导出仍通过 python-runner 拉起本地脚本。
 * - 项目文件格式与桌面端相同，都是每个项目目录里的 project.json。
 * - 公开结果会去掉视频绝对路径和密钥，只保留 AI 继续操作需要的字段。
 */

import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync} from 'node:fs';
import {copyFile, mkdir, readFile, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {cleanText, lyricLines, textDigest} from './domain.mjs';
import {createGenerationPreflight} from './generation-preflight.mjs';
import {previousGenerationId} from './recovery.mjs';
import {generateArtifacts, generationOptions, hashFile, publicGeneration} from './generation.mjs';
import {initialize, checkLibrary, projectFolder, createSong, blank, readSong, saveSong, listSongs, listFolders, collectionOf} from './library.mjs';
import {timingHint} from '../shared/timing.mjs';
import {attachVideos, songTitle} from './projects.mjs';
import {runPython} from './python-runner.mjs';
import {protectedReview, publishReview, openReview, validateReview, requireExportable, reviewIssues} from './review.mjs';
import {configureModels} from './model-store.mjs';
import {applyNativeRuntime} from './runtime.mjs';
import {importedCuesFor, lyricDraft, parseSubtitles} from './subtitle-import.mjs';
import {reviewToSrt} from '../shared/sidecar.mjs';
import {checkExportPaths, saveSidecar} from './export-files.mjs';
import {DEFAULT_ASR_MODEL, canonicalAsrModel} from '../shared/models.mjs';
import {describeSettings, patchSettings, previewAt} from './review-settings.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 开发态仓库根。打包后的命令行若从 Resources 运行，调用方应显式传入 root。 */
export function defaultRoot() {
  return path.resolve(here, '../../..');
}

/**
 * 应用数据根。与 Electron 主进程使用同一规则：
 * 环境变量优先；否则开发态写到仓库 `.local/desktop`。
 */
export function defaultBase(root = defaultRoot()) {
  return path.resolve(process.env.KANA_DESKTOP_DATA || path.join(root, '.local/desktop'));
}

/** 把项目收成给 AI 看的视图，去掉本地绝对路径。 */
export function publicSong(state, folder) {
  return {
    id: state.projectId,
    recoveredFromBackup: state.recoveredFromBackup === true,
    name: state.projectName,
    folder: folder ?? null,
    revision: state.revision,
    title: state.title,
    text: state.text,
    source: state.source,
    video: state.video ? {
      id: state.video.id,
      name: state.video.name,
      missing: !existsSync(state.video.path),
      metadata: state.video.metadata || null,
    } : null,
    importedInstrumental: state.importedInstrumental ? {
      name: state.importedInstrumental.name,
      durationUs: state.importedInstrumental.durationUs,
    } : null,
    importedSubtitles: state.importedSubtitles ? {
      format: state.importedSubtitles.format,
      warning: state.importedSubtitles.warning,
      cueCount: state.importedSubtitles.cues?.length || 0,
    } : null,
    generation: publicGeneration(state.generation,state),
    review: state.review || null,
    exportRecord: state.exportRecord ? {
      generationId: state.exportRecord.generationId,
      revision: state.exportRecord.revision,
      name: path.basename(state.exportRecord.path),
    } : null,
  };
}

function videoExt(file) {
  return ['.mp4', '.mov', '.m4v'].includes(path.extname(file).toLowerCase());
}

function instrumentalExt(file) {
  return ['.wav', '.mp3', '.flac', '.m4a', '.aac'].includes(path.extname(file).toLowerCase());
}

/**
 * 打开一个项目库会话。每个 CLI / MCP 进程各自持有一份，不和窗口共享内存。
 */
export class Studio {
  constructor({root = defaultRoot(), base = defaultBase(root), onProgress} = {}) {
    this.root = root;
    this.base = base;
    this.onProgress = onProgress || (() => {});
    this.config = null;
  }

  progress(message, ratio = null) {
    this.onProgress({message, ratio});
  }

  async ready() {
    if (this.config) return this.config;
    mkdirSync(this.base, {recursive: true, mode: 0o700});
    configureModels(this.root);
    applyNativeRuntime(this.root);
    this.config = await initialize(this.base);
    await checkLibrary(this.config.root);
    return this.config;
  }

  python(script, args, signal, options) {
    return runPython(this.root, script, args, signal, options);
  }

  async resolveProject(idOrName) {
    await this.ready();
    if (!idOrName) throw new Error('请指定项目编号或项目名称');
    const songs = await listSongs(this.config.root);
    const byId = songs.find(item => item.id === idOrName);
    if (byId) return byId.id;
    const named = songs.filter(item => item.name === idOrName);
    if (named.length === 1) return named[0].id;
    if (named.length > 1) throw new Error('有多个同名项目，请改用项目编号');
    throw new Error('找不到这个项目');
  }

  async load(idOrName) {
    const id = await this.resolveProject(idOrName);
    const folder = await projectFolder(this.config.root, id);
    const state = await readSong(this.config.root, id);
    return {id, folder, state, view: publicSong(state, collectionOf(this.config.root, folder))};
  }

  async save(folder, state) {
    await saveSong(folder, state);
  }

  async list() {
    await this.ready();
    return {
      root: this.config.root,
      items: (await listSongs(this.config.root)).map(({cover, ...item}) => item),
      folders: await listFolders(this.config.root),
    };
  }

  async create({title, video, folder = null, lyrics} = {}) {
    await this.ready();
    const name = (title || (video ? songTitle(path.basename(video)) : '未命名项目')).slice(0, 100);
    const song = blank();
    if (lyrics) {
      song.text = cleanText(lyrics);
      song.source = 'paste';
    }
    const id = await createSong(this.config.root, song, name, undefined, false, folder);
    if (video) return this.importVideo(id, video);
    if (lyrics) {
      const loaded = await this.load(id);
      loaded.state.revision = 1;
      await this.save(loaded.folder, loaded.state);
    }
    return (await this.load(id)).view;
  }

  async status(idOrName) {
    if (!idOrName) {
      const listed = await this.list();
      return {projects: listed.items.length, folders: listed.folders.length, items: listed.items};
    }
    const {view, state} = await this.load(idOrName);
    const issues = state.review && state.video?.metadata
      ? reviewIssues(state.review, state.video.metadata.durationUs).filter(item => item.messages.length)
      : [];
    return {...view, reviewIssues: issues};
  }

  async inspectFile(file, signal) {
    const resolved = path.resolve(file);
    await stat(resolved);
    this.progress('正在检测 ' + path.basename(resolved), 0);
    return JSON.parse(await this.python('inspect_media.py', [resolved], signal, {
      onProgress: update => this.progress(update.message || '正在检测素材', typeof update.ratio === 'number' ? update.ratio : null),
    }));
  }

  async importVideo(idOrName, file, signal = new AbortController().signal) {
    if (!videoExt(file)) throw new Error('请提供 mp4、mov 或 m4v 视频');
    const loaded = await this.load(idOrName);
    const metadata = await this.inspectFile(file, signal);
    const video = {id: randomUUID(), name: path.basename(file), path: path.resolve(file), metadata};
    const {songs, ...next} = attachVideos(loaded.state, [video]);
    next.revision = (loaded.state.revision || 0) + 1;
    next.generation = null;
    next.review = null;
    next.exportRecord = null;
    await this.save(loaded.folder, next);
    return publicSong(next, collectionOf(this.config.root, loaded.folder));
  }

  async relocateVideo(idOrName, file, signal = new AbortController().signal) {
    if (!videoExt(file)) throw new Error('请提供 mp4、mov 或 m4v 视频');
    const loaded = await this.load(idOrName);
    if (!loaded.state.video) throw new Error('请先导入 MV');
    const metadata = await this.inspectFile(file, signal);
    const same = loaded.state.video.metadata?.sha256 && loaded.state.video.metadata.sha256 === metadata.sha256;
    loaded.state.video = {id: same ? loaded.state.video.id : randomUUID(), name: path.basename(file), path: path.resolve(file), metadata};
    if (!same) {
      loaded.state.generation = null;
      loaded.state.review = null;
      loaded.state.exportRecord = null;
      loaded.state.importedInstrumental = null;
    }
    loaded.state.revision += 1;
    await this.save(loaded.folder, loaded.state);
    return publicSong(loaded.state, collectionOf(this.config.root, loaded.folder));
  }

  async setLyrics(idOrName, {text, title, source = 'paste'} = {}) {
    const loaded = await this.load(idOrName);
    if (typeof title === 'string') loaded.state.title = cleanText(title, 300);
    loaded.state.source = ['paste', 'model', 'asr', 'website'].includes(source) ? source : 'paste';
    if (typeof text === 'string') Object.assign(loaded.state,lyricDraft(text,loaded.state.source,loaded.state.video,loaded.state.importedSubtitles));
    loaded.state.revision += 1;
    await this.save(loaded.folder, loaded.state);
    return publicSong(loaded.state, collectionOf(this.config.root, loaded.folder));
  }

  async importLyricsFile(idOrName, file) {
    const resolved = path.resolve(file);
    if ((await stat(resolved)).size > 400000) throw new Error('歌词文件过大');
    return this.setLyrics(idOrName, {text: await readFile(resolved, 'utf8'), source: 'paste'});
  }

  async importSubtitles(idOrName, file) {
    const loaded = await this.load(idOrName);
    if (!loaded.state.video?.metadata) throw new Error('请先检测视频');
    const resolved = path.resolve(file);
    if ((await stat(resolved)).size > 400000) throw new Error('字幕文件过大');
    const parsed = parseSubtitles(await readFile(resolved, 'utf8'), path.extname(resolved).toLowerCase(), loaded.state.video.metadata.durationUs);
    loaded.state.importedSubtitles = {...parsed, videoId: loaded.state.video.id};
    loaded.state.text = parsed.text;
    loaded.state.source = 'paste';
    loaded.state.revision += 1;
    await this.save(loaded.folder, loaded.state);
    return {...publicSong(loaded.state, collectionOf(this.config.root, loaded.folder)), warning: parsed.warning};
  }

  async importInstrumental(idOrName, file, signal = new AbortController().signal) {
    if (!instrumentalExt(file)) throw new Error('请提供 wav、mp3、flac、m4a 或 aac 伴奏');
    const loaded = await this.load(idOrName);
    if (!loaded.state.video?.metadata) throw new Error('请先检测视频');
    const source = path.resolve(file);
    if ((await stat(source)).size > 400 * 1024 * 1024) throw new Error('伴奏文件过大');
    const directory = path.join(loaded.folder, 'imported-instrumental');
    await mkdir(directory, {recursive: true});
    const probeDir = path.join(loaded.folder, 'jobs', randomUUID());
    await mkdir(probeDir, {recursive: true});
    this.progress('正在检查导入伴奏的时长…');
    const stems = path.join(probeDir, 'stems');
    await this.python('import_instrumental.py', [source, stems, '--duration-us', String(loaded.state.video.metadata.durationUs)], signal);
    const report = JSON.parse(await readFile(path.join(stems, 'report.json'), 'utf8'));
    const target = path.join(directory, 'instrumental.wav');
    await copyFile(path.join(stems, 'instrumental.wav'), target);
    loaded.state.importedInstrumental = {
      name: path.basename(source),
      path: target,
      sha256: await hashFile(target),
      durationUs: loaded.state.video.metadata.durationUs,
      report,
    };
    loaded.state.revision += 1;
    await this.save(loaded.folder, loaded.state);
    return publicSong(loaded.state, collectionOf(this.config.root, loaded.folder));
  }

  async generate(idOrName, options = {}, signal = new AbortController().signal) {
    const loaded = await this.load(idOrName);
    const state = loaded.state;
    if (!state.video?.metadata?.audioCodec) throw new Error('请先导入带音轨的 MV');
    if (!lyricLines(state.text).length) throw new Error('请先准备歌词');
    if (options.model!==undefined && !canonicalAsrModel(options.model)) throw new Error('未知的本地对齐模型');
    if (options.align!==undefined && typeof options.align!=='boolean') throw new Error('align 必须为布尔值');
    const chosen = generationOptions({
      align: options.align !== false,
      smartAlignment: options.smartAlignment, moraAlignment:options.moraAlignment, moraMode:options.moraMode, vocalLocation:options.vocalLocation,
      audio: options.audio || (state.importedInstrumental ? 'imported' : 'separate'),
      model: canonicalAsrModel(options.model) || DEFAULT_ASR_MODEL,
    });
    const importedCues = importedCuesFor(state);
    if (state.generation?.status === 'running') throw new Error('其他进程正在生成此项目，请等待完成');
    process.env.KANA_WORK_DIR = loaded.folder;
    const {missing,message} = await createGenerationPreflight({root:this.root, signal})({
      storage:loaded.folder, video:state.video, options:chosen, importedCues, importedInstrumental:state.importedInstrumental,
    });
    if (missing.length) throw new Error(message);
    const snapshot = protectedReview(state,chosen.vocalLocation);
    const result = await generateArtifacts({
      previousId: previousGenerationId(state), root: this.root,
      storage: loaded.folder,
      video: structuredClone(state.video),
      text: state.text,
      options: chosen,
      signal,
      runPython: (script, args, sig, opts) => this.python(script, args, sig, opts),
      importedCues,
      importedInstrumental: state.importedInstrumental,
      publish: async generation => {
        publishReview(state, snapshot, generation);
        await this.save(loaded.folder, state);
        const current = generation.phases.find(phase => phase.status === 'running');
        this.progress(current ? current.label + '…' : generation.status);
      },
    });
    return publicGeneration(result);
  }

  async loadReview(idOrName) {
    const loaded = await this.load(idOrName);
    const generation = loaded.state.generation;
    if (!generation) throw new Error('请先生成字幕与伴奏');
    const previous = loaded.state.review;
    const review = openReview(loaded.state, generation.id);
    loaded.state.review = review;
    return {...loaded, migrated: previous?.generationId!==generation.id || previous.revision!==review.revision};
  }

  async saveReview({state, folder}) {
    state.reviewHistory = {...state.reviewHistory, [state.review.generationId]: state.review};
    await this.save(folder, state);
  }

  async reviewSettings(idOrName, args) {
    const loaded = await this.loadReview(idOrName);
    const {state} = loaded;
    if (args.patch!==undefined) state.review = patchSettings(state, args);
    if (args.patch!==undefined) await this.saveReview(loaded);
    return describeSettings(state.review, state.generation, state.video);
  }

  async reviewPreview(idOrName, atMs) {
    const {state} = await this.loadReview(idOrName);
    return previewAt(state.review, state.video.metadata.durationUs, atMs);
  }

  async reviewShow(idOrName) {
    const loaded = await this.loadReview(idOrName);
    if (loaded.migrated) await this.saveReview(loaded);
    const issues = reviewIssues(loaded.state.review, loaded.state.video.metadata.durationUs);
    const timings = new Map(loaded.state.generation.lines.map(l=>[l.id,l.timing]));
    return {
      project: publicSong(loaded.state, collectionOf(this.config.root, loaded.folder)),
      review: loaded.state.review,
      issues: issues.filter(item => item.messages.length),
      timingHints: loaded.state.review.lines.flatMap((line,i)=>{
        const message=timingHint(line,timings.get(line.id));
        return message ? [{id:line.id,line:i+1,message}] : [];
      }),
      unconfirmed: loaded.state.review.lines.filter(line => !line.confirmed).length,
    };
  }

  async reviewApply(idOrName, review) {
    const loaded = await this.load(idOrName);
    if (!loaded.state.review) loaded.state.review = openReview(loaded.state, review?.generationId || loaded.state.generation?.id);
    loaded.state.review = validateReview(loaded.state, review, 'automation');
    await this.saveReview(loaded);
    return this.reviewShow(idOrName);
  }

  async freezeSnapshot(state, folder) {
    const review = structuredClone(requireExportable(state, {
      generationId: state.review.generationId,
      revision: state.review.revision,
      allowUnreviewed: true,
    }));
    const generation = structuredClone(state.generation), video = structuredClone(state.video);
    const directory = path.join(folder, 'exports', randomUUID());
    await mkdir(directory, {recursive: true});
    const snapshot = {video, review, generation: {id: generation.id, lines: generation.lines}, title: state.title};
    if (review.audio === 'instrumental') {
      snapshot.instrumental = path.join(folder, 'generations', generation.id, 'stems/instrumental.wav');
      const report = JSON.parse(await readFile(path.join(folder, 'generations', generation.id, 'stems/report.json'), 'utf8'));
      snapshot.instrumentalSha256 = report.artifacts.find(item => item.file === 'instrumental.wav')?.sha256;
      if (!snapshot.instrumentalSha256) throw new Error('伴奏校验记录缺失，请重新生成');
    }
    const snapshotPath = path.join(directory, 'snapshot.json');
    await writeFile(snapshotPath, JSON.stringify(snapshot, null, 2), {mode: 0o600});
    return {review, generation, directory, snapshotPath};
  }

  async exportVideo(idOrName, destination, {allowUnreviewed = false} = {}, signal = new AbortController().signal) {
    if (!destination) throw new Error('请指定导出文件路径');
    const loaded = await this.load(idOrName);
    requireExportable(loaded.state, {
      generationId: loaded.state.review?.generationId,
      revision: loaded.state.review?.revision,
      allowUnreviewed,
    });
    const dest = path.resolve(destination.toLowerCase().endsWith('.mp4') ? destination : destination + '.mp4');
    await checkExportPaths(dest, 'video');
    const frozen = await this.freezeSnapshot(loaded.state, loaded.folder);
    this.progress('正在检查字幕布局，随后开始渲染成片…');
    process.env.KANA_WORK_DIR = loaded.folder;
    await this.python('export_review.py', [frozen.snapshotPath, dest], signal);
    loaded.state.exportRecord = {generationId: frozen.generation.id, revision: frozen.review.revision, path: dest};
    await this.save(loaded.folder, loaded.state);
    return {generationId: frozen.generation.id, revision: frozen.review.revision, name: path.basename(dest), path: dest};
  }

  async exportSidecar(idOrName, kind, destination, signal = new AbortController().signal) {
    if (!['ass', 'srt', 'instrumental'].includes(kind)) throw new Error('请选择要导出的字幕或伴奏');
    if (!destination) throw new Error('请指定导出文件路径');
    const loaded = await this.load(idOrName);
    requireExportable(loaded.state, {
      generationId: loaded.state.review?.generationId,
      revision: loaded.state.review?.revision,
      allowUnreviewed: true,
    });
    const dest = path.resolve(destination);
    await checkExportPaths(dest, kind);
    if (kind === 'srt') {
      await saveSidecar(dest, {text: reviewToSrt(loaded.state.review)}, signal);
      return {kind, name: path.basename(dest), path: dest};
    }
    if (kind === 'instrumental') {
      const file = path.join(loaded.folder, 'generations', loaded.state.generation.id, 'stems/instrumental.wav');
      try { await stat(file); } catch { throw new Error('当前任务没有伴奏，请先生成或导入伴奏'); }
      await saveSidecar(dest, {file}, signal);
      return {kind, name: path.basename(dest), path: dest};
    }
    const frozen = await this.freezeSnapshot(loaded.state, loaded.folder);
    const layoutPath = path.join(frozen.directory, 'sidecar.layout.json');
    process.env.KANA_WORK_DIR = loaded.folder;
    await this.python('export_review.py', [frozen.snapshotPath, path.join(frozen.directory, 'sidecar.mp4'), '--check-only', '--layout-out', layoutPath], signal);
    await saveSidecar(dest, {file: layoutPath.replace(/\.json$/, '.ass')}, signal);
    return {kind, name: path.basename(dest), path: dest};
  }
}

/** 命令名到 Studio 方法的映射，供 CLI、MCP 和窗口控制服务共用。 */
export async function runStudioCommand(studio, command, args = {}, signal) {
  switch (command) {
    case 'status': return studio.status(args.project);
    case 'project.list': return studio.list();
    case 'project.create': return studio.create(args);
    case 'project.open': return (await studio.load(args.project)).view;
    case 'video.import': return studio.importVideo(args.project, args.path, signal);
    case 'video.relocate': return studio.relocateVideo(args.project, args.path, signal);
    case 'lyrics.set': return args.file ? studio.importLyricsFile(args.project, args.file) : studio.setLyrics(args.project, args);
    case 'subtitles.import': return studio.importSubtitles(args.project, args.path);
    case 'instrumental.import': return studio.importInstrumental(args.project, args.path, signal);
    case 'generate': return studio.generate(args.project, args, signal);
    case 'review.show': return studio.reviewShow(args.project);
    case 'review.settings': return studio.reviewSettings(args.project, args);
    case 'review.preview': return studio.reviewPreview(args.project, args.atMs);
    case 'review.apply': return studio.reviewApply(args.project, args.review);
    case 'export.video': return studio.exportVideo(args.project, args.out, {allowUnreviewed: args.allowUnreviewed === true}, signal);
    case 'export.sidecar': return studio.exportSidecar(args.project, args.kind, args.out, signal);
    default: throw new Error('未知命令：' + command);
  }
}

export {textDigest};
