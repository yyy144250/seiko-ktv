import {readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {SEPARATOR_MODEL, SOFA_MODEL, resolveAsrModel} from '../shared/models.mjs';

export function localModel(id) {
  if (id===SOFA_MODEL) return {id,name:'SOFA 日语歌声',mb:378};
  if (id===SEPARATOR_MODEL) return {id,name:'本地人声分离',mb:64};
  const asr=resolveAsrModel(id);
  if (!asr) throw new Error('未知本地模型');
  return {id:asr.id,name:asr.name,mb:asr.id.endsWith('turbo')?1550:2950};
}

// Downloads come from different providers. Count actual new cache bytes
// without following snapshot links or reporting filenames to the renderer.
async function bytes(folder) {
  let total=0;
  for (const file of await readdir(folder,{withFileTypes:true}).catch(()=>[])) {
    const full=path.join(folder,file.name);
    if (file.isDirectory()) total+=await bytes(full);
    if (file.isFile()) total+=await stat(full).then(s=>s.size,()=>0);
  }
  return total;
}

async function watchDownload(item,label,progress) {
  progress(label,null);
  if (!process.env.KANA_MODEL_DIR) return ()=>{};
  const folder=path.join(process.env.KANA_MODEL_DIR,
    item.id===SOFA_MODEL?'sofa':item.id===SEPARATOR_MODEL?'separator':'asr');
  const baseline=await bytes(folder);
  let stopped=false, pending=false;
  const timer=setInterval(async()=>{
    if (pending) return;
    pending=true;
    const mb=Math.floor(((await bytes(folder))-baseline)/1024**2);
    pending=false;
    if (!stopped && mb>0) progress(label+' · 已写入 '+mb+' MB', Math.min(.99,mb/item.mb));
  },1500);
  return ()=>{ stopped=true;clearInterval(timer); };
}

// Only an explicit desktop action can approve network access. Preflight,
// CLI and MCP never start a download.
export async function ensureLocalModels(ids,{run,signal,confirm,progress}) {
  const required=[...new Map(ids.map(id=>{const item=localModel(id);return [item.id,item];})).values()];
  const {models}=JSON.parse(await run('manage_models.py',['list'],signal));
  const missing=required.filter(item=>!models.some(m=>m.id===item.id && m.installed===true));
  signal.throwIfAborted();
  if (!missing.length) return;
  if (confirm && !await confirm(missing)) throw new Error('已取消下载，未开始处理');
  for (const [index,item] of missing.entries()) {
    signal.throwIfAborted();
    const stop=await watchDownload(item,'正在下载并校验 '+item.name+'（'+(index+1)+'/'+missing.length+'）',progress);
    try {
      signal.throwIfAborted();
      const output=await run('manage_models.py',['install','--model',item.id],signal,{allowNetwork:true});
      signal.throwIfAborted();
      const result=JSON.parse(output.trim().split('\n').at(-1));
      if (!result.models.some(m=>m.id===item.id && m.installed===true)) throw new Error('模型不完整');
    } catch(error) {
      signal.throwIfAborted();
      if (error.code==='ENOSPC') throw error;
      throw new Error(item.name+' 下载或校验失败，请检查网络和磁盘空间后重试。已安装的模型会保留。');
    } finally { stop(); }
  }
  progress('模型已就绪，正在继续处理…',null);
}
