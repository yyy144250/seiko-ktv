import { access, readFile, writeFile, mkdir, rename, stat, copyFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cleanText, lyricLines, textDigest } from './domain.mjs';
import {SEPARATOR_MODEL, canonicalAsrModel, isAsrModel} from '../shared/models.mjs';

export {SEPARATOR_MODEL as separatorModel};
const separatorModel = SEPARATOR_MODEL;
export function generationOptions(value) {
  if (!value || typeof value.align !== 'boolean' || !['separate', 'original'].includes(value.audio)
      || !isAsrModel(value.model)) throw new Error('请选择有效的生成方式');
  return {align: value.align, audio: value.audio, model: canonicalAsrModel(value.model)};
}
export function sameGenerationInput(result, video, text) {
  return Boolean(result && video && result.videoId === video.id && result.textDigest === textDigest(cleanText(text)));
}
export async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifiedStems(directory, video, modelHash) {
  const report=JSON.parse(await readFile(path.join(directory,'report.json'),'utf8'));
  if(report.model!==separatorModel || report.modelFiles?.[separatorModel]!==modelHash) throw new Error('模型版本不同');
  for(const name of ['instrumental.wav','vocals.wav']) {
    const asset=report.artifacts.find(a=>a.file===name);
    if(!asset || Math.abs(asset.samples/asset.sampleRate*1e6-video.metadata.durationUs)>50000 || !asset.channels || await hashFile(path.join(directory,name))!==asset.sha256) throw new Error('缓存校验失败');
  }
}
// Reuse only verified outputs for the same source and model. Never use lyrics in
// the separation key: correcting a line must not recompute a four-minute stem.
async function reuseStems(storage, directory, video, signal, modelHash) {
  const entries=await readdir(path.join(storage,'generations'),{withFileTypes:true});
  for(const entry of entries.reverse()) {
    signal.throwIfAborted();
    const previous=path.join(storage,'generations',entry.name);
    if(!entry.isDirectory() || previous===directory)continue;
    try {
      const result=JSON.parse(await readFile(path.join(previous,'result.json'),'utf8'));
      if(result.videoSha256!==video.metadata.sha256 || result.phases.find(p=>p.id==='separation')?.status!=='succeeded')continue;
      const source=path.join(previous,'stems');await verifiedStems(source,video,modelHash);
      const target=path.join(directory,'stems');await mkdir(target,{recursive:true});
      for(const name of ['instrumental.wav','vocals.wav','report.json'])await copyFile(path.join(source,name),path.join(target,name));
      return result.id;
    } catch(error) { if(signal.aborted)throw error; }
  }
  return null;
}

// Orchestration owns status and never edits the user's accepted lyric draft.
// Persist after each phase so completed work remains visible on partial failure.
export async function generateArtifacts({root, storage, video, text, options, signal, runPython, publish, importedCues}) {
  options = generationOptions(options);
  text = cleanText(text);
  const lines = lyricLines(text);
  if (!video?.metadata?.sha256 || !video.metadata.audioCodec) throw new Error('请先完成有音轨的 MV 素材检测');
  if (!lines.length) throw new Error('请先准备歌词');
  if (lines.length > 2000) throw new Error('单次生成最多支持 2000 行歌词');
  const id = randomUUID(), directory = path.join(storage, 'generations', id);
  await mkdir(directory, {recursive: true});
  const result = {id, videoId: video.id, videoName: video.name, videoSha256: video.metadata.sha256,
    textDigest: textDigest(text), options, status: 'running', createdAt: new Date().toISOString(),
    directory, lines, phases: [
      {id: 'media', label: '检查素材', status: 'pending'},
      {id: 'readings', label: '生成平假名', status: 'pending'},
      {id: 'separation', label: '准备音轨', status: options.audio === 'original' && (!options.align || importedCues) ? 'skipped' : 'pending'},
      {id: 'alignment', label: importedCues?'使用导入时间轴':'对齐演唱时间', status: options.align || importedCues ? 'pending' : 'skipped'},
    ], artifacts: []};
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
      if (await hashFile(video.path) !== video.metadata.sha256) throw new Error('视频文件已变化，请返回素材步骤重新检测');
      await writeFile(path.join(directory, 'lyrics.json'), JSON.stringify(lines, null, 2));
    });
    await phase(1, async () => {
      await runPython('generate_readings.py', [path.join(directory, 'lyrics.json'), path.join(directory, 'readings.json')], signal);
      const readings = JSON.parse(await readFile(path.join(directory, 'readings.json'), 'utf8'));
      if (readings.length !== lines.length || readings.some((line, i) => line.id !== lines[i].id || line.surface !== lines[i].surface)) throw new Error('读音结果与歌词不一致');
      result.lines = readings;
    });
    const prepared = path.join(directory, 'prepared');
    let analysisAudio;
    await phase(2, async () => {
      if(options.audio==='separate') {
        const modelPath=path.join(process.env.KANA_MODEL_DIR || path.join(root,'.local/models'),'separator',separatorModel);
        try {
          const reused=await reuseStems(storage,directory,video,signal,await hashFile(modelPath));
          if(reused){result.phases[2].message='已校验并复用现有伴奏与人声';result.reusedSeparationFrom=reused;
            result.artifacts=['instrumental.wav','vocals.wav'].map(file=>({name:file,relativePath:`stems/${file}`}));analysisAudio=path.join(directory,'stems/vocals.wav');return;}
        } catch(error) {if(signal.aborted)throw error;}
      }
      await runPython('prepare_audio.py', [video.path, prepared], signal);
      analysisAudio = path.join(prepared, 'audio.wav');
      if (options.audio === 'original') { result.phases[2].message = '保留原声，已准备对齐音轨'; return; }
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
    await phase(3, async () => {
      if(importedCues) {
        if(importedCues.length!==lines.length || importedCues.some((c,i)=>c.surface!==lines[i].surface)) throw new Error('导入字幕已与正文不一致，请重新导入或使用演唱对齐');
        let previous=0;
        result.lines=result.lines.map((line,i)=>{const cue=importedCues[i];const valid=Number.isSafeInteger(cue.startUs)&&Number.isSafeInteger(cue.endUs)&&cue.startUs>=previous&&cue.startUs<cue.endUs&&cue.endUs<=video.metadata.durationUs;previous=cue.endUs;
          if(!valid)throw new Error('导入字幕时间越界或重叠');return {...line,timing:{startUs:cue.startUs,endUs:cue.endUs,valid:true,issues:['imported-timing-needs-review']}};});
        result.phases[3].status='needs-review';result.phases[3].message='保留文件时间轴，已跳过模型对齐';return;
      }
      if (!analysisAudio) throw new Error('缺少分析音轨，请重新生成');
      const aligned = path.join(directory, 'alignment');
      await runPython('align_local.py', [analysisAudio, path.join(directory, 'lyrics.json'), aligned, '--model', options.model], signal);
      const report = JSON.parse(await readFile(path.join(aligned, 'report.json'), 'utf8'));
      result.alignmentReport = {status: report.status, issueCounts: report.issueCounts || {}, provider: report.provider, device: report.device, fallback: report.fallback || null};
      let candidates;
      try { candidates = JSON.parse(await readFile(path.join(aligned, 'candidates.json'), 'utf8')); }
      catch { throw new Error('对齐未保留全部歌词，请检查歌词版本后重试'); }
      if (candidates.length !== lines.length || candidates.some((c, i) => c.id !== lines[i].id || c.surface !== lines[i].surface)) throw new Error('对齐结果与歌词不一致');
      let previousEnd = 0, invalid = false;
      result.lines = result.lines.map((line, i) => {
        const cue = candidates[i];
        const valid = Number.isSafeInteger(cue.startUs) && Number.isSafeInteger(cue.endUs)
          && cue.startUs >= previousEnd && cue.startUs >= 0 && cue.startUs < cue.endUs && cue.endUs <= video.metadata.durationUs;
        if (Number.isSafeInteger(cue.endUs)) previousEnd = Math.max(previousEnd, cue.endUs);
        invalid ||= !valid;
        return {...line, timing: {startUs: cue.startUs, endUs: cue.endUs, valid, issues: cue.issues || []}};
      });
      if (invalid || report.status === 'failed-validation') throw new Error('部分歌词时间无效，已保留结果与问题，不能直接用于成片');
      result.phases[3].status = 'needs-review';
      result.phases[3].message = report.fallback
        ? report.fallback + '。已生成时间候选，歌唱对齐仍需逐句校对'
        : '已生成时间候选，歌唱对齐仍需逐句校对';
    });
    signal.throwIfAborted();
    if (await hashFile(video.path) !== video.metadata.sha256) throw new Error('视频在处理期间已变化，请重新检测素材');
    result.status = result.phases.some(p => p.status === 'failed') ? 'partial' : 'needs-review';
  } catch (error) {
    result.status = signal.aborted ? 'cancelled' : 'failed';
    result.error = signal.aborted ? '任务已取消，已完成的阶段已保留' : error.message;
  }
  for (const phase of result.phases) if (phase.status === 'pending' || phase.status === 'running') phase.status = signal.aborted ? 'cancelled' : 'skipped';
  result.finishedAt = new Date().toISOString();
  await commit();
  return result;
}

export function publicGeneration(result) {
  if (!result) return null;
  const {directory, ...view} = result;
  return view;
}
