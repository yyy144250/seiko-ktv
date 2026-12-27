/**
 * 本文件编排一次「生成」任务：检查素材、生成平假名、准备/分离音轨、对齐演唱时间。
 *
 * 在应用中的位置：
 * - main.mjs 的 generation:start 调用 generateArtifacts，并把 runPython、publish 注入进来；
 * - 结果写在当前项目的 generations/<id>/ 下，公开视图经 publicGeneration 去掉本地 directory。
 *
 * 给 Go/Node 读者的概念：
 * - 这是主进程里的异步编排，不是 Python。真正的模型推理在 scripts/*.py，由 runPython 拉起。
 * - AbortSignal 贯穿每个 phase；取消后已完成阶段仍留在磁盘，status 记为 cancelled。
 * - result.json 用「写 result.tmp 再 rename」做 atomic save，避免 UI 读到半截 JSON。
 * - 分离音轨很慢（数分钟），所以会按视频 sha256 + 分离模型哈希复用以前的 stems，
 *   改一句歌词不会重新分离。
 */

import { access, readFile, writeFile, mkdir, mkdtemp, rm, rename, stat, copyFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {refineLrc,locateImported} from './lrc-alignment.mjs';
import {alignMoras} from './mora-alignment.mjs';
import {checkAudioReadings, correctDraft} from './reading-check.mjs';
import {importedCuesFor} from './subtitle-import.mjs';
import { cleanText, lyricLines, textDigest } from './domain.mjs';
import {SEPARATOR_MODEL, canonicalAsrModel, isAsrModel} from '../shared/models.mjs';

/** 把共享常量再导出，供其它主进程模块使用同一分离模型 id。 */
export {SEPARATOR_MODEL as separatorModel};
const separatorModel = SEPARATOR_MODEL;

/**
 * 校验并规范化生成选项。
 *
 * 输入：value.align 必须是 boolean；audio 为 'separate'、'original' 或 'imported'；model 必须是已知 ASR 模型。
 * 输出：{align, audio, model}，model 收成规范 id。
 * 为什么检查：UI 传来的选项会写进 result.json 并传给 Python，非法值不能进入长任务。
 */
export function generationOptions(value) {
  if (!value || typeof value.align !== 'boolean' || !['separate', 'original', 'imported'].includes(value.audio)
      || !isAsrModel(value.model)) throw new Error('请选择有效的生成方式');
  if (value.smartAlignment!==undefined && typeof value.smartAlignment!=='boolean')
    throw new Error('smartAlignment 必须为布尔值');
  if (value.vocalLocation!==undefined && typeof value.vocalLocation!=='boolean')
    throw new Error('vocalLocation 必须为布尔值');
  if (value.moraAlignment!==undefined && typeof value.moraAlignment!=='boolean')
    throw new Error('moraAlignment 必须为布尔值');
  if(value.moraMode!==undefined && !['guarded','direct'].includes(value.moraMode))
    throw new Error('音拍模式无效');
  return {...(value.moraAlignment && value.moraMode ? {moraMode:value.moraMode}:{}),...(value.vocalLocation && value.align ? {vocalLocation:true}:{}),...(value.moraAlignment ? {moraAlignment:true}:{}), align: value.align, audio: value.audio, model: canonicalAsrModel(value.model),
    ...(value.smartAlignment===undefined ? {} : {smartAlignment:value.smartAlignment})};
}

/**
 * 判断一份生成结果是否仍对应当前视频和歌词。
 * 输入：result、video、text。输出：boolean。
 * 比较 videoId 与歌词 SHA-256；任一变化则旧时间轴过期，校对/导出必须拒绝。
 */
export function sameGenerationInput(result, video, text) {
  return Boolean(result && video && result.videoId === video.id && result.textDigest === textDigest(cleanText(text)));
}

/**
 * 校准后句首句尾可能发生变化。按导入内容判断，兼容旧项目未存摘要的情况。
 */
export function sameImportedTiming(result,cues) {
  if(result?.importedTimingDigest)
    return !!cues && result.importedTimingDigest===textDigest(JSON.stringify(cues));
  return !cues || (result?.lines?.length===cues.length && cues.every((cue,i)=>{
    const line=result.lines[i];
    return line.timing?.startUs===cue.startUs && line.timing?.endUs===cue.endUs &&
      line.translation===cue.translation && (!cue.words || JSON.stringify(line.timing.words)===JSON.stringify(cue.words));
  }));
}

/**
 * 流式计算文件 SHA-256，避免把整段 wav/视频读进内存。
 * 输入：file 路径。输出：hex 摘要。
 */
export async function hashFile(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file,{signal})) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * 校验某次分离产物是否仍可用。
 * 输入：stems 目录、当前 video、当前分离模型文件的哈希。
 * 失败抛错，由 findVerifiedStems 捕获后尝试下一个历史任务。
 * 时长允许 50ms 误差：采样点数换算与容器时长可能有微小差别。
 */
async function verifiedStems(directory, video, modelHash, signal) {
  const report=JSON.parse(await readFile(path.join(directory,'report.json'),'utf8'));
  const recordedHash=report.modelFiles?.[separatorModel];
  if(report.model!==separatorModel || !/^[0-9a-f]{64}$/.test(recordedHash) ||
      (modelHash!==null && recordedHash!==modelHash)) throw new Error('模型版本不同');
  for(const name of ['instrumental.wav','vocals.wav']) {
    const asset=report.artifacts.find(a=>a.file===name);
    if(!asset || !Number.isSafeInteger(asset.samples) || asset.samples<=0 ||
        !Number.isSafeInteger(asset.sampleRate) || asset.sampleRate<=0 || !asset.channels ||
        Math.abs(asset.samples/asset.sampleRate*1e6-video.metadata.durationUs)>50000 ||
        await hashFile(path.join(directory,name),signal)!==asset.sha256) throw new Error('缓存校验失败');
  }
}

/**
 * 在同一项目的历史 generations 里寻找可复用的分离结果。
 *
 * 预检和真正生成使用同一套校验。预检只读，不会创建生成目录。
 * 若已卸载模型，允许使用原视频对应的完整缓存。存在本地模型时必须与记录的版本一致。
 *
 * 为什么这样找：
 * - 只复用同一 videoSha256 且 separation 成功的任务。
 * - 歌词不进入分离缓存键：改词不应重算四分钟的 stems。
 * - 从 readdir 结果反向扫，优先较新的目录名（UUID 本身无时间序，但 reverse 保持原实现）。
 * - 校验失败就跳过该目录；只有 abort 才向上抛。
 */
// Reuse only verified outputs for the same source and model. Never use lyrics in
// the separation key: correcting a line must not recompute a four-minute stem.
export async function findVerifiedStems({root, storage, video, signal, directory}) {
  const entries=await readdir(path.join(storage,'generations'),{withFileTypes:true}).catch(error=>{
    if(error.code==='ENOENT')return [];
    throw error;
  });
  let modelHash;
  for(const entry of entries.reverse()) {
    signal.throwIfAborted();
    const previous=path.join(storage,'generations',entry.name);
    if(!entry.isDirectory() || previous===directory)continue;
    try {
      const result=JSON.parse(await readFile(path.join(previous,'result.json'),'utf8'));
      if(result.videoSha256!==video.metadata.sha256 || result.phases.find(p=>p.id==='separation')?.status!=='succeeded')continue;
      if(modelHash===undefined){
        const modelPath=path.join(process.env.KANA_MODEL_DIR || path.join(root,'.local/models'),'separator',separatorModel);
        modelHash=await hashFile(modelPath,signal).catch(error=>{
          if(error.code==='ENOENT')return null;
          throw error;
        });
      }
      const source=path.join(previous,'stems');await verifiedStems(source,video,modelHash,signal);
      signal.throwIfAborted();
      return {source,id:result.id};
    } catch(error) { if(signal.aborted)throw error; }
  }
  return null;
}

// 与本地听写共享，跟随项目「清理缓存」清除。缓存键由 worker 按实际音轨和模型计算。
export function transcriptionCacheArgs(storage, video) {
  return ['--coarse-cache', path.join(storage, 'jobs', 'asr-cache'), '--video-sha256', video.metadata.sha256];
}

async function locateVocals({root, storage, directory, video, signal, runPython, analysisAudio, model, trim=false}) {
  const output = path.join(directory, 'coarse');
  const stems = path.join(directory, 'stems');
  const existing = analysisAudio === path.join(stems, 'vocals.wav')
    ? {source: stems} : await findVerifiedStems({root, storage, directory, video, signal});
  const audio = existing ? path.join(existing.source, 'vocals.wav') : analysisAudio;
  signal.throwIfAborted();
  await runPython('transcribe_local.py', [audio, output, '--model', model, ...(trim?['--trim-quiet-edges']:[]), ...transcriptionCacheArgs(storage, video)], signal);
  const report = JSON.parse(await readFile(path.join(output, 'report.json'), 'utf8'));
  if (!report.segments) throw new Error('听写没有可用的片段');
  return {audio, source: existing ? 'vocals' : 'original', cacheHit: report.coarseCache?.hit === true,
    segments: report.segments};
}

// 同一进程中落盘失败的任务也可能遗留 running，不能仅凭 PID 判定。
const running = new Set();
export const isGeneratingHere = id => running.has(id);

/**
 * 跑完一次生成流水线。
 *
 * 输入：
 * - root：应用根，用来定位脚本和默认模型目录。
 * - storage：当前项目目录。
 * - video / text / options：本次输入快照。
 * - signal：取消令牌。
 * - runPython：由 main 注入，负责进程组与超时。
 * - publish：每提交一次 result 就回调，main 用来 persist 并推 generation:progress。
 * - importedCues：若字幕导入且正文未改，对齐阶段直接采用文件时间轴。
 *
 * 输出：最终 result 对象（含 directory，调用方再用 publicGeneration 剥掉）。
 *
 * 阶段：
 * 0 media：确认视频文件哈希未变，写出 lyrics.json。失败会中止整次任务。
 * 1 readings：生成词典注音草稿，校验行数和 surface 一致。
 * 2 separation：分离或仅抽取音轨；可复用历史 stems。
 * 3 alignment：导入时间轴或本地对齐。成功后标 needs-review，因为歌唱对齐仍要人工看。
 *
 * 4 pronunciation：根据已有演唱时间核对平假名，只修正高可信的词典候选。
 *
 * 独立阶段失败时保留部分结果，status 变为 partial；media 失败或取消则整次失败。
 */
// Orchestration owns status and never edits the user's accepted lyric draft.
// Persist after each phase so completed work remains visible on partial failure.
export async function generateArtifacts(input) {
  const id = randomUUID();
  running.add(id);
  try { return await generate(id, input); }
  finally { running.delete(id); }
}

async function generate(id, {previousId, root, storage, video, text, options, signal, runPython, publish, importedCues, importedInstrumental,
    onProgress, smartAlignment = options.smartAlignment ?? (process.env.SEIKO_SMART_ALIGNMENT === '1'),
    diagnoseAlignment = process.env.SEIKO_ALIGNMENT_DIAGNOSTICS === '1'}) {
  options = generationOptions(options);
  text = cleanText(text);
  const lines = lyricLines(text);
  if (!video?.metadata?.sha256 || !video.metadata.audioCodec) throw new Error('请先完成有音轨的 MV 素材检测');
  if (!lines.length) throw new Error('请先准备歌词');
  if (lines.length > 2000) throw new Error('单次生成最多支持 2000 行歌词');
  if (options.audio === 'imported') {
    if (!importedInstrumental?.path) throw new Error('请先导入自备伴奏');
    if (Math.abs((importedInstrumental.durationUs || 0) - video.metadata.durationUs) > 50000)
      throw new Error('导入伴奏与视频时长不一致，请使用与这支 MV 等长的伴奏');
  }
  const directory = path.join(storage, 'generations', id);
  await mkdir(directory, {recursive: true});
  const locateImportedTiming=options.vocalLocation && importedCues?.some(c=>!c.words);
  const calibrate=options.align && importedCues?.some(c=>c.lrc && !c.words);
  let installed;
  async function hasModel() {
    if(installed===undefined) {
      const {models}=JSON.parse(await runPython('manage_models.py',['list'],signal));
      installed=models.some(entry=>entry.id===options.model && entry.installed===true);
    }
    return installed;
  }
  const result = {id, previousId, ownerPid: process.pid, videoId: video.id, videoName: video.name, videoSha256: video.metadata.sha256,
    ...(importedCues?{importedTimingDigest:textDigest(JSON.stringify(importedCues))}:{}),
    textDigest: textDigest(text), options, status: 'running', createdAt: new Date().toISOString(),
    directory, lines, phases: [
      {id: 'media', label: '检查素材', status: 'pending'},
      {id: 'readings', label: '生成词典注音草稿', status: 'pending'},
      // 保留原声且（不对齐，或已有导入时间轴）时，不必分离；对齐阶段仍可能需要抽取的音轨，
      // 但 original 路径会在 phase 2 里准备 audio.wav。
      {id: 'separation', label: options.audio === 'imported' ? '导入伴奏' : '准备音轨', status: options.audio === 'original' && (!options.align || importedCues) ? 'skipped' : 'pending'},
      {id: 'alignment', label: locateImportedTiming?'全曲人声定位与逐句校准':calibrate?'按音频校准 LRC':importedCues?'使用导入时间轴':'对齐演唱时间', status: options.align || importedCues ? 'pending' : 'skipped'},
      {id: 'pronunciation', label: '按音频核对平假名', status: 'pending'},
      ...(options.moraAlignment ? [{id:'mora',label:'精细音拍对齐',status:options.align||importedCues?'pending':'skipped'}] : []),
    ], artifacts: []};
  // 原子提交：先写 tmp 再 rename 成 result.json，然后把克隆交给 publish，避免调用方改到内部对象。
  const commit = async () => {
    const temp = path.join(directory, 'result.tmp');
    await writeFile(temp, JSON.stringify(result, null, 2), {mode: 0o600});
    await rename(temp, path.join(directory, 'result.json'));
    await publish(structuredClone(result));
  };
  const phase = async (index, fn) => {
    if (result.phases[index].status === 'skipped') return;
    signal.throwIfAborted();
    result.phases[index].status = 'running'; await commit();
    try {
      await fn(); signal.throwIfAborted();
      if (result.phases[index].status === 'running') result.phases[index].status = 'succeeded';
    } catch (error) {
      result.phases[index].status = signal.aborted ? 'cancelled' : 'failed';
      result.phases[index].message = signal.aborted ? '任务已取消' : error.message;
      if (signal.aborted || index === 0) throw error;
      // Independent phases (readings, separation, alignment) retain partial results.
    }
    await commit();
  };
  try {
    await commit();
    await phase(0, async () => {
      if (await hashFile(video.path,signal) !== video.metadata.sha256) throw new Error('视频文件已变化，请返回素材步骤重新检测');
      await writeFile(path.join(directory, 'lyrics.json'), JSON.stringify(lines, null, 2));
    });
    await phase(1, async () => {
      await runPython('generate_readings.py', [path.join(directory, 'lyrics.json'), path.join(directory, 'readings.json')], signal);
      const readings = JSON.parse(await readFile(path.join(directory, 'readings.json'), 'utf8'));
      if (readings.length !== lines.length || readings.some((line, i) => line.id !== lines[i].id || line.surface !== lines[i].surface)) throw new Error('读音结果与歌词不一致');
      result.lines = readings;
    });
    const prepared = path.join(directory, 'prepared');
    let analysisAudio, preparedMix;
    await phase(2, async () => {
      if(options.audio==='separate') {
        const reused=await findVerifiedStems({root,storage,directory,video,signal});
        if(reused) {
          const target=path.join(directory,'stems');
          await mkdir(target,{recursive:true});
          for(const name of ['instrumental.wav','vocals.wav','report.json'])await copyFile(path.join(reused.source,name),path.join(target,name));
          result.phases[2].message='已校验并复用现有伴奏与人声';result.reusedSeparationFrom=reused.id;
          result.artifacts=['instrumental.wav','vocals.wav'].map(file=>({name:file,relativePath:`stems/${file}`}));analysisAudio=path.join(target,'vocals.wav');return;
        }
      }
      await runPython('prepare_audio.py', [video.path, prepared], signal);
      preparedMix = path.join(prepared, 'audio.wav');
      analysisAudio = preparedMix;
      if (options.audio === 'original') { result.phases[2].message = '保留原声，已准备对齐音轨'; return; }
      if (options.audio === 'imported') {
        const stems = path.join(directory, 'stems');
        await runPython('import_instrumental.py', [importedInstrumental.path, stems, '--duration-us', String(video.metadata.durationUs)], signal);
        const report = JSON.parse(await readFile(path.join(stems, 'report.json'), 'utf8'));
        const asset = report.artifacts.find(a => a.file === 'instrumental.wav');
        if (!asset || Math.abs(asset.samples / asset.sampleRate * 1e6 - video.metadata.durationUs) > 50000
            || !asset.channels || !(await stat(path.join(stems, 'instrumental.wav'))).size
            || await hashFile(path.join(stems, 'instrumental.wav')) !== asset.sha256) throw new Error('导入伴奏缺失、校验失败或时长不匹配');
        result.artifacts = [{name: 'instrumental.wav', relativePath: 'stems/instrumental.wav'}];
        result.importedInstrumental = {name: importedInstrumental.name, sha256: importedInstrumental.sha256};
        result.phases[2].message = '已使用导入的伴奏，对齐仍使用 MV 原声音轨';
        return;
      }
      try { await access(path.join(process.env.KANA_MODEL_DIR || path.join(root,'.local/models'), 'separator', separatorModel)); }
      catch { throw new Error('本地伴奏分离模型尚未安装，请安装模型或选择保留原声'); }
      const stems = path.join(directory, 'stems');
      await runPython('separate_local.py', [path.join(prepared, 'normalized.wav'), stems, '--local-only'], signal);
      const report = JSON.parse(await readFile(path.join(stems, 'report.json'), 'utf8'));
      for (const file of ['instrumental.wav', 'vocals.wav']) {
        const asset = report.artifacts.find(a => a.file === file);
        if (!asset || Math.abs(asset.samples / asset.sampleRate * 1e6 - video.metadata.durationUs) > 50000
            || !asset.channels || !(await stat(path.join(stems, file))).size
            || await hashFile(path.join(stems, file)) !== asset.sha256) throw new Error('分离音轨缺失、校验失败或时长不匹配');
      }
      result.artifacts = ['instrumental.wav', 'vocals.wav'].map(file => ({name: file, relativePath: `stems/${file}`}));
      analysisAudio = path.join(stems, 'vocals.wav');
    });
    let readingAudio = analysisAudio;
    await phase(3, async () => {
      if(importedCues) {
        if(importedCues.length!==lines.length || importedCues.some((c,i)=>c.surface!==lines[i].surface)) throw new Error('导入字幕已与正文不一致，请重新导入或使用演唱对齐');
        let previous=0;
        result.lines=result.lines.map((line,i)=>{
          const cue=importedCues[i];
          const {startUs,endUs,translation,words}=cue;
          if(!Number.isSafeInteger(startUs)||!Number.isSafeInteger(endUs)||startUs<previous||startUs>=endUs||endUs>video.metadata.durationUs)
            throw new Error('导入字幕时间越界或重叠');
          previous=endUs;
          return {...line,...(cue.paragraphBreakBefore?{paragraphBreakBefore:true}:{}),
            ...(translation?{translation}:{}),timing:{startUs,endUs,valid:true,
            issues:['imported-timing-needs-review'],...(words?{words}:{})}};
        });
        const step=result.phases[3];
        step.status='needs-review';
        step.message='已沿用导入时间轴，跳过全曲对齐';
        if(locateImportedTiming || calibrate) {
          try {
            if(!await hasModel()) {
              step.message='未安装所选模型，已沿用导入时间轴';
              return;
            }
            if(locateImportedTiming) {
              onProgress?.({message:'正在听取整首歌，定位每句人声…'});
              const {audio,...coarse}=await locateVocals({root,storage,directory,video,signal,runPython,
                analysisAudio:readingAudio||video.path,model:options.model,trim:true});
              result.coarse=coarse;
              readingAudio=audio;
              signal.throwIfAborted();
              onProgress?.({message:'正在匹配歌词顺序，校准每句起止和逐词时间…'});
              const {lines:updated,...summary}=await locateImported({lines:result.lines,cues:importedCues,audio,separated:coarse.source==='vocals',
                directory,model:options.model,durationUs:video.metadata.durationUs,signal,runPython});
              result.lines=updated;
              result.vocalLocation=summary;
              step.message='全曲定位后校准 '+summary.count+' 句，其中起止变动至少 2 秒的有 '+summary.moved+
                ' 句。证据不足或与相邻句冲突的 '+summary.retained+' 句沿用原时间，请试听。'+
                (summary.pickups?'已找回 '+summary.pickups+' 处句首长音。':'')+
                (summary.gaps?summary.gaps+' 处空档疑似有人声，请复听。':'');
              return;
            }
            const refined=await refineLrc({lines:result.lines,cues:importedCues,audio:readingAudio||video.path,
              directory,model:options.model,signal,runPython});
            result.lines=refined.lines;
            step.message='按音频校准 '+refined.count+' 句，沿用 LRC 原时间 '+(lines.length-refined.count)+' 句，请试听核对';
          } catch(error) {
            signal.throwIfAborted();
            step.message=(locateImportedTiming?'全曲定位未完成，已沿用导入时间轴。':'音频校准未完成，已沿用 LRC 时间轴。')+error.message;
          }
        }
        return;
      }
      if (!analysisAudio) throw new Error('缺少分析音轨，请重新生成');
      const aligned = path.join(directory, 'alignment');
      const args = [analysisAudio, path.join(directory, 'lyrics.json'), aligned, '--model', options.model];
      async function locate() {
        const {audio, ...coarse} = await locateVocals({root, storage, directory, video, signal, runPython, analysisAudio, model: options.model});
        result.coarse = coarse;
        readingAudio = audio;
        if (result.phases[1].status === 'succeeded') args[1] = path.join(directory, 'readings.json');
        args.push('--coarse-candidates', path.join(directory, 'coarse', 'candidates.json'));
        return {audio,coarse};
      }
      if (diagnoseAlignment || smartAlignment) {
        try {
          const {audio,coarse} = await locate();
          if (smartAlignment) {
            args.push('--smart');
            if (analysisAudio !== audio) args.push('--alternate-audio', audio);
            else if (coarse.source === 'vocals') {
              const original = path.join(prepared, 'audio.wav');
              if (await stat(original).catch(() => null)) args.push('--alternate-audio', original);
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          result.coarse = {fallback: error.message};
        }
        signal.throwIfAborted();
        await commit();
      }
      await runPython('align_local.py', args, signal);
      let report = JSON.parse(await readFile(path.join(aligned, 'report.json'), 'utf8'));
      let candidates;
      try { candidates = JSON.parse(await readFile(path.join(aligned, 'candidates.json'), 'utf8')); }
      catch { throw new Error('对齐未保留全部歌词，请检查歌词版本后重试'); }
      // Keep the successful global pass intact if a local check fails.
      if (!diagnoseAlignment && !smartAlignment && report.needsLocalCheck && report.status==='needs-review') {
        try {
          await locate();
          const recovery = path.join(directory, 'alignment-recovery');
          args[2] = recovery;
          await runPython('align_local.py', [...args,'--recover-from',path.join(aligned,'raw.json')], signal);
          const revised = JSON.parse(await readFile(path.join(recovery,'report.json'),'utf8'));
          if (revised.mode==='global-repaired' && revised.status==='needs-review') {
            candidates = JSON.parse(await readFile(path.join(recovery,'candidates.json'),'utf8'));
            report = revised;
          }
        } catch (error) {
          signal.throwIfAborted();
          result.coarse = {fallback:error.message};
        }
      }
      if (result.coarse && report.coarse) result.coarse.matching = report.coarse;
      result.alignmentReport = {mode:report.mode, attempts:report.attempts, status: report.status, issueCounts: report.issueCounts || {}, provider: report.provider, device: report.device, fallback: report.fallback || null};
      if (candidates.length !== lines.length || candidates.some((c, i) => c.id !== lines[i].id || c.surface !== lines[i].surface)) throw new Error('对齐结果与歌词不一致');
      let previousEnd = 0, invalid = false;
      result.lines = result.lines.map((line, i) => {
        const cue = candidates[i];
        const valid = Number.isSafeInteger(cue.startUs) && Number.isSafeInteger(cue.endUs)
          && cue.startUs >= previousEnd && cue.startUs >= 0 && cue.startUs < cue.endUs && cue.endUs <= video.metadata.durationUs;
        if (Number.isSafeInteger(cue.endUs)) previousEnd = Math.max(previousEnd, cue.endUs);
        invalid ||= !valid;
        return {...line, timing: {startUs: cue.startUs, endUs: cue.endUs, valid, issues: cue.issues || [],
          ...(cue.recovered ? {recovered:true} : {}), ...(cue.words ? {words: cue.words} : {})}};
      });
      if (invalid || report.status === 'failed-validation') throw new Error('部分歌词时间无效，已保留结果与问题，不能直接用于成片');
      result.phases[3].status = 'needs-review';
      result.phases[3].message = (report.fallback ? report.fallback+'。' : '')+'已生成时间候选，歌唱对齐仍需逐句校对';
    });

    const pronunciation = result.phases[4];
    if (!result.lines.some(line=>line.timing?.valid && line.readings?.length)) {
      pronunciation.status = 'skipped';
      pronunciation.message = result.lines.some(line=>line.timing?.valid)
        ? '没有可核对的词典注音' : '暂无有效演唱时间，标记时间后可在校对页核对';
    }
    await phase(4, async () => {
      try {
        if (importedCues) {
          // 文件时间轴本身不依赖 Whisper。只复用本机已有模型，不触发下载。
          if (!await hasModel()) {
            pronunciation.status = 'skipped';
            pronunciation.message = '未安装所选本地模型，保留导入时间轴和词典注音';
            return;
          }
          readingAudio ||= video.path;
        }
        const hasVocals = result.artifacts.some(a=>a.name==='vocals.wav') || result.coarse?.source==='vocals';
        const originalAudio = hasVocals ? preparedMix || video.path : undefined;
        const check = await checkAudioReadings({lines:result.lines,directory,audio:readingAudio,originalAudio,
          model:options.model,signal,runPython,onProgress});
        result.lines = correctDraft(result.lines,check);
        const corrected = result.lines.reduce((n,line)=>n+(line.readings||[]).filter(r=>r.provider==='audio-kana').length,0);
        const retained = check.changes.filter(c=>c.retain).length;
        const pending = check.changes.length-corrected-retained;
        result.readingCheck = {checked:check.checked, checkedIds:check.checkedIds, corrected, pending, retained};
        pronunciation.status = !check.checked ? 'skipped' : pending ? 'needs-review' : 'succeeded';
        pronunciation.message = check.checked
          ? '已听取 '+check.checked+' 句，自动修正 '+corrected+' 处，待试听 '+pending+' 处'+(retained?'，保留原读音 '+retained+' 处':'')
          : '未能提取可核对的日语片段，保留词典注音';
      } catch (error) {
        signal.throwIfAborted();
        result.readingCheck = {error:error.message};
        pronunciation.status = 'needs-review';
        pronunciation.message = '音频核对未完成，已保留词典注音和演唱时间，可在校对页重试';
      }
    });
    signal.throwIfAborted();
    if (options.moraAlignment) await phase(5,async()=>{
      const step=result.phases[5];
      try {
        const normalized=analysisAudio===path.join(prepared,'audio.wav') ? path.join(prepared,'normalized.wav') : undefined;
        const candidate=await moraProposal({root,storage,video,generation:result,directory,normalized,
          lines:result.lines,signal,runPython,onProgress,mode:options.moraMode});
        result.lines=candidate.lines;
        step.message=candidate.message;
        if ((options.moraMode==='direct'?candidate.directCount:candidate.guardedCount)<result.lines.length) step.status='needs-review';
      } catch(error) {
        signal.throwIfAborted();
        step.status='needs-review';
        step.message='音拍对齐未完成，保留原时间。可在逐句校对中重试。';
      }
    });
    // 长任务期间用户可能替换了磁盘上的视频文件，结束前再对一次哈希。
    if (await hashFile(video.path,signal) !== video.metadata.sha256) throw new Error('视频在处理期间已变化，请重新检测素材');
    signal.throwIfAborted();
    result.status = result.phases.some(p => p.status === 'failed') ? 'partial' : 'needs-review';
  } catch (error) {
    result.status = signal.aborted ? 'cancelled' : 'failed';
    result.error = signal.aborted ? '任务已取消，已完成的阶段已保留' : error.message;
  }
  for (const phase of result.phases) if (phase.status === 'pending' || phase.status === 'running') phase.status = signal.aborted ? 'cancelled' : 'skipped';
  delete result.ownerPid;
  result.finishedAt = new Date().toISOString();
  await commit();
  return result;
}

/**
 * 去掉本地 directory 后的生成结果，供 IPC 发给渲染进程。
 * 输入：result 或空。输出：不含绝对路径的视图；没有结果时返回 null。
 * 为什么剥掉 directory：渲染进程不应拿到项目内的真实路径。
 */
export function publicGeneration(result, state) {
  if (!result) return null;
  const {directory, ownerPid, ...view} = result;
  if(state && !sameImportedTiming(result,importedCuesFor(state))) view.timingChanged=true;
  return view;
}

// Reuse the current separated voice even if the user removed the accompaniment.
// A project without stems can still use a fresh, time-normalized original track.
export async function moraProposal({root,storage,video,generation,directory,normalized,lines,signal,runPython,onProgress,mode}) {
  let audio;
  if (generation.artifacts.some(a=>a.name==='vocals.wav')) {
    const dir=path.join(storage,'generations',generation.id,'stems');
    const report=JSON.parse(await readFile(path.join(dir,'report.json'),'utf8'));
    audio=path.join(dir,'vocals.wav');
    if (generation.videoSha256!==video.metadata.sha256 ||
        await hashFile(audio,signal)!==report.artifacts.find(a=>a.file==='vocals.wav')?.sha256)
      throw new Error('人声与当前素材不匹配，请重新检查分离结果');
  } else {
    const stems=await findVerifiedStems({root,storage,video,signal});
    audio=stems ? path.join(stems.source,'vocals.wav') : normalized;
  }
  signal.throwIfAborted();
  if (audio) return alignMoras({mode,lines,audio,directory,signal,runPython,onProgress});

  // Imported cue sheets and older projects may not have prepared audio.
  const tmp=await mkdtemp(path.join(directory,'mora-audio-'));
  try {
    const prepared=path.join(tmp,'prepared');
    await runPython('prepare_audio.py',[video.path,prepared],signal);
    signal.throwIfAborted();
    return await alignMoras({mode,lines,audio:path.join(prepared,'normalized.wav'),directory,signal,runPython,onProgress});
  } finally {
    await rm(tmp,{recursive:true,force:true});
  }
}
