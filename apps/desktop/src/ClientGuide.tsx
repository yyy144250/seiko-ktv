/// <reference types="vite/client" />
import {useRef,useState} from 'react';
import {unwrap} from './types';
import {createPortal} from 'react-dom';
import guide from '../shared/client-guide.md?raw';
import './client-guide.css';

const [intro,...sections]=guide.trim().split('\n## ');
const [title,description]=intro.split('\n\n');

export function ClientGuide(){
  const dialog=useRef<HTMLDialogElement>(null);
  const body=useRef<HTMLDivElement>(null);
  const [status,setStatus]=useState('');
  async function copy(){
    try{
      if(window.kana)await unwrap(window.kana.copyClientGuide());
      else await navigator.clipboard.writeText(guide);
      setStatus('已复制，可粘贴给 AI');
    }catch{
      if(body.current)window.getSelection()?.selectAllChildren(body.current);
      setStatus('请按 ⌘C 或 Ctrl+C 复制已选中的说明');
    }
  }
  return <>
    <button className="guide-trigger" onClick={()=>{setStatus('');dialog.current?.showModal();if(body.current)body.current.scrollTop=0;}}>AI 使用说明</button>
    {createPortal(<dialog ref={dialog} className="client-guide" aria-labelledby="guide-title">
      <div className="guide-bar"><h2 id="guide-title">{title.slice(2)}</h2>
        <button onClick={()=>dialog.current?.close()}>关闭</button></div>
      <div ref={body} className="guide-body" tabIndex={0}>
        <p>{description}</p>
        {sections.map(section=>{
          const [heading,...paragraphs]=section.trim().split('\n\n');
          return <section key={heading}><h3>{heading}</h3>{paragraphs.map(p=><p key={p}>{p}</p>)}</section>;
        })}
      </div>
      <div className="guide-bar"><span role="status">{status}</span>
        <button className="primary" onClick={()=>void copy()}>复制给 AI</button></div>
    </dialog>,document.body)}
  </>;
}
