import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, Session, Snapshot, Task } from '../src/pi/shared';
import type { PersonalDecision } from '../src/pi/personal-board-contract';
import type { PersonalContinuityView, PersonalRevisionView } from '../src/pi/personal-continuity-contract';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { PersonalVerification } from '../src/pi/personal-verification-contract';
import { draftDelivery, groupTasksByMatter, reportCards } from '../src/pi/renderer/assistant-desk';
import { scopeProductSnapshot } from '../src/pi/renderer/product-workspace-mode';
import { personalReportMessage } from '../src/pi/renderer/personal-delivery-report';
import { evidenceEntry } from '../src/pi/renderer/verification-evidence';
import { MatterRail } from '../src/pi/renderer/MatterRail';
import { canDraftAnswer, matchingQuestion, replyReference, type PersonalReply } from '../src/pi/renderer/personal-reply';
import { PersonalReplyPrompt } from '../src/pi/renderer/PersonalReplyPrompt';
import { personalSendContext } from '../src/pi/renderer/personal-navigation';
import { matterProgress, matterReports } from '../src/pi/renderer/personal-matter-view';
import { followupAction, PersonalFollowups, RevisionScope } from '../src/pi/renderer/PersonalContinuity';

const forbidden = (): never => assert.fail('展示不应提交');
const question: PersonalDecision = {
  state: 'pending', chatReply: 'answer', id: 'ask', token: 'draft-ticket', matterId: 'center',
  canCheck: true, title: '选择统计范围', detail: '场馆收集时间有差异。',
  choices: [{id:'full', label:'全部场馆'}, {id:'partial', label:'同一天的记录'}],
  recommendedChoiceId: 'partial', recommendation: '建议选择相同日期，便于比较。',
};
const reply: PersonalReply = { owner: 'self', project: '/test', text: '', paths: [],
  target: { kind: 'answer', id: question.id, token: question.token, matterId: 'center' } };
const plan: PersonalContinuityView = {
  id: 'once', token: 'only-owner', matterId: 'center', project: '城市书展', title: '下期对照', status: 'proposed',
  at: 2e12, expiresAt: 2e12 + 60_000, comparisons: [],
  sources: [{ label:'同场馆人数', basis:'按门票去重', path:'本周.csv', previousPath:'上周.csv' }],
};
const revision: PersonalRevisionView = { matterId: 'center', revision: 2, retained: ['分类.csv'],
  affected: ['简报.pdf'], priority: [], excluded: ['看板.html'] };
const task: Task = {
  id:'job', title:'私有执行标题', topic:'核对到访', goal:'后台指令', summary:'后台日志', sessionId:'work',
  workspace:'/test', matterId:'center', delegationId:'batch', status:'done', takeover:false,
  created:1, updated:4, pending:[], currentRunId:'run',
  files:[{ path:'简报.pdf', sessionId:'work', version:'old', runId:'run', at:2, snapshotAvailable:true },
    { path:'简报.pdf', sessionId:'work', version:'later', runId:'run', at:3, snapshotAvailable:true }],
  runs:[{ id:'run',sessionId:'work',delegationId:'batch',at:4,status:'done',summary:'' }],
};
const context = { assistantId:'self', tasks:[task] };
const verification: PersonalVerification = {
  state:'verified', conclusion:'两个场馆的统计口径一致。', basis:['按门票编号核对。'], limitations:['不含场外临时展位。'],
  nextStep:'补充临时展位的登记。', repairTaskIds:['private-job'], fingerprint:'private-stamp',
  evidence:[{kind:'file', taskId:'job',runId:'run',version:'old',label:'不能用显示名代替路径',page:2},
    {kind:'input',taskId:'job',runId:'run',version:'tickets',label:'门票'}],
};
const report: PersonalDeliveryReport = {
  id:'main',delegationId:'batch',at:5,verification,
  items:[{taskId:'job',sessionId:'work',runId:'run',matterId:'center',title:task.title,summary:task.summary,
    files:[task.files[0]],readSources:[], inputSources:[{path:'凭据/门票.csv',version:'tickets',entries:['read'],sha256:'0'.repeat(64),size:20}]}],
};
const message: Message = { id:'main',role:'assistant',at:5,text:'私有执行标题',personalDelivery:report };
const reports = reportCards([message], [task]);
const groups = groupTasksByMatter([task]);
const rail = (unavailableMatterIds?: string[]) => render(createElement(MatterRail, {
  tab:'matters',groups,reportTimes:new Map([['main',5]]),reports,expanded:false,browseKey:'matter:center',decisions:[question],
  setTab:forbidden,onQuote:forbidden,onOpenReport:forbidden,onClose:forbidden,onExpand:forbidden,onAnswer:forbidden,
  continuity:[plan],revisions:[revision],onFollowup:forbidden,unavailableMatterIds,
}));

test('a recommendation belongs to its actual choice and is never a grant or a send', () => {
  const prompt = (q: PersonalDecision) => render(createElement(PersonalReplyPrompt,
    {reply,question:q,hasDraft:true,fill:forbidden,close:forbidden}));
  assert.match(prompt(question), /同一天的记录<small>建议/);
  assert.match(prompt(question), /回到原稿/);
  assert.doesNotMatch(prompt({...question,recommendedChoiceId:'other'}), /建议|draft-ticket|type="submit"/);
  assert.equal(replyReference(reply),'matter:center');
  assert.deepEqual(personalSendContext(context,'self',replyReference(reply)),{personalChat:true,matterId:'center'});
});

test('suggestions expire on a new ticket, changed authority, uncertainty, approval, or conflict', () => {
  assert.equal(canDraftAnswer(question),true);
  const find = (d: PersonalDecision) => matchingQuestion(reply.target, {
    status:'ready',decisions:[d],count:1,reload:forbidden,
  });
  assert.equal(find(question),question);
  for(const patch of [{token:'rotated'}, {matterId:'other'}, {state:'submitting'}, {kind:'project'},
    {kind:'missing'}, {kind:'conflict'}, {updated:true}, {state:'uncertain'}, {chatReply:undefined}] as Partial<PersonalDecision>[])
    assert.equal(find({...question,...patch}),undefined);
  assert.equal(matchingQuestion(reply.target, {status:'unavailable',reload:forbidden}),undefined);
  assert.throws(()=>personalSendContext({...context,unavailableMatterIds:['center']},'self',replyReference(reply)));
});

test('read-only rail navigates to Personal and hides restricted summaries, advice and grants', () => {
  const view=rail();
  assert.match(view,/回主对话查看建议/);
  assert.match(view,/场馆收集时间有差异/);
  assert.match(view,/回主对话核对授权/);
  assert.match(view,/不受影响/);
  assert.doesNotMatch(view,/data-operation|only-owner|draft-ticket|private-job|后台|私有执行|授权跟进一次|按门票去重/);
  assert.doesNotMatch(rail(['center']),/回主对话查看建议|下期对照|看板.html|场外临时|选择统计范围|按门票|场馆收集时间/);
});

test('verification is bound to an exact report, task, run, version and page, even after a namesake appears', () => {
  const [pin,source]=verification.evidence;
  const entry=evidenceEntry(report,pin,reports);
  assert.deepEqual(entry?.file,{path:'简报.pdf',version:'old'});
  assert.equal(entry?.page,2);
  assert.deepEqual(evidenceEntry(report,source,reports)?.source,{path:'凭据/门票.csv',version:'tickets'});
  for(const patch of [{version:'later'}, {taskId:'peer'}, {runId:'next'}, {page:0}, {page:1.1}]) {
    const changed={...pin,...patch};
    assert.equal(evidenceEntry({...report,verification:{...verification,evidence:[changed]}},changed,reports),undefined);
  }
  assert.equal(evidenceEntry({...report,id:'unexpected'},pin,reports),undefined);
  assert.equal(evidenceEntry(report,pin,new Map()),undefined);
  assert.equal(evidenceEntry(report,source,reportCards([message],[{...task,takeover:true,projectParticipation:{
    ownerId:'self',token:'expired',directory:{dev:1,ino:1},withdrawn:true}}])),undefined);
});

test('version-specific followup is just message context, and cannot fall through to another file', () => {
  const key=draftDelivery(task.id,task.files[0]);
  assert.deepEqual(personalSendContext(context,'self',key),
    {personalChat:true,taskId:'job',fileRef:{path:'简报.pdf',sessionId:'work',version:'old'}});
  assert.throws(()=>personalSendContext({assistantId:'self',tasks:[{...task,files:[task.files[1]]}]},'self',key));
});

test('the host conclusion is shown once without reproducing private assignment reports', () => {
  const projected=personalReportMessage(message,reports.get('main'));
  assert.equal(projected.text,[verification.conclusion,'核对依据 · 按门票编号核对。',...verification.limitations,verification.nextStep].join('\n\n'));
  assert.doesNotMatch(projected.text,/私有执行|后台日志|private-stamp/);
  assert.equal(personalReportMessage(message,[]).personalDelivery,undefined);
  const lost=reportCards([message],[{...task, files:task.files.map(file=>({...file,snapshotAvailable:false}))}]);
  const limited=personalReportMessage(message,lost.get('main'));
  assert.equal(limited.personalDelivery?.verification?.state,'incomplete');
  assert.match(limited.text,/缺少可查看/);
  const missing={...task,files:[task.files[1]]};
  const history=matterReports(groupTasksByMatter([missing]),reportCards([message],[missing]),new Map());
  const partial=history.get('matter:center')![0];
  assert.equal(partial.complete,false);
  assert.equal(matterProgress(groups[0],[],partial).label,'待核对');
  assert.equal(partial.files.length,0);
});

test('a failed review or missing source never turns into a completed matter just because its work stopped', () => {
  for (const state of ['incomplete','repair','choice','missing','verified'] as const) {
    const history=reportCards([{...message,personalDelivery:{...report,verification:{...verification,state}}}],[task]);
    const latest=matterReports(groups,history,new Map()).get('matter:center')![0];
    assert.equal(matterProgress(groups[0],[],latest).label==='已完成',state==='verified');
  }
  assert.match(render(createElement(RevisionScope,{revision,finished:false})),/待更新.*不受影响.*本版移出/);
  assert.doesNotMatch(render(createElement(RevisionScope,{revision,finished:true})),/待更新/);
});

test('one-off follow-up approval travels only as a fresh owner / plan / token tuple', () => {
  assert.deepEqual(followupAction('self',plan,'confirm'),{op:'confirm',ownerId:'self',id:'once',token:'only-owner'});
  assert.equal(followupAction('self',plan,'revoke'),undefined);
  assert.equal(followupAction('self',{...plan,sources:[]},'confirm'),undefined);
  assert.equal(followupAction('self',{...plan,status:'scheduled'},'revoke')?.op,'revoke');
  for(const status of ['revoked','expired','dismissed','blocked','completed'] as const)
    for(const op of ['confirm','dismiss','revoke'] as const)
      assert.equal(followupAction('self',{...plan,status},op),undefined);
  const draw=(p:PersonalContinuityView)=>render(createElement(PersonalFollowups,
    {ownerId:'self',plans:[p],selected:p.id,show:forbidden,submit:forbidden}));
  assert.match(draw(plan),/城市书展.*核对一次.*截止.*按门票去重.*基准 上周.csv.*本期 本周.csv.*授权时读取基准.*只读所列文件.*不外发.*执行前可撤销.*查看一次授权详情/);
  assert.doesNotMatch(draw(plan),/data-operation="confirm"|授权跟进一次|only-owner/);
  const scheduled=draw({...plan,status:'scheduled'});
  assert.match(scheduled,/已安排.*data-operation="revoke".*撤销跟进/);
  assert.doesNotMatch(scheduled,/授权跟进一次|only-owner/);
  const changed=draw({...plan,status:'completed',comparisons:[
    {label:'馆内',path:'a',status:'incomparable',detail:'截止时间不同',delta:979},
    {label:'馆外',path:'b',status:'new',detail:'首次统计'},
    {label:'场馆',path:'c',status:'missing',detail:'还没提交',previous:658},
    {label:'未更新',path:'d',status:'unchanged',detail:'资料与上期相同。'}]});
  assert.match(changed,/口径不同.*新增样本.*缺少资料/);
  assert.match(changed,/未见新资料/);
  assert.doesNotMatch(changed,/979|658|data-operation|无变化/);
});

test('a late historical report remains readable without certifying the new request', () => {
  const current = { ...task, currentRunId:'revised' };
  const history = matterReports(groupTasksByMatter([current]),reportCards([message],[current]),new Map());
  const latest = history.get('matter:center')![0];
  assert.equal(latest.archived,true);
  assert.equal(latest.files[0].file.version,'old');
  assert.equal(matterProgress(groups[0],[],latest).label,'待核对');
});

test('a freeform request keeps its detail without a fabricated choice or default recommendation', () => {
  const open = {...question,choices:[]};
  assert.ok(canDraftAnswer(open));
  const form = render(createElement(PersonalReplyPrompt,{reply,question:open,hasDraft:false,fill:forbidden,close:forbidden}));
  assert.match(form,/场馆收集时间有差异/);
  assert.doesNotMatch(form,/pa-answer-options|建议选择相同日期/);
});

test('proposals and changes are absent from Work, wrong owners and partly withdrawn Personal scopes', () => {
  const session={id:'self',kind:'assistant'} as Session;
  const snapshot={...context,continuity:[plan],personalRevisions:[revision],sessions:[session]} as Snapshot;
  assert.equal(scopeProductSnapshot(snapshot,'personal')?.continuity?.[0],plan);
  const other: Task={...task,id:'else',projectParticipation:{ownerId:'self',token:'t',directory:{dev:1,ino:2},withdrawn:true}};
  for(const projection of [scopeProductSnapshot(snapshot,'work'),scopeProductSnapshot({...snapshot,assistantId:'other'},'personal'),
    scopeProductSnapshot({...snapshot,tasks:[task,other]},'personal'),
    scopeProductSnapshot({...snapshot,unavailableMatterIds:['center']},'personal')]) {
    assert.ok(!projection?.continuity?.length && !projection?.personalRevisions?.length);
  }
});
