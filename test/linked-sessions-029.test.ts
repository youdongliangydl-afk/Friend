import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AssistantWorkAccess, type AssistantWorkCommand } from '../src/pi/assistant-work-access';
import { publicSession } from '../src/pi/catalog';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import { linkedInquiry, linkedOutgoingAnchors } from '../src/pi/linked-session';
import { LocalReviewStore } from '../src/pi/local-review-store';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { Message, Pending, Task } from '../src/pi/shared';

// Real catalog, ownership, board links, decision service and manager. Only
// worker transport is simulated. The test model cannot contact a provider.
function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(),'friend-linked-029-')));
  const folder = join(base, 'records');
  mkdirSync(folder);
  const host = new PiHost(join(base,'profile'),'',{
    get: () => ({ profiles: [{id:'stub',model:'stub',baseUrl:'',active:true,locked:false}],
      permission:'ask',defaultMode:'steer',webProvider:'duckduckgo',webConfigured:false }),
    model: () => { throw Error('No external model'); }, web: () => ({provider:'duckduckgo'}),
  }, () => {});
  const coordinator = new Coordinator(host, {tools: () => []} as unknown as DesktopActions);
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  const decisions = new PersonalDecisionService(id => id === owner.id);
  const excluded = new Set<string>();
  manager.setDecisionService(decisions, (_,sid) => excluded.has(sid));
  manager.setProjectAccess({candidates: () => [], permitted: (id,path) => id === owner.id && path === folder});
  manager.setProjectDecisionService(decisions);
  const messages = new Map<string, Message[]>();
  const pending = new Map<string, Pending[]>();
  const sends: {id:string; request:string; mode?:string}[] = [];
  const stops: string[] = [];
  const replies: string[] = [];
  const invalidated: string[] = [];
  manager.setWorkDraftInvalidator((_,anchors) => { invalidated.push(...anchors); });
  let request: string | undefined;
  let input: string | undefined;
  host.currentRequestId = id => id === owner.id ? request : sends.findLast(s => s.id === id)?.request;
  host.currentInput = id => id === owner.id ? input : undefined;
  host.currentUserEntryId = id => id === owner.id && request ? 'entry-' + request : undefined;
  host.waitWorker = () => 101;
  host.pending = sid => pending.get(sid) ?? [];
  host.view = id => ({session:publicSession(host.catalog.get(id)), messages:messages.get(id) ?? [],
    pending:host.pending(id), delta:'', queue:host.catalog.queue(id), tools:[]});
  host.send = (a, _context, internal) => {
    const id = a.requestId ?? randomUUID();
    const session = host.catalog.get(a.id);
    host.catalog.admit(session,{id,text:a.text,attachments:[],mode:a.mode ?? 'steer',status:'queued'},internal);
    sends.push({id:a.id,request:id,mode:a.mode});
    return id;
  };
  host.stop = id => { stops.push(id); host.extension.stopReview?.(id); };
  host.answer = (id, rid, value, actor = 'user') => {
    const s = host.catalog.get(id);
    const req = pending.get(id)?.find(q => q.id === rid);
    if (!req) throw Error('Unknown question');
    assert.equal(req.kind,'question');
    assert.equal(typeof value,'string');
    host.catalog.record(id,req,actor,value);
    pending.delete(id);
    replies.push(String(value));
    s.status = 'running';
    host.extension.event?.(s,'answer',req);
  };
  host.answerQuestionFromPanel = async (id,rid,value) => { host.answer(id,rid,value); return 'resolved'; };
  const reports: PersonalDeliveryReport[] = [];
  const board = new PersonalBoardService(new LocalReviewStore(host.root), {
    enabled: () => true, snapshot: () => coordinator.snapshot(), messages: id => host.view(id).messages,
    canReadAssignment: (id,sid) => manager.desktopAssignmentReadable(id,sid),
    checkWorkProject: task => manager.workProjectReadable(task.id),
  });
  const access = new AssistantWorkAccess({
    catalogScope:'test', snapshot: () => {
      const source = coordinator.snapshot();
      return {...source,workExecutions:board.workExecutions(source)};
    },
    readable: id => manager.workProjectReadable(id),
    handoffReadable: (id,sid) => manager.desktopAssignmentReadable(id,sid),
    reports: () => reports, messages: id => host.view(id).messages, temporaryMatters: () => new Set(),
    deliveryView: async () => assert.fail(), archiveText: () => assert.fail(),
    participation: link => manager.workParticipation(link),
    participate: (link,version,command) => {
      const check = () => {
        board.assertWorkExecution(link.sessionId,link);
        manager.assertWorkParticipation(link,version,command);
      };
      check();
      if (command.action === 'takeover') return coordinator.control({
        type:'task', op:'takeover', taskId:link.taskId, workExecution: link,
      },check);
      return manager.participateInWork(link,version,command);
    },
    controlHandoff: command => {
      if (command.op === 'stopHandoff') return manager.stopHandoff(command);
      return coordinator.control({ type:'task', op:'takeover', taskId:command.taskId },
        () => manager.assertHandoffControl(command,true));
    },
  });
  const matter = manager.createMatter({type:'createMatter',id:owner.id,requestId:randomUUID(),title:'活动安排',
    goal:'核对记录',projects:[folder],files:[],dispatch:false});
  const live = (id:string) => manager.list().find(row => row.id === id)!;
  const signal = new AbortController().signal;
  const call = (name:string,args:Record<string, unknown>) => manager.call(owner,name,args,signal);
  function personal(text:string) {
    input = text;
    request = randomUUID();
    manager.input({type:'send',id:owner.id,requestId:request,text:input,matterId:matter,personalChat:true});
    host.catalog.mark(request,owner.id,'consumed');
  }
  async function create(goal='核对活动记录') {
    personal('请按原计划' + goal + '。');
    await call('task_create',{title:goal,goal,matterId:matter,projectIndex:1});
    const task = manager.list().find(row => row.delegationId === request);
    assert.ok(task);
    const s = host.catalog.get(task.sessionId);
    const [first] = host.catalog.queue(s.id);
    host.catalog.mark(first.id,s.id,'consumed',randomUUID());
    s.status = 'running';
    return task;
  }
  const location = (task:Task) => ({ ownerId:owner.id, itemId:task.matterId, sessionId:task.sessionId });
  const thread = (task:Task) => access.handle({op:'thread', ...location(task)});
  const view = async (task:Task) => {
    const live = (await thread(task)).participation;
    assert.ok(live);
    return live;
  };
  const act = (task:Task,version:string,command:AssistantWorkCommand) =>
    access.handle({op:'participate', ...location(task),taskId:task.id,version,...command});
  function ask(task:Task, kind:Pending['kind']='question') {
    const s = host.catalog.get(task.sessionId);
    const req:Pending = {id:randomUUID(), kind, tool:kind === 'question' ? 'ask_user':'write',
      title:'场地', detail:'时间？', callId:randomUUID(), options:['周六','周日']};
    pending.set(s.id,[req]);
    s.status = 'waiting';
    host.extension.event?.(s,'request',req);
    return req;
  }
  t.after(async () => {coordinator.close(); await host.close(); rmSync(base,{recursive:true,force:true});});
  return { manager,host,owner,access,thread,view,act,ask,create,live,call,decisions,excluded,invalidated,
    messages,stops,sends,replies,folder,reports,personal };
}

test('B01 / B02 direct questions retain authority and pending approvals, edits invalidate only matching drafts', async t => {
  const x = fixture(t);
  const task = await x.create();
  const s = x.host.catalog.get(task.sessionId);
  const grant = x.manager.toolAuthority(s);
  const count = x.sends.length;
  const first = await x.view(task);
  assert.equal(x.sends.length,count);
  assert.ok(first.send);
  const id = randomUUID();
  await x.act(task,first.version,{action:'send', requestId:id, text:'周日有空吗？'});
  assert.deepEqual(x.manager.toolAuthority(s),grant);
  assert.equal(x.sends.at(-1)?.mode, 'followUp');
  assert.equal(x.live(task.id).currentRunId,task.currentRunId);
  assert.equal(x.live(task.id).takeover,false);
  assert.deepEqual(x.invalidated,[]);
  x.host.catalog.mark(id,s.id,'consumed','question');
  x.manager.inputConsumed(s,id,'question','周日有空吗？','followUp');
  assert.equal(x.manager.toolAuthority(s),false);
  assert.equal(x.manager.canPublishProject(s,true,['new.csv']),false);
  assert.equal(x.manager.authorize(s,{id:'x',kind:'approval',tool:'write',title:'',detail:'',risk:'write'}),false);
  await assert.rejects(x.act(task,first.version,{action:'send',requestId:id,text:'改到周日'}));
  assert.equal(x.sends.length,count+1);
});

test('B02 edits supersede approvals and reject concurrent edits, answer cannot approve a tool', async t => {
  const x = fixture(t);
  const task = await x.create();
  const s = x.host.catalog.get(task.sessionId);
  const current = x.manager.toolAuthority(s);
  const req = x.ask(task,'approval');
  x.messages.set(x.owner.id,[
    {id:'user',role:'user',text:'拟邮件',at:1,taskReference:{kind:'matter',id:task.matterId,title:'',count:1}},
    {id:'draft',role:'assistant',text:'旧稿',at:2,finalAnswer:true},
    {id:'another',role:'user',text:'拟邮件',at:3,taskReference:{kind:'task',id:'other',title:''}},
    {id:'unrelated',role:'assistant',text:'另一项',at:4,finalAnswer:true},
  ]);
  const before = await x.view(task);
  assert.ok(before.waitingApproval);
  const list = await x.access.handle({op:'list',ownerId:x.owner.id});
  assert.equal(list.items[0].executions[0].awaitingReply, undefined, 'the user cannot approve this managed action in Work');
  assert.equal(before.question,undefined);
  await assert.rejects(x.act(task,before.version,{action:'answer',requestId:req.id,text:'同意'}));
  await x.act(task,before.version,{action:'send',requestId:randomUUID(),text:'活动改到周日，先别发。'});
  assert.equal(x.sends.at(-1)?.mode,'steer');
  assert.notDeepEqual(x.manager.toolAuthority(s),current);
  assert.deepEqual(x.invalidated,['draft']);
  await assert.rejects(x.act(task,before.version,{action:'send',requestId:randomUUID(),text:'活动改到周一'}));
  assert.deepEqual(x.invalidated,['draft']);
});

test('B03 / B04 hold one task until worker settles, continue once, recheck authority before takeover', async t => {
  const x = fixture(t);
  const a = await x.create();
  const b = await x.create('整理报名名单');
  const s = x.host.catalog.get(a.sessionId);
  const origin = await x.view(a);
  assert.ok(origin.pause);
  assert.equal(origin.takeover,false);
  await x.act(a,origin.version,{action:'pause'});
  assert.deepEqual(x.stops,[a.sessionId]);
  assert.equal(x.live(a.id).takeover,false);
  assert.equal(x.live(b.id).status,'running');
  assert.equal(x.manager.matterExecutionAllowed(s),false);
  const waiting = await x.view(a);
  assert.equal(waiting.state,'pausing');
  await assert.rejects(x.act(a,waiting.version,{action:'continue'}));
  s.status = 'interrupted';
  x.host.extension.event?.(s,'settled');
  const paused = await x.view(a);
  assert.equal(paused.state,'paused');
  assert.ok(paused.continue);
  x.excluded.add(s.id);
  await assert.rejects(x.act(a,paused.version,{action:'takeover'}));
  x.excluded.clear();
  const count = x.sends.length;
  await x.act(a,paused.version,{action:'continue'});
  assert.equal(x.sends.length,count+1);
  assert.equal(x.sends.at(-1)?.id,s.id);
  await assert.rejects(x.act(a,paused.version,{action:'continue'}));
  assert.equal(x.live(a.id).takeover,false);
  assert.equal(x.live(b.id).takeover,false);
});

test('B03 ending keeps the session and disallows auto-retry, B04 takeover remains an explicit separate act', async t => {
  const x = fixture(t);
  const a = await x.create();
  const s = x.host.catalog.get(a.sessionId);
  await x.act(a,(await x.view(a)).version,{action:'pause'});
  s.status = 'interrupted';
  x.host.extension.event?.(s,'settled');
  const paused = await x.view(a);
  await x.act(a,paused.version,{action:'end'});
  assert.equal(s.kind,'task');
  assert.equal(s.takeover,false);
  assert.equal(x.live(a.id).status,'stopped');
  assert.throws(() => x.manager.control({type:'task',op:'retry',taskId:a.id}));
  const ended = await x.view(a);
  assert.equal(ended.state,'ended');
  assert.equal(ended.continue,false);
  await assert.rejects(x.act(a,paused.version,{action:'takeover'}));
  await x.act(a,ended.version,{action:'takeover'});
  assert.equal(x.live(a.id).takeover,true);
  assert.equal(s.takeover,true);
  await assert.rejects(x.thread(a));
});

test('D03 stopping a handoff is independent of takeover, preserves chat and revokes delegated operations', async t => {
  const x = fixture(t);
  const s = x.host.create({workspace:x.folder,title:'原对话'});
  const taskId = x.manager.adopt(s.id,'跟进原要求',['write']);
  const task = x.live(taskId);
  const [first] = x.host.catalog.queue(s.id);
  x.host.catalog.mark(first.id,s.id,'consumed','first');
  s.status = 'running';
  const command = {op:'stopHandoff' as const, ownerId:x.owner.id, itemId:task.matterId, taskId,
    sessionId:s.id, version:x.live(taskId).handoff!.controlVersion!};
  await assert.rejects(x.access.handle({...command,version:'stale'}));
  await x.access.handle(command);
  assert.equal(s.takeover,false);
  assert.equal(x.live(taskId).takeover,false);
  assert.equal(x.live(taskId).handoff?.stopped,true);
  assert.ok(x.manager.managed(s));
  assert.deepEqual(x.manager.handoffPermissions(s),[]);
  assert.deepEqual(x.stops,[s.id]);
  assert.equal(x.manager.toolAuthority(s),false);
  await assert.rejects(x.access.handle(command));
  s.status='interrupted';
  const scope = await x.view(task);
  assert.equal(scope.send,false);
  assert.equal(scope.takeover,true);
  await x.act(task,scope.version,{action:'takeover'});
  assert.equal(s.takeover,true);
});

for (const panel of [false,true]) test('D10 answer the exact question once, preserve sibling and prevent races, panel='+panel,async t=>{
  const x = fixture(t);
  const a = await x.create();
  const b = await x.create('整理名单');
  const qa = x.ask(a);
  const qb = x.ask(b);
  if (panel) await x.call('task_request',{taskId:a.id,requestId:qa.id,reason:'missingUserFact',detail:'需要日期。'});
  const personal = x.decisions.pending(x.owner.id)[0];
  if (panel) assert.ok(personal);
  const current = await x.view(a);
  assert.equal(current.question?.id,qa.id);
  const rows = async () => {
    const list = await x.access.handle({op:'list', ownerId:x.owner.id});
    assert.doesNotMatch(JSON.stringify(list), /时间？|周六|周日|questionId|controlVersion/);
    return list.items.flatMap(item => item.executions.filter(e => e.awaitingReply).map(e => e.sessionId)).sort();
  };
  assert.deepEqual(await rows(), [a.sessionId,b.sessionId].sort());
  const detail = await x.access.handle({op:'detail',ownerId:x.owner.id,itemId:a.matterId});
  assert.ok(detail.executions.every(e=>e.access==='answer'));
  assert.doesNotMatch(JSON.stringify(detail), /时间？|周六|周日/);
  await assert.rejects(x.act(b,current.version,{action:'answer',requestId:qa.id,text:'周日'}));
  await assert.rejects(x.act(a,current.version,{action:'answer',requestId:qb.id,text:'周日'}));
  const attempt = () => x.act(a,current.version,{action:'answer',requestId:qa.id,text:'周日'});
  const submissions = await Promise.allSettled([attempt(),attempt()]);
  assert.deepEqual(submissions.map(s=>s.status).sort(),['fulfilled','rejected']);
  assert.deepEqual(x.replies,['周日']);
  assert.deepEqual(await rows(), [b.sessionId]);
  assert.equal((await x.view(b)).question?.id,qb.id);
  if (personal) await assert.rejects(x.decisions.resolve(x.owner.id,personal.id,personal.token,
    {kind:'supplement',text:'周六'}));
  x.excluded.add(b.sessionId);
  assert.deepEqual(await rows(), [], 'revoking access removes the remaining linked reply');
});

test('B01 read-only views and narrowed authority never allow dispatch by old version or payload substitution',async t=>{
  const x = fixture(t);
  const a = await x.create();
  const current = await x.view(a);
  const command = {op:'participate', action:'send', ownerId:x.owner.id, itemId:a.matterId, taskId:a.id,
    sessionId:a.sessionId, version:current.version, requestId:randomUUID(), text:'补充说明'};
  const n=x.sends.length;
  for (const patch of [{action:'return'},{taskId:'other'},{ownerId:'other'},{text:' '},{text:'x'.repeat(16001)},
    {version:'wrong'},{override:true},{workExecution:{token:'bad'}},{action:'pause'}]) {
    await assert.rejects(x.access.handle({...command,...patch}));
  }
  x.excluded.add(a.sessionId);
  await assert.rejects(x.access.handle(command));
  assert.equal(x.sends.length,n);
});

test('B02 questions and quotations do not supersede drafts, unrelated turns cannot associate by title',()=>{
  for (const q of ['周日有空吗','名单按什么顺序排的？','如果改到周日呢','“改成周二”只是示例','为什么没收到','改到周二？我只是问问','名单按什么顺序排的']) assert.ok(linkedInquiry(q),q);
  for (const q of ['活动改到周日，先别发。','先别发！','改成周二。还有问题吗？','活动改到周日。还有问题吗？']) assert.equal(linkedInquiry(q),false,q);
  assert.deepEqual(linkedOutgoingAnchors([
    {id:'1',at:1,role:'user',text:'同名事项',taskReference:{kind:'matter',id:'other',title:'同名事项',count:1}},
    {id:'2',at:2,role:'assistant',text:'准备发送',finalAnswer:true},
  ],{id:'t',matterId:'m'},true),[]);
});

test('B03 process loss is not an acknowledgement and cannot immediately retry or transfer',async t=>{
  const x = fixture(t);
  const task = await x.create();
  const s = x.host.catalog.get(task.sessionId);
  await x.act(task,(await x.view(task)).version,{action:'pause'});
  s.status = 'interrupted';
  x.host.waitWorker = () => undefined;
  x.host.extension.event?.(s,'settled');
  const uncertain = await x.view(task);
  assert.equal(uncertain.state,'verify');
  assert.equal(x.live(task.id).status,'stopped');
  assert.equal(uncertain.continue,false);
  assert.equal(uncertain.takeover,false);
  await assert.rejects(x.act(task,uncertain.version,{action:'continue'}));
});

function historical(x: ReturnType<typeof fixture>, task: Task) {
  const s = x.host.catalog.get(task.sessionId);
  s.status = 'idle';
  x.messages.set(task.sessionId,[{id:'history',at:Date.now(),role:'assistant',text:'已保留上一版名单。'}]);
  x.host.extension.event?.(s,'settled');
  // The archived report fixture carries no new permissions.
  const current = Reflect.get(x.manager, 'records').get(task.id);
  current.status = current.runs[0].status = 'done';
  const runId = task.currentRunId!;
  x.reports.push({
    id:randomUUID(), delegationId:task.delegationId, at:Date.now(),
    verification:{state:'verified', conclusion:'保留新名单', basis:[], limitations:[], repairTaskIds:[], fingerprint:'synthetic',
      evidence:[{kind:'input',taskId:task.id,runId,label:'旧名单',version:'1',disposition:'superseded'}]},
    items:[{sessionId:task.sessionId,taskId:task.id,matterId:task.matterId,runId,
      title:task.title,summary:'历史版本',files:[],readSources:[]}],
  });
}

test('D10 a verified older version loses write actions even if the project itself remains authorized',async t=>{
  const x=fixture(t);
  const task=await x.create();
  const original=await x.view(task);
  historical(x,task);
  assert.equal((await x.thread(task)).participation,undefined);
  await assert.rejects(x.act(task,original.version,{action:'send',requestId:randomUUID(),text:'更改历史版本'}));
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('029 linked React interactions against the same scoped access and catalog', async t => {
  const {build} = await import('esbuild');
  const {chromium} = await import('playwright-core');
  const x = fixture(t);
  const task = await x.create('确认活动场地');
  const history = await x.create('报名名单 · 第一版');
  historical(x,history);
  const s = x.host.catalog.get(task.sessionId);
  x.messages.set(s.id,[{id:'first',role:'assistant',at:Date.now(),text:'场地询问草稿已保留，尚未发送。'}]);
  x.ask(task);
  const adopted = x.host.create({workspace:x.folder,title:'报名页调整'});
  const adoption = x.manager.adopt(adopted.id,'核对手机上的报名按钮位置，等你确认再发布。',['write']);
  for (const cmd of x.host.catalog.queue(adopted.id)) x.host.catalog.mark(cmd.id,adopted.id,'consumed',randomUUID());
  adopted.status = 'running';
  const source = await build({
    bundle:true, write:false, outdir:'virtual', platform:'browser', jsx:'automatic', minify:true,
    define:{'process.env.NODE_ENV':'"production"'},
    stdin:{ resolveDir:process.cwd()+'/src/pi/renderer', loader:'tsx', contents:`
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {AssistantWorkProject,AssistantWorkNav,useAssistantWork} from './AssistantWorkProject';
      import {HandoffReceipt} from './HandoffReceipt';
      import './app.css';
      import './app-chat.css';
      import './assistant-work-project.css';
      import './handoff-review.css';
      import './handoff-receipt.css';
      window.friendPi={assistantWork:q=>window.backend(q)};
      const root=createRoot(document.querySelector('#root'));
      function Fixture({owner,adoption}){
        const [task,setTask]=useState(adoption);
        const c=useAssistantWork({assistantId:owner,sessions:[{id:owner,kind:'assistant'}],tasks:[],settings:{}});
        window.refresh=c.refresh;
        if (!task) return <div className="pi-app" data-workspace-mode="work" style={{display:'grid',gridTemplateColumns:'190px 1fr'}}>
          <aside style={{padding:'20px 8px',borderRight:'1px solid var(--pi-line)'}}><AssistantWorkNav controller={c}/></aside>
          <AssistantWorkProject controller={c} onSearch={()=>{}} onTakeover={sid=>window.returned=sid}/>
        </div>;
        return <div style={{maxWidth:600,margin:'60px auto'}}>
          <HandoffReceipt task={task} browse={()=>window.opened=task.matterId} stopFollowup={async()=>{
            await window.backend({op:'stopHandoff',ownerId:owner,itemId:task.matterId,sessionId:task.sessionId,
              taskId:task.id,version:task.handoff.controlVersion});
            setTask(await window.handoff());
          }}/>
        </div>;
      }
      window.mount=async personal=>root.render(<Fixture key={String(personal)} owner={${JSON.stringify(x.owner.id)}}
        adoption={personal?await window.handoff():undefined}/>);
      window.mount(false);
    `},
  });
  const browser = await chromium.launch({executablePath,headless:true,args:['--disable-background-networking',
    '--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND']});
  t.after(()=>browser.close());
  const page = await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:1120,height:700}});
  const errors:string[] = [];
  page.on('pageerror', e=>errors.push(e.message));
  page.setDefaultTimeout(4000);
  await page.route('https://linked.invalid/',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'}));
  await page.goto('https://linked.invalid/');
  await page.exposeFunction('handoff',()=>x.live(adoption));
  const actions: string[] = [];
  await page.exposeFunction('backend',async (q:{op:string;action?:string})=>{
    if (q.op==='participate' || q.op==='stopHandoff') actions.push(q.action ?? q.op);
    return x.access.handle(q);
  });
  await page.addStyleTag({content:source.outputFiles.find(f=>f.path.endsWith('.css'))!.text});
  await page.addScriptTag({content:source.outputFiles.find(f=>f.path.endsWith('.js'))!.text});
  const button = (name:string)=>page.getByRole('button',{name,exact:true});
  const shot = async (name:string)=>{
    if (process.env.FRIEND_LINKED_EVIDENCE)
      await page.screenshot({path:join(process.env.FRIEND_LINKED_EVIDENCE,name+'.png')});
  };
  const latest = page.locator('[data-work-execution="'+task.sessionId+'"]');
  const old = page.locator('[data-work-execution="'+history.sessionId+'"]');
  const answer = page.getByRole('textbox',{name:'答复',exact:true});
  const field = page.getByRole('textbox',{name:'补充要求或提问',exact:true});
  const refresh = () => page.evaluate('window.refresh()');
  const card = page.locator('.pi-assistant-work-participation');
  const checkCard = async () => {
    const initial = page.viewportSize()!;
    for (const width of [initial.width, 510]) {
      await page.setViewportSize({...initial,width});
      await page.emulateMedia({colorScheme:width === initial.width ? 'light' : 'dark'});
      assert.ok(await card.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return rect.right <= window.innerWidth && rect.left >= 0 && node.scrollWidth <= node.clientWidth &&
          [...node.querySelectorAll('button, textarea')].every(control => {
            const bounds = control.getBoundingClientRect();
            return bounds.left >= rect.left && bounds.right <= rect.right;
          });
      }), 'card and actions must fit at width ' + width);
    }
    await page.setViewportSize(initial);
    await page.emulateMedia({colorScheme:null});
  };
  await page.locator('[data-assistant-project]').click();
  await page.locator('[data-work-item="'+task.matterId+'"]').click();
  await answer.fill('周日 14:00 至 16:00');
  assert.match(await old.innerText(),/仅查看/);
  assert.match(await latest.innerText(),/等你答复/);
  assert.match(await card.innerText(),/场地.*时间？/);
  assert.doesNotMatch(await card.innerText(),/答复「确认活动场地」/);
  await checkCard();
  await shot('01-inline-question');
  await old.click();
  await page.getByText('已保留上一版名单。').waitFor();
  assert.equal(await page.locator('textarea').count(),0);
  await shot('02-history-readonly');
  await latest.click();
  assert.equal(await answer.inputValue(),'周日 14:00 至 16:00');
  assert.deepEqual(actions,[]);
  await button('周日').click();
  assert.deepEqual(actions,[]);
  await button('提交答复').click();
  await field.waitFor();
  assert.deepEqual(actions,['answer']);
  assert.deepEqual(x.replies,['周日']);
  await field.fill('周日有空吗？');
  await button('发送').click();
  await field.waitFor({state:'hidden'});
  const question = x.sends.at(-1)!;
  assert.equal(question.id,s.id);
  assert.equal(question.mode,'followUp');
  x.host.catalog.mark(question.request,s.id,'consumed','ask');
  x.messages.get(s.id)!.push({id:'ask',role:'user',text:'周日有空吗？',at:Date.now()},
    {id:'answer',role:'assistant',text:'还未收到场地答复。',at:Date.now()});
  await refresh();
  await field.fill('活动改到周日，先别发。');
  // A live capability change cannot silently rebase a partially written edit.
  s.effectEpoch = (s.effectEpoch ?? 0) + 1;
  await refresh();
  await button('已核对草稿').waitFor();
  assert.equal(await button('发送').isDisabled(),true);
  assert.equal(await field.inputValue(),'活动改到周日，先别发。');
  await button('已核对草稿').click();
  await checkCard();
  assert.equal(await field.inputValue(),'活动改到周日，先别发。');
  await shot('03-linked-revision');
  await button('发送').click();
  await field.waitFor({state:'hidden'});
  const change = x.sends.at(-1)!;
  assert.equal(change.id,s.id);
  assert.equal(change.mode,'steer');
  x.host.catalog.mark(change.request,s.id,'consumed','edit');
  await refresh();
  await button('暂停这项').click();
  await page.getByText('正在暂停',{exact:true}).waitFor();
  assert.equal(await button('继续这项').count(),0);
  s.status='interrupted';
  x.host.extension.event?.(s,'settled');
  await refresh();
  assert.equal((await x.view(task)).continue,true);
  await button('继续这项').waitFor();
  await shot('04-confirmed-pause');
  await button('结束这项').click();
  assert.match(await card.innerText(),/结束「确认活动场地」.*已提交的操作不会撤回/s);
  assert.doesNotMatch(await card.innerText(),/需重新确认/);
  await button('取消').click();
  await button('我来接管').click();
  await button('取消').click();
  assert.equal(x.live(task.id).takeover,false);
  await button('继续这项').click();
  await button('继续这项').waitFor({state:'hidden'});
  assert.equal(x.live(task.id).status,'running');
  const resume = x.sends.at(-1)!;
  assert.equal(resume.id,s.id);
  x.host.catalog.mark(resume.request,s.id,'consumed','resume');
  s.status='running';
  await refresh();
  await button('暂停这项').click();
  await page.getByText('正在暂停',{exact:true}).waitFor();
  s.status='interrupted';
  x.host.extension.event?.(s,'settled');
  await refresh();
  await button('我来接管').click();
  assert.ok(await button('只接管这一项').evaluate(node => node.getBoundingClientRect().bottom <= window.innerHeight));
  assert.match(await card.innerText(),/接管「确认活动场地」.*其他分工不变.*会话、文件和草稿保留.*已提交的操作不会撤回.*未提交的需重新确认/s);
  await checkCard();
  assert.equal(x.live(task.id).takeover,false);
  await shot('05-takeover-confirm');
  await button('只接管这一项').click();
  await page.waitForFunction('window.returned');
  assert.equal(await page.evaluate('window.returned'),s.id);
  assert.equal(x.live(task.id).takeover,true);
  assert.equal(x.live(history.id).takeover,false);
  await page.evaluate('window.mount(true)');
  await button('查看事项').click();
  assert.equal(await page.evaluate('window.opened'),x.live(adoption).matterId);
  await button('停止助理跟进').click();
  await button('取消').click();
  assert.equal(x.live(adoption).handoff?.stopped,false);
  await button('停止助理跟进').click();
  await shot('06-stop-confirm');
  await button('确认停止跟进').click();
  await page.getByText('已停止跟进',{exact:false}).waitFor();
  await shot('07-stop-receipt');
  assert.equal(x.live(adoption).handoff?.stopped,true);
  assert.equal(x.live(adoption).takeover,false);
  assert.deepEqual(actions,['answer','send','send','pause','continue','pause','takeover','stopHandoff']);
  assert.deepEqual(errors,[]);
});

test('B02 Work and Personal share the live draft invalidation without sending or rewriting stored mail', async t => {
  const { CompanionOutgoing } = await import('../src/pi/companion-outgoing');
  const { companionOutgoingMail } = await import('../src/pi/companion-outgoing-mail');
  const { companionSourceBinding } = await import('../src/pi/companion-sources');
  const { dialogueDrafts } = await import('../src/pi/companion-outgoing-cards');
  const x = fixture(t);
  const task = await x.create();
  const owner = x.owner.id;
  const scope = '测试邮箱 / 已发送';
  const sends: string[] = [];
  const mail = companionOutgoingMail(async req => {
    if (req.action === 'identity') return {ok:true,identity:'fixture'};
    if (req.action === 'actor') return {ok:true,identity:'fixture',sender:'test@example.invalid'};
    sends.push(req.action);
    throw Error('Transport disabled');
  });
  const service = new CompanionOutgoing(x.host.catalog.db,{
    grant:(id,kind)=>id === owner && kind === 'mail' ?
      {scope,revision:1,binding:companionSourceBinding(id,kind,scope,'fixture')} : undefined,
    sources:()=>new Map([['reply',2]]), transports:{mail},
  });
  x.messages.set(owner,[
    {id:'origin',at:1,role:'user',text:'请起草一封给活动负责人的邮件',taskReference:{kind:'task',id:task.id,title:'活动安排'}},
    {id:'reply',at:2,role:'assistant',finalAnswer:true,text:'邮件草稿\n主题：活动安排\n正文：周六有空吗？'},
  ]);
  x.manager.setWorkDraftInvalidator((id,anchors,messages)=>{
    const {cards}=dialogueDrafts(messages,service.view(id));
    for (const anchor of anchors) {
      const card=cards.get(anchor);
      if (card) service.invalidateDraft(id,anchor,card.draft);
    }
  });
  const draft = {kind:'mail' as const,to:'venue@example.invalid',subject:'活动安排',body:'周六有空吗？'};
  await service.command(owner,{op:'outgoingPreview',draft,location:{anchor:'reply',version:0}});
  const original=service.view(owner).preview!.id;
  const requestId=randomUUID();
  await x.act(task,(await x.view(task)).version,{action:'send',requestId,text:'周日有空吗？'});
  assert.equal(service.view(owner).preview?.id,original);
  x.host.catalog.mark(requestId,task.sessionId,'consumed','question');
  await x.act(task,(await x.view(task)).version,{action:'send',requestId:randomUUID(),text:'活动改到周日，先别发。'});
  assert.equal(service.view(owner).preview,undefined);
  const stored=service.view(owner).drafts?.find(row=>row.anchor==='reply');
  assert.ok(stored?.needsUpdate);
  assert.deepEqual(stored.draft,draft);
  await assert.rejects(service.command(owner,{op:'outgoingConfirm',id:original}));
  await assert.rejects(service.command(owner,{op:'outgoingPreview',draft,location:{anchor:'reply',version:stored.version}}));
  assert.deepEqual(sends,[]);
});

test('B03 Personal can resume the same explicitly selected paused task only after a new user request and inspection', async t => {
  const x=fixture(t);
  const task=await x.create();
  const s=x.host.catalog.get(task.sessionId);
  await x.act(task,(await x.view(task)).version,{action:'pause'});
  s.status='interrupted';
  x.host.extension.event?.(s,'settled');
  const resume=()=>x.call('task_continue',{taskId:task.id,text:'核对中断前的进展'});
  x.personal('暂停后能继续吗？');
  await x.call('task_inspect',{taskId:task.id});
  await assert.rejects(resume());
  x.personal('继续这项');
  await assert.rejects(resume());
  await x.call('task_inspect',{taskId:task.id});
  await resume();
  assert.equal(x.live(task.id).status,'running');
  assert.equal(x.sends.at(-1)?.id,s.id);
});
