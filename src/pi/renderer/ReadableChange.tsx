import { Fragment, useMemo, type ReactNode } from 'react';
import { Markdown } from '../../renderer/ui';
import { diffRows, diffHunkStarts, type SnapshotDiff, type DiffRow } from './workbench-diff-model';
import './readable-change.css';

// Keep changes as React text. Never feed generated HTML or diff markers into a Markdown parser.
function replace(before:string|undefined,after:string|undefined,cell=false):ReactNode {
  if(before===after)return after;
  if(before===undefined)return <ins>{after || '空行'}</ins>;
  if(after===undefined)return <del>{before || '空行'}</del>;
  const a=Array.from(before), b=Array.from(after);
  let start=0,end=0;
  if(!cell){
    while(start<a.length && a[start]===b[start])start++;
    while(end<Math.min(a.length,b.length)-start && a[a.length-1-end]===b[b.length-1-end])end++;
  }
  const old=a.slice(start,a.length-end).join(''), next=b.slice(start,b.length-end).join('');
  return <>{a.slice(0,start).join('')}{old&&<del>{old}</del>}{old&&next&&<span className="fr-arrow"> → </span>}{next&&<ins>{next}</ins>}{a.slice(a.length-end).join('')}</>;
}
type Line=Extract<DiffRow,{kind:'context'|'change'}>;
function cells(text?:string){
  if(!text || !/^\s*\|.*\|\s*$/.test(text) || text.includes('\\|') || text.includes('`'))return;
  return text.trim().slice(1,-1).split('|').map(s=>s.trim());
}
function presentation(row:Line){
  const old=row.before?.text,next=row.after?.text;
  const a=cells(old),b=cells(next);
  const cols=b??a;
  if(!cols || (row.before&&!a) || (row.after&&!b) || (a&&b&&a.length!==b.length))return;
  if(row.kind==='change' && old!==undefined && next!==undefined && a?.every((s,i)=>s===b?.[i]))return;
  return {a,b,cols};
}
export function ReadableChange({text,created,markdown,diff,only,hunks,active}:{text:string;created:boolean;markdown:boolean;diff:SnapshotDiff;only:boolean;hunks:number[];active?:number}) {
  const rows=useMemo(()=>created?[]:diffRows(diff,true),[diff,created]);
  if(created)return <div className="fr-reading file-reading" data-diff-hunk={hunks[0]}>{!text?'空文件':markdown?<Markdown text={text}/>:<pre>{text}</pre>}</div>;
  const starts=diffHunkStarts(rows);
  const props=(index:number)=>{
    const h=hunks[starts.indexOf(index)];
    return {'data-diff-hunk':h,'data-current':h!==undefined&&h===active?true:undefined};
  };
  const blocks:ReactNode[]=[];
  for(let i=0;i<rows.length;i++){
    const row=rows[i];
    if(!('after' in row || 'before' in row))continue;
    const raw=row.after?.text??row.before?.text??'';
    const head=markdown && presentation(row);
    const sep=rows[i+1];
    const divider=head && sep && sep.kind==='context' && presentation(sep);
    if(head && row.kind==='context' && divider && divider.cols.length===head.cols.length && divider.cols.every(s=>/^:?-{1,}:?$/.test(s))){
      const table:ReactNode[]=[];
      const key=i;
      i++;
      while(i+1<rows.length){
        const line=rows[i+1];
        if(line.kind!=='change' && line.kind!=='context')break;
        const parsed=presentation(line);
        if(!parsed || parsed.cols.length!==head.cols.length)break;
        i++;
        if(only && line.kind==='context')continue;
        const state=!parsed.a?'新增':!parsed.b?'删除':undefined;
        table.push(<tr key={i} {...props(i)} data-state={state}>{parsed.cols.map((s,j)=><td key={j}>{state?(parsed.b?s:<del>{s}</del>):replace(parsed.a?.[j],parsed.b?.[j],true)}{!j&&state&&<small> {state}</small>}</td>)}</tr>);
      }
      if(table.length)blocks.push(<div className="fr-table" key={key}><table><thead><tr>{head.cols.map((s,j)=><th key={j}>{s}</th>)}</tr></thead><tbody>{table}</tbody></table></div>);
      continue;
    }
    const title=markdown && raw.match(/^(#{1,6})\s+(.+)$/);
    const list=markdown && /^[-*+] /.test(raw);
    if(only && row.kind==='context' && !title)continue;
    if(!raw.trim() && row.kind==='context')continue;
    const prefix=title?title[1]+' ':list?raw.slice(0,2):'';
    const same=[row.before,row.after].every(v=>!v||v.text.startsWith(prefix));
    const cut=same?prefix.length:0;
    const a=row.before?.text.slice(cut),b=row.after?.text.slice(cut);
    blocks.push(<div key={i} {...props(i)} className={title?(title[1].length===1?'fr-title':'fr-sub'):list?'fr-bullet':'fr-text'}>
      {list&&same&&<span aria-hidden="true">•　</span>}{replace(a,b)}{row.kind==='change'&&a===b&&<small> 换行变化</small>}
    </div>);
  }
  return <div className="fr-reading">{blocks.map((block,i)=><Fragment key={i}>{block}</Fragment>)}</div>;
}
