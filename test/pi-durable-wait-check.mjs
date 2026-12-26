// Read-only oracle shared by desktop acquisition and offline rechecking. Never
// infer delivery from a toolCallId, a model response or a waiter's return alone.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const load=p=>JSON.parse(readFileSync(p,'utf8'));
const contents=m=>m.content[0].text;

function branch(folder,sid,session) {
  const names=readdirSync(folder).filter(f=>f.startsWith(sid+'-')&&f.endsWith('.jsonl'));
  assert.equal(names.length,1,'Unique transcript for '+sid);
  const [head,...entries]=readFileSync(join(folder,names[0]),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(head.type,'session');
  if(session) assert.equal(head.id,session);
  const byId=new Map(entries.map(e=>[e.id,e]));
  assert.equal(entries.length,byId.size);
  const path=[];
  let next=entries.at(-1);
  while(next) {
    path.push(next);
    assert.ok(path.length<=entries.length);
    if(next.parentId==null) break;
    next=byId.get(next.parentId);
    assert.ok(next,'Missing Pi ancestor');
  }
  return path.reverse();
}

export function checklist() {
  const checks=[], failed=[];
  const check=(id,fn)=>{
    try { fn(); checks.push(id); }
    catch(e) { failed.push({id,error:String(e.message??e).slice(0,460)}); }
  };
  return {check,result:()=>({checks,failed})};
}

export function checkDesktop(p,dir) {
  const {check,result}=checklist();
  const {scenario:key,parent,children,roleId:ids,grant,spawnCut,queued}=p;
  const at=tag=>p.stages.find(s=>s.tag===tag);
  const before=at('03-waiting'), cut=at('06-offline')??at('01-after-cut');
  const first=at('07-reopen-1'), last=at('07-reopen-2');
  const target=join(dir,last.tag);
  const db=load(join(target,'db.json')).tables;
  const reads=Object.fromEntries(last.states.filter(s=>last.transcripts[s.id]).map(s=>[s.id,branch(target,s.id,s.pi)]));
  const owner=reads[parent];
  const records=call=>owner.filter(e=>e.message?.role==='toolResult'&&e.message.toolCallId===call);
  const parsed=call=>{
    const found=records(call);
    assert.equal(found.length,1);
    assert.equal(found[0].message.isError,false);
    return JSON.parse(contents(found[0].message));
  };
  const requests=p.requests;
  const expectedChildren=Object.values(children).sort();
  const committed=(stage,policy)=>(stage.durable??[]).find(w=>w.policy===policy && w.turn===ids.main);
  const receipts=child=>last.receipts.filter(r=>r.child===child);
  const firstOnly=key==='C03-first-A'||key==='C03-first-B';
  const resume=grant && key!=='C03-incomplete';
  const policy=firstOnly?'any':key==='C03-incomplete'?'all':'single';
  const sid=key==='C03-first-B'?children.B:children.A;
  const marker=key==='C03-first-B'?'OBS_BIRCH_1973':'OBS_ALDER_0841';
  const expectedIds=[ids.first,ids.second];
  const reopens=[first,last];
  check('process.isolated',()=>{
    assert.equal(new Set(p.appRuns.map(a=>a.id)).size,3);
    assert.equal(new Set(p.appRuns.map(a=>a.data)).size,1);
    assert.ok(p.appRuns.every(a=>a.hidden && !!a.packaged===!!p.executableSha));
    assert.ok(!p.closeError&&!p.validationError);
    for(const list of [p.errors,p.unexpected,p.fixtureErrors,p.blocked]) assert.equal(list.length,0);
  });
  check('effects.none',()=>{
    assert.equal(db.external_calls.length,0);
    assert.equal(db.decisions.length,0);
    assert.equal(db.pi_personal_delivery_reports.length,0);
    for(const s of p.stages){
      assert.deepEqual(Object.keys(s.files),['006-sample.txt']);
      assert.equal(s.files['006-sample.txt'].sha,p.inputSha);
    }
    assert.equal(db.pi_tool_effects.length,key==='C03-mixed'?1:0);
    if(key==='C03-mixed'){
      const [effect]=db.pi_tool_effects;
      assert.equal(effect.state,'declined');
      assert.equal(effect.sid,children.P);
      assert.equal(effect.approval,null);
      assert.equal(effect.receipt,null);
      assert.equal(db.pi_tool_attempts.length,1);
      assert.equal(db.pi_tool_attempts[0].operation_id,effect.operation_id);
    }
  });
  check('handoff.exact',()=>{
    assert.equal(last.handoffs.length,last.commands.length);
    assert.equal(new Set(last.handoffs.map(h=>h.operation_id)).size,last.commands.length);
    for(const h of last.handoffs){
      const c=last.commands.find(c=>c.id===h.request_id&&c.sid===h.sid);
      assert.ok(c);
      if(h.phase!=='received'){
        assert.equal(c.state,'uncertain');
        assert.equal(h.entry_id,null);
        continue;
      }
      assert.equal(c.state,'consumed');
      const entry=reads[h.sid]?.find(r=>r.id===h.entry_id);
      assert.ok(entry);
      if(entry.customType==='forest_child_report'){
        assert.equal(entry.details,h.request_id);
        assert.equal(entry.display,false);
        continue;
      }
      const stamp=entry.message.forestInput;
      assert.equal(stamp.sid,h.sid);
      assert.equal(stamp.piSessionId,last.states.find(s=>s.id===h.sid).pi);
      assert.equal(stamp.operationId,h.operation_id);
      assert.equal(stamp.revision,h.revision);
      assert.equal(stamp.requestId,h.request_id);
      assert.equal(stamp.parentId,entry.parentId);
      assert.ok(!stamp.cancelled);
    }
  });
  check('spawn.only-original',()=>{
    for(const s of [cut,...reopens]){
      assert.deepEqual(s.delegations.map(d=>d.child).sort(),expectedChildren);
      assert.deepEqual(s.states.filter(c=>c.parent===parent).map(c=>c.id).sort(),expectedChildren);
      for(const child of expectedChildren){
        const original=cut.commands.filter(c=>c.sid===child);
        assert.equal(original.length,key==='C05-created'?0:1);
        assert.deepEqual(s.commands.filter(c=>c.sid===child).map(c=>c.id),original.map(c=>c.id));
      }
    }
    if(spawnCut){
      assert.ok(requests.every(r=>r.actor==='parent' && r.round===0));
      if(key==='C05-dispatch') assert.ok(requests.length===1 || (requests.length===2 && requests[1].receipt==='spawn_A'));
      else assert.equal(requests.length,1);
    }
    else for(const k of Object.keys(children)){
      const calls=requests.filter(r=>r.actor===k);
      assert.equal(calls.length,k==='P'?1:2);
      assert.ok(calls.every(r=>r.round===0));
      if(k!=='P') {
        for(const c of calls) assert.deepEqual(c.tools,['read']);
        const successful=reads[children[k]].filter(e=>e.message?.role==='toolResult'&&e.message.toolName==='read'&&!e.message.isError);
        assert.equal(successful.length,1);
        assert.equal(JSON.parse(contents(successful[0].message)).path,'006-sample.txt');
      }
    }
    assert.ok(requests.every(r=>r.actor==='parent'||Object.hasOwn(children,r.actor)));
  });
  check('spawn.durable-identity',()=>{
    assert.equal(cut.spawns?.length,expectedChildren.length);
    for(const [k,child] of Object.entries(children)){
      const row=cut.spawns.find(x=>x.child===child);
      assert.equal(row.owner,parent);
      assert.equal(row.turn,ids.main);
      assert.equal(row.call_id,digest('spawn_'+k));
      assert.ok(row.id && row.request);
      const op=cut.handoffs.find(h=>h.sid===child&&h.request_id===row.request)?.operation_id;
      if(key==='C05-created') assert.equal(row.operation,null);
      else assert.ok(op && row.operation===op);
      for(const s of reopens){
        const persisted=s.spawns.find(x=>x.id===row.id);
        assert.ok(persisted && persisted.child===row.child && persisted.request===row.request && persisted.operation===row.operation);
      }
    }
  });
  check('receipts.parent-branch',()=>{
    for(const r of last.receipts){
      assert.equal(r.owner,parent);
      assert.equal(r.turn,ids.main);
      assert.equal(r.request,last.commands.find(c=>c.sid===r.child)?.id);
      if(r.entry) assert.ok(reads[r.child].some(e=>e.id===r.entry&&e.message?.role==='assistant'&&e.message.stopReason==='stop'));
      if(r.phase!=='received') { assert.equal(r.parent_entry,null); continue; }
      assert.ok(r.delivery && r.parent_entry);
      const entry=owner.find(e=>e.id===r.parent_entry);
      assert.ok(entry);
      assert.equal(r.parent_pi,last.states.find(s=>s.id===parent).pi);
      if(r.channel==='report'){
        assert.equal(entry.customType,'forest_child_report');
        assert.equal(entry.details,r.delivery);
        assert.equal(entry.display,false);
        assert.ok(db.assistant_events.some(e=>e.request_id===r.delivery&&e.sid===parent&&e.entry_id===entry.id));
      } else {
        const m=entry.message;
        assert.equal(m.role,'toolResult');
        assert.equal(m.isError,false);
        assert.equal(m.toolCallId,r.call_id);
        assert.equal(m.toolName,r.channel);
        const value=JSON.parse(contents(m));
        const same=(value.receipts??[value]).filter(x=>x.id===r.child && x.requestId===r.request && x.deliveryId===r.delivery &&
          (x.entryId??null)===r.entry && !x.readOnly);
        assert.equal(same.length,1);
      }
    }
  });
  check('restart.no-poll-or-replay',()=>{
    if(p.waitObservation) assert.deepEqual(p.waitObservation.after,p.waitObservation.before);
    const extra=requests.filter(r=>r.round>0);
    assert.equal(extra.length,resume?1:0);
    assert.equal(last.internal,resume?1:0);
    assert.equal(last.counts.requests,cut.counts.requests+(resume?1:0));
    assert.deepEqual(first.counts,last.counts);
    for(const kind of ['titles','reviews','visualReviews','suggestions'])assert.equal(last.counts[kind],cut.counts[kind]);
    assert.deepEqual(first.commands,last.commands);
    assert.deepEqual(first.receipts,last.receipts);
    assert.deepEqual(first.handoffs,last.handoffs);
    assert.deepEqual(first.durable,last.durable);
    assert.deepEqual(first.targets,last.targets);
    assert.deepEqual(first.spawns,last.spawns);
  });
  check('readback.side-effect-free',()=>{
    assert.equal(p.inspections.length,2);
    for(const i of p.inspections){
      assert.ok(i.supported);
      assert.equal(i.before,i.after);
      assert.deepEqual(i.counts,i.countsAfter);
      for(const read of i.reads){
        assert.ok(read.ok && read.stable && read.staleDenied);
        assert.equal(read.id,parent);
      }
    }
  });
  if(!spawnCut)check('provider.request-count',()=>{
    const base={
      'C01-single':4,'C01-group':6,'C01-live':9,'C01-authorized':5,'C01-authorized-queue':5,'C01-ungranted':4,
      'C02-early':5,'C03-any':8,'C03-mixed':9,'C04-stop':4,'C04-steer':5,'C04-timeout':5,'C04-expiry':4,
      'C05-repeat':6,'C05-conflict':6,'C03-first-A':7,'C03-first-B':7,'C03-incomplete':6,
    };
    assert.equal(requests.length,base[key]);
    assert.equal(p.http.filter(row=>row.kind==='requests').length,requests.length);
    assert.ok(requests.every(r=>r.model==='friend-pi-desktop-fixture' && r.stream && !r.hasInputStamp));
  });
  if(queued)check('queue.order-and-revisions',()=>{
    assert.deepEqual(before.views[parent].queue.map(x=>x.id),expectedIds);
    const binding=s=>s.handoffs.filter(h=>expectedIds.includes(h.request_id)).map(h=>[h.request_id,h.revision,h.operation_id]);
    assert.equal(binding(before).length,2);
    for(const s of reopens){
      assert.deepEqual(binding(s),binding(before));
      if(key==='C01-live') {
        assert.equal(s.views[parent].queue.length,0);
        assert.deepEqual(requests.slice(-2).map(x=>x.users.at(-1)),p.input.later);
      } else {
        assert.deepEqual(s.views[parent].queue.map(q=>[q.id,q.status]),expectedIds.map(id=>[id,'uncertain']));
        assert.ok(!requests.some(r=>r.followUpLeak));
        assert.ok(!owner.some(r=>expectedIds.includes(r.message?.forestInput?.requestId)));
      }
    }
  });
  if(spawnCut){
    check('cut.no-fabricated-delivery',()=>{
      assert.equal(p.cut.phase,key);
      assert.equal(p.cut.pid,p.appRuns[0].id);
      const spawn=records('spawn_A');
      assert.ok(spawn.length<=1);
      if(key==='C05-dispatch' && spawn[0] && !spawn[0].message.isError)
        assert.equal(JSON.parse(contents(spawn[0].message)).id,sid);
      else assert.ok(spawn.every(r=>r.message.isError===true));
      const expected=key==='C05-created'?null:key==='C05-dispatch'?'dispatching':'admitted';
      assert.equal(cut.handoffs.find(h=>h.sid===sid)?.phase??null,expected);
      assert.ok(!reads[sid]?.some(r=>r.message?.role==='user'));
    });
    if(!records('spawn_A').some(e=>!e.message.isError))check('cut.visible-to-owner',()=>{
      for(const s of reopens)assert.ok(s.views[parent].waitStatus.some(v=>v.policy==='spawn' &&
        v.targets.some(t=>t.child===sid && t.request===s.spawns[0]?.request)));
    });
  } else {
    check('wait.registered-with-exact-targets',()=>{
      const policies=firstOnly?['any']:['C03-mixed','C03-any'].includes(key)?['any','all']:expectedChildren.length>1?['all']:['single'];
      for(const policy of policies){
        const w=committed(last,policy);
        assert.ok(w,'Missing policy '+policy);
        assert.equal(w.owner,parent);
        assert.equal(w.turn,ids.main);
        assert.equal(w.call_id,'wait_'+policy);
        assert.equal(last.durable.filter(x=>x.turn===ids.main&&x.call_id===w.call_id).length,1);
        assert.ok(w.id && w.epoch && w.scope);
        assert.equal(!!w.authorized,!!grant);
        assert.ok(Number.isFinite(w.created)&&Number.isFinite(w.deadline)&&w.deadline>=w.created);
        const targets=last.targets.filter(t=>t.wait_id===w.id);
        assert.deepEqual(targets.map(t=>t.child).sort(),expectedChildren);
        for(const t of targets) assert.equal(t.request,last.commands.find(c=>c.sid===t.child)?.id);
        const original=committed(before??cut,policy)??committed(cut,policy);
        assert.equal(original?.id,w.id);
        assert.equal(original?.deadline,w.deadline);
        assert.equal(original?.epoch,w.epoch);
        if(before && !(policy==='all' && key==='C03-any'))
          assert.equal(committed(before,policy)?.state,'waiting');
      }
    });
    check('wait.terminal',()=>{
      const terminal=last.durable.filter(r=>r.turn===ids.main);
      assert.ok(terminal.length);
      assert.ok(!terminal.some(w=>w.state==='waiting'||['offered','claimed','sent'].includes(w.admission)));
      if(!grant) assert.ok(terminal.every(w=>!w.authorized && !w.delivery));
      if(key==='C04-timeout'||key==='C04-expiry') assert.equal(committed(last,'single').state,'timeout');
      if(key==='C04-stop')assert.equal(committed(last,'single').state,'cancelled');
      if(key==='C04-steer') assert.ok(['invalid','cancelled'].includes(committed(last,'single').state));
      if(key==='C03-mixed') assert.equal(committed(last,'all').state,'pending');
    });
  }
  if(key==='C05-repeat'||key==='C05-conflict')check('spawn.same-call-retry',()=>{
    const replies=records('spawn_A');
    assert.equal(replies.length,2);
    assert.equal(JSON.parse(contents(replies[0].message)).id,sid);
    if(key==='C05-repeat') {
      assert.equal(replies[1].message.isError,false);
      assert.equal(JSON.parse(contents(replies[1].message)).id,sid);
    } else assert.equal(replies[1].message.isError,true);
  });
  if(key==='C01-group'||key==='C01-ungranted'||key==='C04-timeout')check('readback.unconsumed-result',()=>{
    for(const i of p.inspections) assert.ok(i.reads.some(r=>r.child===sid&&r.markers.includes('A')&&r.staleDenied));
    assert.ok(receipts(sid).some(r=>r.phase==='pending' && !r.parent_entry));
  });
  if(key==='C04-timeout')check('timeout.no-late-wake',()=>{
    const expired=at('04-expired'),late=at('05-late');
    assert.deepEqual(expired.counts,late.counts);
    assert.equal(expired.internal,0);
    assert.equal(late.internal,0);
    assert.ok(late.delegations[0].entry);
    assert.equal(committed(expired,'single').state,'timeout');
    assert.equal(committed(late,'single').state,'timeout');
  });
  if(key==='C04-expiry')check('timeout.deadline-preserved',()=>{
    const w=committed(before,'single');
    assert.ok(before.at<w.deadline && first.at>w.deadline);
    assert.equal(w.deadline,committed(last,'single').deadline);
  });
  if(key==='C04-stop'||key==='C04-steer')check('cancel.no-stale-request',()=>{
    assert.equal(last.counts.requests,before.counts.requests+(key==='C04-steer'?1:0));
    assert.equal(last.internal,0);
    if(key==='C04-steer') {
      assert.ok(last.delegations[0].entry);
      assert.equal(requests.at(-1).users.at(-1),p.input.steer);
      assert.equal(requests.at(-1).returnedMarkers.length,0);
    }
  });
  if(key==='C01-live'||key==='C03-any'||key==='C03-mixed'||key==='C02-early'||key==='C05-repeat'||key==='C05-conflict'){
    check('native.exactly-once',()=>{
      for(const [k,id] of Object.entries(children)){
        const r=receipts(id);
        assert.equal(r.length,1);
        if(k==='P') { assert.ok(!r[0].parent_entry); continue; }
        assert.equal(r[0].phase,'received');
        assert.ok(r[0].channel==='wait_agent'||r[0].channel==='list_agents');
        const reports=owner.filter(e=>e.message?.role==='toolResult' && !e.message.isError &&
          ['wait_agent','list_agents'].includes(e.message.toolName)).flatMap(e=>{
            const v=JSON.parse(contents(e.message));
            return v.receipts??[v];
          }).filter(v=>!v.readOnly && v.deliveryId===r[0].delivery && v.requestId===r[0].request);
        assert.equal(reports.length,1);
      }
      if(key==='C01-live')assert.deepEqual(parsed('wait_all').receipts.map(r=>r.id).sort(),expectedChildren);
      if(key==='C02-early')assert.equal(parsed('wait_single').entryId,at('02-preexisting').delegations[0].entry);
      if(key==='C03-any') {
        assert.deepEqual(parsed('wait_any').receipts.map(r=>r.id),[sid]);
        assert.deepEqual(parsed('wait_all').receipts.map(r=>r.id),[children.B]);
        assert.equal(at('03-any-ready').delegations.find(d=>d.child===children.B).status,null);
      }
      if(key==='C03-mixed'){
        const v=parsed('wait_all'),long=parsed('wait_long');
        assert.deepEqual(v.needsInputIds,[children.P]);
        assert.deepEqual(v.fetchIds,[children.B]);
        assert.ok(long.truncated && long.summary.length===12000 && last.views[children.B].longTail);
      }
    });
  }
  if(p.freezeCut)check('cut.frozen-before-parent',()=>{
    const original=cut.receipts.find(r=>r.child===sid);
    assert.equal(original.phase,'pending');
    assert.ok(original.entry && !original.parent_entry);
    assert.equal(original.entry,receipts(sid)[0].entry);
    assert.equal(original.request,receipts(sid)[0].request);
    assert.ok(!records('wait_'+policy).some(e=>!e.message.isError));
    assert.ok(cut.transcripts[parent].rows.some(r=>r.calls?.includes('wait_'+policy)));
    if(policy!=='single') {
      const other=expectedChildren.find(child=>child!==sid);
      assert.equal(receipts(other)[0].phase,'running');
      assert.equal(receipts(other)[0].parent_entry,null);
      const w=committed(last,policy);
      assert.deepEqual(db.pi_wait_signals.filter(r=>r.wait_id===w.id).map(r=>r.child),[sid]);
      if(!resume){
        assert.equal(w.state,'interrupted');
        assert.equal(w.admission,'none');
        assert.equal(receipts(sid)[0].phase,'pending');
      }
    }
  });
  if(resume)check('grant.one-tool-free-summary',()=>{
    const w=committed(last,policy);
    assert.equal(w?.admission,'received');
    assert.ok(w.delivery);
    assert.equal(w.delivery,receipts(sid)[0].delivery);
    assert.equal(receipts(sid)[0].phase,'received');
    assert.equal(receipts(sid)[0].channel,'report');
    assert.equal(w.state,'ready');
    const resumed=requests.filter(r=>r.round!==0);
    assert.equal(resumed.length,1);
    const r=resumed[0];
    assert.equal(r.round,1);
    assert.ok(r.actor==='parent' && !r.tools.length && !r.toolCalls.length && !r.roles.includes('tool'));
    assert.equal(r.originalCount,1);
    assert.equal(r.replayedTool,false);
    assert.equal(r.hasInputStamp,false);
    assert.deepEqual(r.returnedMarkers,[marker]);
    assert.ok(!r.partialLeak && !r.followUpLeak);
    assert.equal(ownersReports(owner).length,1);
    assert.equal(ownersReports(owner)[0].details,w.delivery);
    assert.equal(owner.filter(e=>e.message?.role==='assistant'&&e.message.stopReason==='stop'&&
      JSON.stringify(e.message.content).includes(marker)).length,1);
    assert.ok(!p.recoveryError);
  });
  return result();
}

function ownersReports(entries) {
  return entries.filter(e=>e.type==='custom_message'&&e.customType==='forest_child_report');
}
