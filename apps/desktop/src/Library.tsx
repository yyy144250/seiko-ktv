import {useEffect,useState} from 'react';
import {unwrap,type SongCard,type LibraryAction} from './types';
import './library.css';

const labels={new:'新建项目',copy:'创建副本',rename:'重命名'};
export function Library({enter}:{enter:()=>void}){
  const api=window.kana;
  const [root,setRoot]=useState(''),[items,setItems]=useState<SongCard[]>([]);
  const [query,setQuery]=useState(''),[name,setName]=useState('');
  const [form,setForm]=useState<{action:keyof typeof labels;id?:string}|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  async function run(action?:LibraryAction,id?:string){
    if(!api||busy)return;
    setBusy(true);setError('');
    try{
      if(action)await unwrap(api.project({action,id,name}));
      if(action==='open'||action==='new'){enter();return;}
      if(action==='reveal')return;
      setForm(null);
      const data=await unwrap(api.library());
      setRoot(data.root);setItems(data.items);
      if(action!=='trash')setQuery('');
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  useEffect(()=>{void run();},[]);
  function edit(action:keyof typeof labels,item?:SongCard){
    setError('');
    setForm({action,id:item?.id});
    setName(item?(action==='copy'?item.name.slice(0,95)+' · 副本':item.name):'');
  }
  const shown=items.filter(item=>(item.name+' '+(item.video??'')).toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="catalog">
    <header><div className="brand"><span className="brand-mark"><i/><i/><i/><i/><i/></span><div>seiko<small>KTV STUDIO</small></div></div>
      <div className="location"><button title={root} disabled={busy||!root} onClick={()=>run('reveal')}>在 Finder 打开项目库</button>
      <details><summary>切换位置</summary><div><strong>项目库文件夹</strong><p>{root||'未连接'}</p>
        <p>选择空文件夹或已有项目库。切换后原项目保留在原位置。</p>
        <button disabled={busy} onClick={()=>run('choose')}>选择文件夹…</button>
        <button disabled={busy} onClick={()=>run('default')}>使用默认位置</button></div></details></div>
    </header>
    <section className="collection">
      <div className="collection-title"><h1>我的项目 <small>{items.length}</small></h1>
        <input type="search" aria-label="搜索项目" placeholder="搜索项目或视频" value={query} onChange={e=>setQuery(e.target.value)}/>
        <button className="primary" disabled={busy||!root} onClick={()=>edit('new')}>＋ 新建项目</button>
      </div>
      {!form&&error&&<p className="warning" role="alert">{error}</p>}
      {busy&&<p role="status">正在处理项目…</p>}
      {!busy&&!shown.length&&<div className="no-songs"><h2>{items.length?'没有匹配的项目':'开始制作第一首歌'}</h2><p>{items.length?'试试其他关键词':'新建项目后，导入 MV 或批量选择视频。'}</p></div>}
      <div className="song-grid">{shown.map(item=><article key={item.id}>
        <button className="open-song" disabled={busy||item.broken} onClick={()=>run('open',item.id)}>
          <div className={'art tone'+(parseInt(item.id.slice(0,2),16)%5)}>
            {item.cover?<img src={item.cover} alt=""/>:<><div className="disc"/><b>{item.name.match(/^未命名项目 (\d+)$/)?.[1]||Array.from(item.name)[0]}</b></>}
            <span>{item.stage}{item.total>0?' · '+item.confirmed+'/'+item.total:''}</span>
          </div>
          <strong title={item.name}>{item.name}</strong>
          <small>{item.edited?'编辑于 '+new Date(item.edited).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):item.id}</small>
        </button>
        <fieldset disabled={busy}><button disabled={item.broken} onClick={()=>edit('rename',item)}>重命名</button>
          <button disabled={item.broken} onClick={()=>edit('copy',item)}>复制</button>
          <button onClick={()=>run('reveal',item.id)}>文件夹</button>
          <button disabled={item.broken} onClick={()=>run('trash',item.id)}>删除</button>
        </fieldset>
      </article>)}</div>
    </section>
    {form&&<div className="name-layer"><form role="dialog" aria-modal="true" aria-label={labels[form.action]}
      onKeyDown={e=>{if(!busy&&e.key==='Escape')setForm(null);}}
      onSubmit={e=>{e.preventDefault();void run(form.action,form.id);}}>
      <h2>{labels[form.action]}</h2>
      <label>项目名称<input autoFocus onFocus={e=>e.target.select()} maxLength={100} value={name} placeholder="例如：夜に駆ける · 现场版" onChange={e=>setName(e.target.value)}/></label>
      <p>项目名称与歌词搜索使用的歌名分开保存。</p>
      {error&&<p role="alert" className="warning">{error}</p>}
      <div><button type="button" disabled={busy} onClick={()=>{setForm(null);setError('');}}>取消</button>
      <button className="primary" disabled={busy||!name.trim()}>{form.action==='rename'?'保存':labels[form.action]}</button></div>
    </form></div>}
  </div>;
}
