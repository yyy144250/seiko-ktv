/**
 * 本文件处理「把选中的视频挂到当前工作区 / 拆成多个新项目」的纯数据变换。
 *
 * 在应用中的位置：
 * - main.mjs 的 video:choose 在 Python 检测完元数据后调用 attachVideos；
 * - 若一次选了多个文件，除第一个留在当前项目外，其余会变成 songs 列表，再由 createSong 落盘。
 *
 * 给 Go/Node 读者的概念：
 * - 这里不读磁盘、不调 Electron。输入是已经带 metadata 的 video 对象。
 * - 返回值里的 songs 只是内存中的待创建项目，真正写目录在 library.mjs。
 */

import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {lyricDraft} from './subtitle-import.mjs';

/**
 * 从视频文件名猜一个项目标题。
 *
 * 输入：filename，通常是 path.basename 后的名字，例如「曲名 Official MV.mp4」。
 * 输出：去掉常见 MV/分辨率后缀、合并空白后的标题，最长 300 字符；去完为空则退回原 stem。
 *
 * 为什么这样做：批量导入时用户还没填歌名，用文件名当默认标题比「未命名」更可用。
 */
export function songTitle(filename) {
  const stem = path.parse(filename).name;
  return (stem.replace(/(?:[【(\[]\s*(?:official\s*)?(?:music video|mv|pv|4k|1080p)\s*[】)\]]|[_ ]+(?:mv|pv|1080p|4k)$)/gi, ' ')
    .replace(/[_\s]+/g, ' ').trim() || stem).slice(0,300);
}

/**
 * 把检测完成的视频列表挂到当前 state。
 *
 * 输入：
 * - state：当前工作区。批量导入要求它是空白项目（无 video、无 text、无 title）。
 * - videos：[{id, name, path, metadata}, ...]，至少一项。
 *
 * 输出：新的 state。第一个视频留在当前项目；其余进入 songs，各自带新 projectId。
 * importedSubtitles 会被清空，因为换了素材后旧时间轴不再适用。
 *
 * 为什么这些检查存在：
 * - 空列表直接拒绝。
 * - 当前项目已有内容时禁止一次导入多个视频，避免把已有歌词和多个 MV 混在一起。
 * - 当前项目已有歌词时不覆盖 title；空白项目才用文件名填标题。
 */
export function attachVideos(state, videos) {
  if (!videos.length) throw new Error('请先选择视频');
  if (videos.length>1 && (state.video || state.text || state.title))
    throw new Error('批量导入需要空白项目，请先新建项目');
  const [video,...rest]=videos;
  const additions=rest.map(item=>({
    version:1,revision:0,projectId:randomUUID(),title:songTitle(item.name),text:'',
    source:'paste',video:item,candidates:[]
  }));
  const draft=!state.video && state.text ? lyricDraft(state.text,state.source,video) : {importedSubtitles:null};
  return {...state,video,...draft,importedInstrumental:null,
    title:state.title || (state.text ? '' : songTitle(video.name)),
    songs:[...additions,...(state.songs??[])]};
}
