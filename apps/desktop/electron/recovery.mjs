/** 运行中的任务在生成进程异常退出后可重试，仍存活的进程继续拥有自己的任务。 */
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {sameGenerationInput, isGeneratingHere, hashFile} from './generation.mjs';

export function recoverInterrupted(generation) {
  if (generation?.status !== 'running') return false;
  const pid = generation.ownerPid;
  if (pid === process.pid) {
    if (isGeneratingHere(generation.id)) return false;
  } else if (Number.isSafeInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code !== 'ESRCH') return false; }
  }
  delete generation.ownerPid;
  generation.status = 'interrupted';
  generation.error = '上次生成意外中断，已保留完成的阶段。请检查素材和选项后重新生成。';
  for (const phase of generation.phases ?? []) {
    if (phase.status === 'pending' || phase.status === 'running') phase.status = 'interrupted';
  }
  return true;
}

// 重试可重复失败。保留最近一次成功的结果，手工校对过的部分结果也可以恢复。
export function previousGenerationId({generation, video, text, review, reviewHistory}) {
  if (!sameGenerationInput(generation, video, text)) return undefined;
  const draft = review?.generationId === generation.id ? review : reviewHistory?.[generation.id];
  return generation.status === 'needs-review' || draft?.revision > 0 ? generation.id : generation.previousId;
}

/** 只允许恢复属于当前素材和正文的历史结果。检查完成后才切换，失败时不改当前草稿。 */
export async function restoreGeneration(song, storage, generationId, signal) {
  const current = song.generation;
  const id = current?.previousId;
  if (!current || current.id !== generationId || !['failed','interrupted','cancelled','partial'].includes(current.status)
      || typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || id === generationId) {
    throw new Error('未找到可恢复的上一版，请重新打开项目');
  }
  const directory = path.join(storage,'generations',id);
  let saved;
  try { saved = JSON.parse(await readFile(path.join(directory,'result.json'),'utf8')); }
  catch { throw new Error('上一版生成记录缺失或损坏，请重新生成'); }
  if (saved?.id !== id || !Array.isArray(saved.lines) || !saved.lines.length || !Array.isArray(saved.artifacts)
      || !Array.isArray(saved.phases) || saved.status === 'running' || !sameGenerationInput(saved,song.video,song.text)
      || !saved.videoSha256 || saved.videoSha256 !== song.video.metadata?.sha256) {
    throw new Error('上一版结果无效，或与当前素材和歌词不匹配');
  }
  if (await hashFile(song.video.path,signal) !== saved.videoSha256) throw new Error('原视频已变化，请重新检测');
  const tracks=['instrumental.wav','vocals.wav'].filter(name=>saved.artifacts.some(a=>a.name===name));
  if (tracks.length) {
    const stems=path.join(directory,'stems');
    try {
      const report=JSON.parse(await readFile(path.join(stems,'report.json'),'utf8'));
      for (const name of tracks) {
        const asset=report.artifacts.find(a=>a.file===name);
        if (!asset || await hashFile(path.join(stems,name),signal)!==asset.sha256) throw new Error('音轨校验失败');
      }
    } catch {
      signal.throwIfAborted();
      throw new Error('上一版的音轨缺失或损坏，请重新生成');
    }
  }
  signal.throwIfAborted();
  if (song.review) song.reviewHistory = {...song.reviewHistory,[song.review.generationId]:song.review};
  song.generation = {...saved,directory};
  song.review = song.reviewHistory?.[id] ?? null;
}
