import {randomUUID} from 'node:crypto';
import path from 'node:path';

export function songTitle(filename) {
  const stem = path.parse(filename).name;
  return (stem.replace(/(?:[【(\[]\s*(?:official\s*)?(?:music video|mv|pv|4k|1080p)\s*[】)\]]|[_ ]+(?:mv|pv|1080p|4k)$)/gi, ' ')
    .replace(/[_\s]+/g, ' ').trim() || stem).slice(0,300);
}

export function attachVideos(state, videos) {
  if (!videos.length) throw new Error('请先选择视频');
  if (videos.length>1 && (state.video || state.text || state.title))
    throw new Error('批量导入需要空白项目，请先新建项目');
  const [video,...rest]=videos;
  const additions=rest.map(item=>({
    version:1,revision:0,projectId:randomUUID(),title:songTitle(item.name),text:'',
    source:'paste',video:item,candidates:[]
  }));
  return {...state,video,importedSubtitles:null,
    title:state.title || (state.text ? '' : songTitle(video.name)),
    songs:[...additions,...(state.songs??[])]};
}
