import type { VoiceNavigation, VoiceReference } from '../personal-voice-contract';
import type { DeliveryRef, DeliveryView } from '../delivery-view-contract';
import { resolveReceipt,type Reports,type ReaderEntry } from './delivery-reader';
import { safeReadTargetPath } from '../shared';

type Result = 'ambiguous'|'invalid'|'missing'|ReaderEntry;
/** Look up an already-visible receipt. Loading the actual document through
 * deliveryView is mandatory; an ASR string is never interpreted as a path. */
export async function voiceDocument(target:VoiceNavigation,reports:Reports,scope:VoiceReference,
  opened:ReaderEntry|undefined,read:(r:DeliveryRef)=>Promise<DeliveryView>,
  checking?:(title:string)=>void):Promise<Result> {
  if(target.kind!=='page'&&target.kind!=='source'&&target.kind!=='report')return 'missing';
  if(opened&&!resolveReceipt(opened,reports))return 'missing';
  const groups=[...reports].reverse();
  const matches=groups.flatMap(([reportId,cards])=>cards.flatMap(c=>{
    if(!c.runId||c.status!=='done'||scope.matterId&&scope.matterId!==c.task.matterId||
        scope.taskId&&scope.taskId!==c.task.id||opened&&opened.reportId!==reportId)return [];
    const r={reportId,taskId:c.task.id,runId:c.runId};
    if(!resolveReceipt(r,reports))return [];
    if(scope.fileRef&&!c.files.some(f=>f.version===scope.fileRef!.version&&f.path===scope.fileRef!.path&&f.sessionId===scope.fileRef!.sessionId))return [];
    return [{r,matter:c.task.matterId}];
  }));
  if(!matches.length)return 'missing';
  if(!opened&&!scope.taskId&&!scope.matterId&&new Set(matches.map(m=>m.matter)).size>1)return 'ambiguous';
  let rows=matches.filter(m=>m.r.reportId===matches[0].r.reportId);
  if(opened)rows=rows.filter(m=>m.r.taskId===opened.taskId&&m.r.runId===opened.runId);
  if(rows.length>8)return 'ambiguous';
  // Show only names that already belong to this visible, authorized receipt.
  // Discovery is not proof of a valid page or of a successful display.
  if (target.kind==='page' && checking) {
    const pin=opened?.file ?? scope.fileRef;
    const files=rows.flatMap(({r})=>(resolveReceipt(r,reports)?.files ?? []).filter(file=>
      file.version && /\.pdf$/iu.test(file.path) && (!pin || (pin.path===file.path && pin.version===file.version)) &&
      resolveReceipt({...r,file:{path:file.path,version:file.version}},reports)));
    const name=files.length===1 ? files[0].path+' 的' : '';
    checking('正在查找'+name+'第 '+target.page+' 页');
  }
  const available:ReaderEntry[]=[];
  for(const {r} of rows){
    const view=await read(r);
    const source=target.kind==='source';
    for(const d of view.documents){
      if(!safeReadTargetPath(d.path)||!d.version||d.role!==(source?'source':'result'))continue;
      const fixed=opened?.file??scope.fileRef;
      if(!source&&fixed&&(fixed.version!==d.version||fixed.path!==d.path))continue;
      const pin={version:d.version,path:d.path};
      const entry=source?{...r,source:pin}:{...r,file:pin};
      if(!resolveReceipt(entry,reports))continue;
      if(target.kind==='page'){
        if(!d.pageCount||!Number.isSafeInteger(target.page)||target.page<1||target.page>d.pageCount)continue;
        available.push({...entry,page:target.page});
      }else available.push(entry);
    }
  }
  if(available.length===1)return available[0];
  if(!available.length)return target.kind==='page'?'invalid':'missing';
  return 'ambiguous';
}
