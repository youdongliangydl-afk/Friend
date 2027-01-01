import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { Message, Session, Task, View } from '../src/pi/shared';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../src/pi/personal-delivery';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { DeliveryReader } from '../src/pi/renderer/DeliveryReader';
import { personalReportMessage } from '../src/pi/renderer/personal-delivery-report';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { Conversation, SessionStatus, PendingRequests } = await import('../src/pi/renderer/Conversation').finally(() => styles.deregister());
const problem = '400 status code (no body)';
const session: Session = { id:'personal', kind:'assistant', status:'failed', error:problem, created:1, updated:5,
  workspace:'/test', title:'主助理', model:'fixture', permission:'ask', pinned:false, archived:false };
const noop = () => {};

function fixture(error = problem) {
  const item: PersonalDeliveryItem = { taskId:'task', sessionId:'worker', matterId:'matter', runId:'run',
    summary:error, status:'failed', failureEvidence:'system', effects:[], title:'内部任务', files:[], readSources:[] };
  const report: PersonalDeliveryReport = { id:'published', delegationId:'turn', at:4, items:[item] };
  const message: Message = { id:report.id, role:'assistant', text:'内部任务 · ' + error, at:4, personalDelivery:report };
  const task: Task = { id:item.taskId, sessionId:item.sessionId, matterId:item.matterId, currentRunId:item.runId,
    title:item.title, workspace:'/test/project', topic:'订单', goal:'对账', created:1, updated:4, summary:error,
    status:'failed', takeover:false, pending:[], files:[], delegationId:report.delegationId,
    runs:[{ id:item.runId, sessionId:item.sessionId, status:'failed', summary:error, at:3, delegationId:report.delegationId }] };
  const view: View = { session:{ ...session, error }, delta:'', pending:[], queue:[], tools:[], hidePersonalActivity:true,
    messages:[{ id:'q', role:'user', at:1, text:'附件里有哪些项目？请继续处理。' },
      { id:'a', role:'assistant', at:2, text:'附件有两项，清单已补齐。' }, message] };
  const reports = reportCards(view.messages,[task]);
  return { item, report, task, message, view, reports };
}

function screen({view, reports}: Pick<ReturnType<typeof fixture>, 'view' | 'reports'>, personal = true) {
  const chat = h(Conversation, { view, personalMainChat:personal, reportReceipts:personal ? reports : undefined,
    act:async()=>({}), onQuote:noop, onOpenFile:noop, onOpenUrl:noop });
  return render(h(DeliveryReader, { readOnly:false, reports:personal ? reports : undefined, children:chat })) +
    render(h(SessionStatus,{ view }));
}

test('a published Personal failure has one explanation and a next step, without a transport dump or duplicate footer', () => {
  const sample=fixture(), original=structuredClone(sample.view);
  const html=screen(sample);
  assert.equal(html.match(/本次交付未完成/g)?.length,1);
  assert.match(html,/清单已补齐/);
  assert.doesNotMatch(html,/400 status code|no body|pi-conversation-error|执行失败|模型服务故障|内部任务/);
  assert.match(html,/核对.*继续/);
  assert.deepEqual(sample.view,original);
});

test('a later personal turn, unbound report or distinct actionable error must still inform the user', () => {
  const sample=fixture();
  sample.view.messages.push({id:'q2',role:'user',text:'另一个问题',at:6});
  assert.match(screen(sample),/pi-conversation-error/);
  assert.doesNotMatch(screen(sample),/400 status code|no body/);
  sample.view.messages.pop();
  sample.view.session.error='上下文超出上限，请精简后重试。';
  assert.match(screen(sample),/上下文超出上限，请精简后重试。/);
  sample.view.session.error=problem;
  sample.reports.clear();
  const html=screen(sample);
  assert.match(html,/pi-conversation-error/);
  assert.doesNotMatch(html,/400 status code|本次交付未完成|内部任务/);
});

test('a confirmed file effect, permission warning and pending permission card remain visible', () => {
  const sample=fixture('文件夹访问权限已撤销，请重新选择文件夹。');
  sample.item.effects=[{kind:'write',path:'草稿.csv'}];
  const html=screen(sample);
  assert.equal(html.match(/文件夹访问权限已撤销，请重新选择文件夹。/g)?.length,1);
  assert.match(html,/已写入 草稿.csv/);
  assert.doesNotMatch(html,/执行失败/);
  const pending = render(h(PendingRequests, { act:async()=>({}), view:{ ...sample.view,
    session:{ ...sample.view.session, status:'waiting' }, pending:[{
      kind:'approval', id:'review', title:'修改文件', tool:'edit', target:'草稿.csv', risk:'write',
      before:'草稿原文', after:'修改后内容', detail:'更新内容',
    }] } }));
  assert.match(pending,/data-request-id="review"/);
  assert.match(pending,/草稿.csv.*草稿原文.*修改后内容.*覆盖原文件可能无法撤销.*>覆盖原文件</s);
  assert.doesNotMatch(pending,/>确认覆盖原文件</);
  assert.match(pending,/取消/);
  sample.view.session.status='interrupted';
  sample.view.session.error='操作缺少回执，请先核实实际文件或目标服务，避免重复提交。';
  assert.match(screen(sample),/操作缺少回执，请先核实实际文件或目标服务，避免重复提交。/);
});

test('empty error payloads are projected for Personal, genuine and partial model answers are immutable', () => {
  const {view,reports}=fixture();
  const error: Message = { id:'err', role:'assistant', at:5, error:true, emptyFailure:true, httpStatus:413,
    text:'413 payload too large' };
  view.messages=[error];
  const html=screen({view,reports});
  assert.doesNotMatch(html,/413 payload too large|执行失败/);
  assert.match(html,/精简|过大/);
  assert.equal(error.text,'413 payload too large');
  for(const original of [{...error,emptyFailure:undefined,text:'原答复包括 HTTP 413 的解释。'},
    {...error,emptyFailure:undefined,error:false,text:problem}, {...error,emptyFailure:undefined,lengthTruncated:true as const}]){
    assert.equal(personalReportMessage(original),original);
  }
});

test('ordinary Work retains diagnostics and quota recovery is not swallowed', () => {
  const sample=fixture();
  sample.view.session={ ...session, kind:'chat', id:'work' };
  sample.view.hidePersonalActivity=undefined;
  sample.view.messages=[];
  const work=screen(sample,false);
  assert.match(work,/400 status code \(no body\)/);
  assert.match(work,/执行失败/);
  sample.view.session={...session,status:'interrupted',quota:{state:'confirm',queuedAt:3,resetAt:10,reason:'模型额度受限'}};
  const html=screen(sample);
  assert.match(html,/确认继续/);
  assert.doesNotMatch(html,/400 status code/);
});

test('an independent authorization problem is not swallowed by an earlier empty reply', () => {
  const sample=fixture();
  const permission='授权已变化，请重新选择项目。';
  sample.view.session.error=permission;
  sample.view.messages=[{id:'error',role:'assistant',at:5,text:problem,error:true,emptyFailure:true}];
  const html=screen(sample);
  assert.match(html,/授权已变化，请重新选择项目。/);
  assert.doesNotMatch(html,/400 status code|执行失败/);
});

test('system refusals remain actionable without leaking status codes, endpoints or raw error bodies', () => {
  for (const [error, suggestion] of [
    ['HTTP 403: {"error":"permission denied"}', /访问权限/],
    ['429 status code (no body)', /请求暂时受限/],
    ['请求中断，错误码 EPIPE，https://example.invalid/v1', /结果尚未确认/],
    ['连接中断，request_id=internal', /结果尚未确认/],
  ] as const) {
    const sample=fixture(error);
    const html=screen(sample);
    assert.match(html,suggestion);
    assert.doesNotMatch(html,/HTTP|403|429|EPIPE|example.invalid|request_id|no body|pi-conversation-error|执行失败/);
    assert.equal(sample.item.summary,error);
  }
});

test('a receipt from a replaced execution cannot silence the current failure', () => {
  const sample=fixture();
  const [card]=sample.reports.get(sample.message.id)!;
  card.task.currentRunId='new-run';
  const html=screen(sample);
  assert.match(html,/pi-conversation-error/);
  assert.doesNotMatch(html,/400 status code/);
});

test('a clear host explanation retains the exact next step and a status without any explanation still appears', () => {
  const sample=fixture('Excel 文件夹未授权，请选择包含原件的文件夹。');
  assert.equal(screen(sample).match(/Excel 文件夹未授权，请选择包含原件的文件夹。/g)?.length,1);
  sample.view.messages=[];
  sample.view.session.error=undefined;
  assert.match(screen(sample),/执行失败/);
});
