import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import type { PiHost } from './host';
import { projectCertificate } from './project-target';
import { workVoiceKind, workVoiceSession } from './work-voice-policy';
import type { WorkBinding, WorkReceipt } from './work-voice-service';

/** The renderer never supplies authority, tool options, receipt text, or a
 * directory to open. Bind its selection to the live host session instead. */
export function workVoiceBinding(host:PiHost, id:string, workspace:string):WorkBinding|undefined {
  const s=host.catalog.sessions.get(id);
  if(!s || !workVoiceSession(s) || s.workspace!==workspace || host.stopping(id) ||
     host.extension.isDelegatedChild?.(s) || host.extension.managed?.(s))return;
  const directory=projectCertificate(s.workspace);
  if(!directory)return;
  try { accessSync(s.workspace,constants.R_OK|constants.W_OK|constants.X_OK); }catch{return}
  let transcript:string|undefined;
  if(s.file){
    try {
      const original=lstatSync(s.file,{bigint:true});
      if(!original.isFile()||realpathSync.native(s.file)!==s.file)return;
      transcript=JSON.stringify([s.piSessionId,s.file,String(original.dev),String(original.ino),String(original.birthtimeNs)]);
    } catch {return}
  }
  const busy=['starting','running','waiting'].includes(s.status);
  const run=busy ? host.currentRequestId(id) ?? host.catalog.queue(id)[0]?.id : undefined;
  if(busy && !run)return;
  return {identity:JSON.stringify([s.id,s.created,directory,s.effectEpoch,s.permission,
      s.model,s.profileId,s.agentMode,s.workMode??'normal',s.disabledTools]),busy,run,transcript};
}

/** Receipt state is derived from the original persisted command. A reply
 * belongs only to the matching consumed entry before any later user message.
 * A queue item disappearing is never evidence that an instruction was used. */
export function readWorkVoiceReceipt(host:PiHost,sessionId:string,requestId:string):WorkReceipt {
  if(!workVoiceKind(requestId))return {status:'unknown'};
  const rows=host.catalog.db.prepare(`SELECT c.state,h.phase,h.entry_id FROM commands c
    LEFT JOIN pi_input_handoffs h ON c.id=h.request_id AND c.sid=h.sid
    WHERE c.sid=? AND c.id=? LIMIT 2`).all(sessionId,requestId);
  if(rows.length!==1)return {status:'unknown'};
  const [record]=rows;
  if(record.state==='queued')return {status:'queued'};
  if(record.state!=='consumed'||record.phase!=='received'||typeof record.entry_id!=='string')return {status:'unknown'};
  const session=host.catalog.sessions.get(sessionId);
  if(!session||!host.catalog.inputs.branchMatches(session,requestId))return {status:'unknown'};
  const messages=host.view(sessionId).messages;
  const pos=messages.findIndex(m=>m.role==='user' && !m.priorWorkspace && (m.entryId??m.id)===record.entry_id);
  if(pos>=0)for(let i=pos+1;i<messages.length;i++){
    const m=messages[i];
    if(m.role==='user'||m.priorWorkspace)break;
    if(m.role==='assistant'&&m.finalAnswer&&!m.running&&!m.error&&m.text.trim()&&!m.personalDelivery)
      return {status:'received',reply:m.text};
  }
  return {status:'received'};
}
