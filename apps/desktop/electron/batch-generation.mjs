/** 项目库的批量生成。每个项目独立读写，不能借用窗口当前项目的 state 或保存队列。 */
import {protectedLine} from '../shared/review-anchors.mjs';
import {existsSync} from 'node:fs';
import {generateArtifacts, generationOptions, sameGenerationInput} from './generation.mjs';
import {projectFolder, readSong, saveSong} from './library.mjs';
import {previousGenerationId} from './recovery.mjs';

async function generateSong(item, {root, libraryRoot, options, signal, checkModels, runPython}) {
  if (item.broken) throw new Error('无法读取项目，请检查项目文件');
  const song = await readSong(libraryRoot, item.id);
  if (song.recoveredFromBackup) return {status: 'skipped', reason: '已从备份恢复，请先打开项目核对最近修改'};
  const {video, text, generation, importedSubtitles, importedInstrumental} = song;
  if (!video?.metadata?.audioCodec || !text.trim()) {
    return {status: 'skipped', reason: '请先导入带音轨的视频并保存歌词'};
  }
  // readSong 已将上次异常退出留下的运行记录标记为 interrupted。
  if (generation?.status === 'running') return {status: 'skipped', reason: '其他任务正在处理此项目'};
  const current = sameGenerationInput(generation, video, text);
  const importedCues = importedSubtitles?.videoId === video.id && importedSubtitles.text === text
    ? importedSubtitles.cues : undefined;
  // 同一正文也可能重新导入了不同的时间轴或伴奏。已保存的人工稿仍在下面单独保护。
  const sameTiming = !importedCues || (generation?.lines?.length === importedCues.length && importedCues.every((cue,i)=>{
    const timing=generation.lines[i].timing;
    return timing?.startUs===cue.startUs && timing?.endUs===cue.endUs;
  }));
  const sameTrack = generation?.options?.audio !== 'imported'
    || generation.importedInstrumental?.sha256 === importedInstrumental?.sha256;
  if (current && generation.status === 'needs-review' && generation.lines?.length && sameTiming && sameTrack) {
    return {status: 'skipped', reason: '已生成当前视频和歌词的候选'};
  }
  // 仅打开过校对页的初始稿 revision 为 0。保存过手动修改的稿件必须由用户决定是否重做。
  if (generation) {
    const review = song.review?.generationId === generation.id ? song.review : song.reviewHistory?.[generation.id];
    if (review?.revision > 0 || review?.lines?.some(protectedLine) || song.exportRecord?.generationId === generation.id) {
      return {status: 'skipped', reason: '已保存校对或导出，请在项目中确认是否重新生成'};
    }
  }
  if (!existsSync(video.path)) throw new Error('视频文件不存在，请先重新定位');
  const storage = await projectFolder(libraryRoot, item.id);
  // 重试沿用该项目的音轨和模型选择，避免把保留原声的项目改成分离伴奏。
  const chosen = generationOptions(current && generation.options ? generation.options
    : importedInstrumental ? {...options, audio: 'imported'} : options);
  signal.throwIfAborted();
  const {missing, message} = await checkModels({storage, video, options: chosen, importedCues, importedInstrumental});
  signal.throwIfAborted();
  if (missing.length) throw new Error(message);

  const previousId = previousGenerationId(song);
  if (song.review) {
    song.reviewHistory = {...song.reviewHistory, [song.review.generationId]: song.review};
    song.review = null;
  }
  const result = await generateArtifacts({
    root, storage, video, text, options: chosen, signal, runPython, importedCues, importedInstrumental, previousId,
    publish: generation => saveSong(storage, {...song, generation}),
  });
  const failures = result.phases.filter(phase => phase.status === 'failed')
    .map(phase => phase.label + (phase.message ? ' · ' + phase.message : ''));
  return {status: result.status, reason: result.error || failures.join('；') || null};
}

/** 单首失败不影响后续项目。用户取消时保留已完成的统计，并明确标记其余项目未开始。 */
export async function generateBatch({songs, progress, ...context}) {
  const summary = [];
  for (const [index, item] of songs.entries()) {
    const {id, name} = item;
    if (context.signal.aborted) {
      summary.push({id, name, status: 'not-started', reason: '已取消批量任务'});
      continue;
    }
    progress(`正在批量生成 ${name}（${index + 1} / ${songs.length}）`, index / songs.length);
    try {
      summary.push({id, name, ...await generateSong(item, context)});
    } catch (error) {
      if (context.signal.aborted) summary.push({id, name, status: 'cancelled', reason: '任务已取消'});
      else summary.push({id, name, status: 'failed', reason: error.message || '生成失败，请打开项目检查'});
    }
  }
  return {summary, generated: summary.filter(item => item.status === 'needs-review').length};
}
