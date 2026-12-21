import {randomUUID} from 'node:crypto';
import path from 'node:path';

export function songTitle(filename) {
  const stem = path.parse(filename).name;
  return (stem.replace(/(?:[【(\[]\s*(?:official\s*)?(?:music video|mv|pv|4k|1080p)\s*[】)\]]|[_ ]+(?:mv|pv|1080p|4k)$)/gi, ' ')
    .replace(/[_\s]+/g, ' ').trim() || stem).slice(0,300);
}

// The active song stays at the top level for compatibility with v1 workspaces.
// Archived songs never contain credentials or nested project lists.
export function projectList(state) {
  return [state,...(state.songs ?? [])].map(song=>({
    id:song.projectId ?? 'default', title:song.title || song.video?.name || '未命名项目'
  }));
}

export function changeProject(state, action, id) {
  const {profiles,songs = [],...current} = state;
  current.projectId ??= 'default';
  let next;
  if(action==='open'){
    next=songs.find(song=>song.projectId===id);
    if(!next) throw new Error('找不到该项目');
  } else if(action==='new'){
    next={version:1,projectId:randomUUID(),title:'',text:'',source:'paste',video:null,candidates:[]};
  } else if(action==='copy'){
    next={...structuredClone(current),projectId:randomUUID(),title:(current.title.slice(0,294)||'未命名')+' · 副本',exportRecord:null};
  } else throw new Error('未知项目操作');
  return {...next,profiles,revision:state.revision+1,songs:[current,...songs.filter(song=>song!==next)]};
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
