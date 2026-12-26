/**
 * 项目库页面：列出、搜索、新建、复制、移动、删除歌曲项目和文件夹。
 *
 * 通过 `window.kana.library()` / `window.kana.project()` 与 Electron 主进程通信。
 * 浏览器预览时 `window.kana` 不存在，操作会被 `run` 直接跳过。
 *
 * React：`useState` 保存列表、搜索词、当前文件夹和弹窗表单；`useEffect` 在挂载时
 * 拉取一次项目库。打开或新建成功后调用 `enter()` 进入工作室。
 */
import {useEffect,useState} from 'react';
import {unwrap,type SongCard,type SongFolder,type LibraryAction,type BatchReport} from './types';
import {DEFAULT_ASR_MODEL} from '../shared/models.mjs';
import {ClientGuide} from './ClientGuide';
import {Brand} from './Brand';
import './library.css';

/** 需要弹出名称/移动对话框的操作及其标题。 */
const labels={new:'新建项目',copy:'创建副本',rename:'重命名',newFolder:'新建文件夹',renameFolder:'重命名文件夹',move:'移动到文件夹'};
type FormAction=keyof typeof labels;

const batchLabels:Record<string,string> = {
  'needs-review':'已生成', partial:'部分失败', failed:'失败', skipped:'跳过', cancelled:'已取消', 'not-started':'未开始',
};

function BatchSummary({report}:{report:BatchReport}){
  const {summary, generated}=report;
  const counts=Object.entries(batchLabels).flatMap(([status,label])=>{
    if(status==='needs-review')return [];
    const count=summary.filter(item=>item.status===status).length;
    return count ? [label+' '+count+' 首'] : [];
  });
  const incomplete=summary.filter(item=>item.status!=='needs-review');
  const retry=incomplete.some(item=>item.status!=='skipped');
  return <section className="batch-summary">
    <strong role="status">本次生成 {generated} 首{counts.length?' · '+counts.join(' · '):''}</strong>
    {retry&&<p>处理问题后再次点击「批量生成未完成项目」，已生成的项目会自动跳过。</p>}
    {!!incomplete.length&&<details open={retry}>
      <summary>查看未完成和跳过的项目</summary>
      <ul>{incomplete.map(item=><li key={item.id}>
        <b>{item.name}</b> · {batchLabels[item.status]||item.status}{item.reason&&' · '+item.reason}
      </li>)}</ul>
    </details>}
  </section>;
}

/** 项目库主组件。`enter` 由外层 `Studio` 传入，用于切到编辑工作室。 */
export function Library({enter}:{enter:()=>void}){
  const api=window.kana;
  const [root,setRoot]=useState(''),[items,setItems]=useState<SongCard[]>([]),[folders,setFolders]=useState<SongFolder[]>([]);
  const [query,setQuery]=useState(''),[name,setName]=useState(''),[folder,setFolder]=useState<string|null>(null);
  const [form,setForm]=useState<{action:FormAction;id?:string;folder?:string|null}|null>(null);
  const [moveTo,setMoveTo]=useState<string|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const [batchProgress,setBatchProgress]=useState(''),[stopping,setStopping]=useState(false);
  const [batchReport,setBatchReport]=useState<BatchReport|null>(null);
  const [agentMessage,setAgentMessage]=useState('');
  const locked=busy||!!agentMessage;
  /**
   * 执行项目库操作并刷新列表。`open`/`new` 成功后进入工作室；`reveal` 只打开文件夹。
   * 重命名文件夹后同步当前浏览路径；删除当前文件夹则回到全部项目。
   */
  async function run(action?:LibraryAction,id?:string,nextFolder?:string|null){
    if(!api||busy)return;
    setBusy(true);setError('');
    const currentForm=form;
    try{
      if(action)await unwrap(api.project({action,id,name,folder:nextFolder===undefined?folder:nextFolder}));
      if(action==='open'||action==='new'){enter();return;}
      if(action==='reveal')return;
      setBatchReport(null);
      setForm(null);
      const data=await unwrap(api.library());
      setRoot(data.root);setItems(data.items);setFolders(data.folders||[]);
      if(action==='renameFolder'&&currentForm?.folder)setFolder(name);
      if(action==='trashFolder'&&folder===currentForm?.folder)setFolder(null);
      if(action!=='trash'&&action!=='trashFolder')setQuery('');
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  // 挂载时加载项目库。空依赖表示只跑一次，类似 Go 里启动时读一次目录。
  useEffect(()=>{void run();},[]);
  useEffect(()=>{
    if(!api?.onAgent)return;
    const stop=api.onAgent(status=>setAgentMessage(status.active?(status.message||'AI 正在操作'):''));
    const stopReload=api.onAgentReload?.(()=>{
      void unwrap(api.library()).then(data=>{setRoot(data.root);setItems(data.items);setFolders(data.folders||[]);}).catch(()=>{});
    });
    return ()=>{stop();stopReload?.();};
  },[api]);
  async function batch(){
    if(!api||locked)return;
    setBusy(true);setError('');setBatchReport(null);setBatchProgress('正在检查项目库…');
    const stop=api.onProgress(value=>{
      const message=typeof value==='string'?value:value.message;
      if(message)setBatchProgress(message);
    });
    try{
      const result=await unwrap(api.batchGenerate({options:{align:true,audio:'separate',model:DEFAULT_ASR_MODEL}}));
      setBatchReport(result);
    }catch(e){setError((e as Error).message);}
    finally{stop();setBatchProgress('');setStopping(false);}
    try{
      const data=await unwrap(api.library());
      setRoot(data.root);setItems(data.items);setFolders(data.folders||[]);
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  async function cancelBatch(){
    if(!api||!batchProgress||stopping)return;
    setStopping(true);
    try{await unwrap(api.cancel());}
    catch(e){setError((e as Error).message);setStopping(false);}
  }
  /** 打开名称或移动对话框，并预填当前项目/文件夹名。复制时追加「· 副本」。 */
  function edit(action:FormAction,item?:SongCard,folderName?:string|null){
    setError('');
    setForm({action,id:item?.id,folder:folderName===undefined?folder:folderName});
    setMoveTo(item?.folder??null);
    setName(item?(action==='copy'?item.name.slice(0,95)+' · 副本':item.name):folderName||'');
  }
  const searching=!!query.trim();
  // 搜索时跨文件夹匹配名称/视频/文件夹；否则只显示当前文件夹内的项目。
  const shown=items.filter(item=>{
    const hay=(item.name+' '+(item.video??'')+' '+(item.folder??'')).toLowerCase();
    if(searching)return hay.includes(query.trim().toLowerCase());
    return (item.folder??null)===(folder??null);
  });
  const shownFolders=searching?[]:folder?[]:folders;
  return <div className="catalog">
    <header><Brand/>
      <div className="location"><ClientGuide/><button title={root} disabled={locked||!root} onClick={()=>run('reveal')}>在{window.kana?.fileManager || 'Finder'}打开项目库</button>
      <details><summary>切换位置</summary><div><strong>项目库文件夹</strong><p>{root||'未连接'}</p>
        <p>选择空文件夹或已有项目库。切换后原项目保留在原位置。</p>
        <button disabled={locked} onClick={()=>run('choose')}>选择文件夹…</button>
        <button disabled={locked} onClick={()=>run('default')}>使用默认位置</button></div></details></div>
    </header>
    <section className="collection">
      <div className="collection-title">
        <h1>{folder?folder:'我的项目'} <small>{searching?shown.length:folder?shown.length:folders.length+shown.length}</small></h1>
        {folder&&<button disabled={locked} onClick={()=>setFolder(null)}>← 全部项目</button>}
        <input type="search" aria-label="搜索项目" placeholder="搜索项目、视频或文件夹" value={query} onChange={e=>setQuery(e.target.value)}/>
        {!folder&&<button disabled={locked||!root} onClick={()=>edit('newFolder')}>新建文件夹</button>}
        <button className="primary" disabled={locked||!root} onClick={()=>edit('new')}>＋ 新建项目</button>
        <button disabled={locked||!root||!api} title="处理整个项目库，失败或中断的项目沿用原选项重试" onClick={()=>void batch()}>批量生成未完成项目</button>
      </div>
      {folder&&<p className="folder-path">文件夹 · {folder} · 可把同一歌手的歌放在这里</p>}
      {agentMessage&&<p className="agent-banner" role="status">{agentMessage}。完成后列表会自动刷新。</p>}
      {!form&&error&&<p className="warning" role="alert">{error}</p>}
      {batchProgress?<div className="batch-summary">
        <span role="status">{stopping?'正在停止，保留已完成的阶段…':batchProgress}</span>
        <button disabled={stopping} onClick={()=>void cancelBatch()}>取消批量生成</button>
      </div>:busy&&<p role="status">正在处理项目…</p>}
      {batchReport&&<BatchSummary report={batchReport}/>}
      {!busy&&!shown.length&&!shownFolders.length&&<div className="no-songs"><div className="empty-star" aria-hidden="true">♪</div><h2>{items.length||folders.length?'没有匹配的项目':'开始制作第一首歌'}</h2><p>{items.length||folders.length?'试试其他关键词':'可以先建文件夹，再把同一歌手的歌放进去。'}</p></div>}
      {!!shownFolders.length&&<div className="folder-grid">{shownFolders.map(item=><article key={item.name} className="folder-card">
        <button className="open-folder" disabled={locked} onClick={()=>setFolder(item.name)}>
          <strong>{item.name}</strong>
          <small>{item.count} 首歌</small>
        </button>
        <fieldset disabled={locked}>
          <button onClick={()=>edit('renameFolder',undefined,item.name)}>重命名</button>
          <button onClick={()=>run('reveal',undefined,item.name)}>文件夹</button>
          <button onClick={()=>run('trashFolder',undefined,item.name)}>删除</button>
        </fieldset>
      </article>)}</div>}
      <div className="song-grid">{shown.map(item=><article key={item.id}>
        <button className="open-song" disabled={locked||item.broken} onClick={()=>run('open',item.id)}>
          <div className={'art tone'+(parseInt(item.id.slice(0,2),16)%5)}>
            {item.cover?<img src={item.cover} alt=""/>:<><div className="disc"/><b>{item.name.match(/^未命名项目 (\d+)$/)?.[1]||Array.from(item.name)[0]}</b></>}
            <span>{item.stage}{item.total>0?' · '+item.confirmed+'/'+item.total:''}</span>
          </div>
          <strong title={item.name}>{item.name}</strong>
          {item.recoveredFromBackup&&<small className="recovery-note">已从备份恢复，请核对最近修改</small>}
          <small>{searching&&item.folder?item.folder+' · ':''}{item.edited?'编辑于 '+new Date(item.edited).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):item.id}</small>
        </button>
        <fieldset disabled={locked}><button disabled={item.broken} onClick={()=>edit('rename',item)}>重命名</button>
          <button disabled={item.broken} onClick={()=>edit('copy',item)}>复制</button>
          <button disabled={item.broken} onClick={()=>edit('move',item,item.folder??null)}>移动</button>
          <button onClick={()=>run('reveal',item.id)}>文件夹</button>
          <button disabled={item.broken} onClick={()=>run('trash',item.id)}>删除</button>
        </fieldset>
      </article>)}</div>
    </section>
    {form&&<div className="name-layer"><form role="dialog" aria-modal="true" aria-label={labels[form.action]}
      onKeyDown={e=>{if(!busy&&e.key==='Escape')setForm(null);}}
      onSubmit={e=>{e.preventDefault();void run(form.action,form.id,form.action==='move'?moveTo:form.folder);}}>
      <h2>{labels[form.action]}</h2>
      {form.action==='move'?<>
        <label>放到
          <select autoFocus value={moveTo??''} onChange={e=>setMoveTo(e.target.value||null)}>
            <option value="">未分类</option>
            {folders.map(item=><option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
        </label>
        <p>移动后，项目仍是一首歌，只是换到对应文件夹。</p>
      </>:<>
        <label>{form.action==='newFolder'||form.action==='renameFolder'?'文件夹名称':'项目名称'}<input autoFocus onFocus={e=>e.target.select()} maxLength={100} value={name} placeholder={form.action==='newFolder'||form.action==='renameFolder'?'例如：米津玄師':'例如：夜に駆ける · 现场版'} onChange={e=>setName(e.target.value)}/></label>
        <p>{form.action==='new'?(folder?`会创建在「${folder}」里。项目名称与歌词搜索使用的歌名分开保存。`:'项目名称与歌词搜索使用的歌名分开保存。'):form.action==='newFolder'||form.action==='renameFolder'?'文件夹用来归类同一歌手或同一系列的歌。':'项目名称与歌词搜索使用的歌名分开保存。'}</p>
      </>}
      {error&&<p role="alert" className="warning">{error}</p>}
      <div><button type="button" disabled={locked} onClick={()=>{setForm(null);setError('');}}>取消</button>
      <button className="primary" disabled={locked||(form.action!=='move'&&!name.trim())}>{form.action==='rename'||form.action==='renameFolder'?'保存':labels[form.action]}</button></div>
    </form></div>}
  </div>;
}
