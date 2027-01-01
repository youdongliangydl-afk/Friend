import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { readHistory } from '../src/pi/engine-history';
import { PiHost } from '../src/pi/host';
import { emptyWorkspaceMemory, persistWorkspace, restoreWorkspace } from '../src/pi/renderer/workspace-cache';
import { emptyDeck, visitTab, workTab } from '../src/pi/renderer/workspace-tabs';
import type { Pending, PlanDocument, Settings, View } from '../src/pi/shared';
import { readPlanDocument, WorkPlans, type PlanProposal } from '../src/pi/work-plan';

const css = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { OpenWorkPlan, WorkPlanDecision, WorkPlanDocument } = await import('../src/pi/renderer/WorkPlanDocument');
const { PendingRequests, Conversation } = await import('../src/pi/renderer/Conversation');
css.deregister();

const proposal: PlanProposal = {
  title: '整理发布记录',
  summary: '按模块整理已合入的变更，保留原记录。',
  scope: '只处理本周合入项，原始记录保持不变。',
  publication: '只生成本地文稿，不发布。',
  approach: '将合入说明归到 **相应模块**，为每条记录附上来源。',
  verification: '逐项核对合入编号、原始条数和模块小计。',
  risks: '发现同一编号对应两条不同记录时暂停，交给你核对。',
  steps: [
    { id: 'read', text: '核对本周的合入记录', status: 'pending' },
    { id: 'organize', text: '按模块分组后复核总数', status: 'pending' },
  ],
};

function area(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(process.cwd(), '.pi-work-plan-')));
  const workspace = join(root, 'project');
  const home = join(root, 'state');
  mkdirSync(workspace);
  mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace, home };
}

function verifyDocument(home: string, doc: PlanDocument) {
  assert.equal(doc.stored, true);
  const path = join(home, 'plan-' + doc.id + '.md');
  const source = readFileSync(path, 'utf8');
  assert.equal(source, doc.markdown);
  assert.equal(doc.hash, createHash('sha256').update(source).digest('hex'));
  assert.equal(statSync(path).mode & 0o077, 0);
}

test('standalone plan documents have independent versions and never write into the project', t => {
  const { root, home, workspace } = area(t);
  const plans = new WorkPlans(home, workspace);
  plans.begin('按周汇总');
  const full = plans.propose({ ...proposal, title: '../records.md' });
  verifyDocument(home, full);
  assert.equal(plans.draft('已提交。'), undefined);
  const legacy = plans.propose({ steps: proposal.steps });
  assert.notEqual(legacy.hash, full.hash);
  assert.notEqual(legacy.id, full.id);
  verifyDocument(home, legacy);
  assert.match(legacy.markdown, /按周汇总/);
  assert.match(legacy.markdown, /2\. 按模块分组后复核总数/);
  assert.equal(readPlanDocument({ ...full, markdown: full.markdown + 'x' }, false), undefined);
  assert.equal(readPlanDocument(legacy, true), undefined);
  const link = join(root, 'redirect');
  symlinkSync(workspace, link);
  for (const unsafe of [new WorkPlans(link, workspace), new WorkPlans(workspace, root), new WorkPlans(workspace, workspace)]) {
    const snapshot = unsafe.propose(proposal);
    assert.equal(snapshot.stored, false);
    assert.match(snapshot.markdown, /逐项核对合入编号/);
  }
  assert.deepEqual(readdirSync(workspace), []);
  assert.deepEqual(readdirSync(home).sort(), [full, legacy].map(doc => 'plan-' + doc.id + '.md').sort());
});

test('Work chat presents a summary, opens the exact read-only revision and caches no plan contents', t => {
  const { workspace, home } = area(t);
  const plans = new WorkPlans(home, workspace);
  const first = plans.propose(proposal);
  const next = plans.propose({ ...proposal, verification: '只核对封面' });
  const pending: Pending = {
    id: 'request', risk: 'plan', kind: 'approval', tool: 'confirm_plan',
    title: '确认任务计划', detail: '步骤', planDocument: next,
  };
  const view: View = {
    session: { id: 'a', kind: 'chat', workspace, title: '会话', created: 1, updated: 1, model: 'fixture',
      permission: 'ask', pinned: false, archived: false, status: 'waiting' },
    messages: [{ id: 'receipt', at: 1, text: '已撤回', role: 'tool', tool: 'confirm_plan',
      planDocument: first, outcome: 'superseded', error: true }],
    pending: [pending], delta: '', queue: [], tools: [],
  };
  const act = async () => ({});
  const open = () => assert.fail('rendering must not open or authorize');
  const card = render(h(OpenWorkPlan.Provider, { value: open }, h(PendingRequests, { view, act, onRevisePlan: open })));
  assert.match(card, /查看完整计划/);
  assert.match(card, /按模块整理已合入/);
  assert.equal(card.match(/<button /g)?.length, 1);
  assert.doesNotMatch(card, /修改范围|只处理本周合入项|只核对封面|发布与外发|修改计划|按计划执行|拒绝|Markdown|\d+ 步|等待批准|计划标识/);
  assert.doesNotMatch(card, /逐项核对合入编号|本会话始终允许/);
  const chat = render(h(OpenWorkPlan.Provider, { value: open }, h(Conversation, {
    view, act, onOpenUrl: open, onOpenFile: open, onQuote: open,
  })));
  assert.match(chat, new RegExp('data-plan-id="' + first.id + '"'));
  assert.match(chat, /已撤回/);
  const waiting = render(h(Conversation, {
    view: { ...view, messages: [{ id: 'waiting', at: 1, text: '', role: 'tool', running: true,
      tool: 'confirm_plan', callId: 'confirm' }], pending: [{ ...pending, callId: 'confirm',
      target: workspace + ' #' + 'b'.repeat(64) }] },
    act, onOpenUrl: open, onOpenFile: open, onQuote: open,
  }));
  assert.ok(!waiting.includes('b'.repeat(64)), 'the progress row must not expose the internal plan identifier');
  const page = (id: string) => render(h(WorkPlanDocument, { view, id }));
  assert.match(page(next.id), /只核对封面/);
  assert.doesNotMatch(page(next.id), /批准本次|逐项核对合入编号/);
  assert.match(page(first.id), /逐项核对合入编号/);
  assert.doesNotMatch(page(first.id), /只核对封面/);
  assert.match(page('missing'), /role="status">计划不可用/);
  assert.doesNotMatch(page(next.id), /按计划执行|拒绝|修改计划/);
  const review = (id: string, current = view, session = view.session) => render(h(WorkPlanDecision.Provider,
    { value: { session, act, onRevisePlan: open } }, h(WorkPlanDocument, { view: current, id })));
  const detail = review(next.id);
  assert.match(detail, /目标与范围.*只处理本周合入项.*发布与外发.*只生成本地文稿，不发布。.*验收方法.*只核对封面.*文件、命令和外部操作仍按会话权限处理.*修改计划.*拒绝.*按计划执行/s);
  assert.doesNotMatch(detail, /逐项核对合入编号|本会话始终允许|等待你在对话中批准|文档信息|SHA-256/);
  assert.match(review(first.id), /已撤回.*逐项核对合入编号/s);
  for (const unavailable of [
    review(first.id), review('missing'), review(next.id, view, { ...view.session, id: 'another' }),
    review(next.id, view, { ...view.session, workspace: '/other' }),
    review(next.id, view, { ...view.session, archived: true }),
    review(next.id, { ...view, session: { ...view.session, managed: true } }),
    review(next.id, { ...view, session: { ...view.session, privateAssignmentHistory: true } }),
    review(next.id, { ...view, pending: [{ ...pending, target: '/previous #' + '0'.repeat(64) }] }),
    review(next.id, { ...view, pending: [{ ...pending, previousProject: true }] }),
    review(next.id, { ...view, pending: [pending, { ...pending, id: 'another' }] }),
    review(next.id, { ...view, messages: [{ ...view.messages[0], priorWorkspace: true, planDocument: next }] }),
    review(next.id, { ...view, pending: [{ ...pending, planDocument: { ...next, stepCount: 0 } }] }),
  ]) assert.doesNotMatch(unavailable, /按计划执行|拒绝|修改计划/);
  const inline = (request: Pending) => render(h(PendingRequests,
    { act, view: { ...view, pending: [request] }, onRevisePlan: open }));
  assert.match(inline(pending), /<details.*查看完整计划.*只核对封面.*修改计划.*拒绝.*按计划执行.*<\/details>/s);
  assert.match(inline({ ...pending, planDocument: undefined, detail: '1. 查阅记录\n2. 核对' }),
    /查看完整计划.*2\. 核对.*按计划执行/s);
  const invalid = inline({ ...pending, planDocument: { ...next, markdown: '' }, detail: '1. 查阅记录' });
  assert.match(invalid, /计划不完整.*修改计划.*拒绝/s);
  assert.doesNotMatch(invalid, /按计划执行/);
  const memory = emptyWorkspaceMemory();
  memory.decks.a = visitTab(visitTab(emptyDeck, workTab('a', { tab: 'plan', messageId: first.id })),
    workTab('a', { tab: 'plan', messageId: next.id }));
  let cache = '';
  const storage = { getItem: () => cache, setItem: (_: string, body: string) => { cache = body; }, removeItem: open };
  persistWorkspace(storage, [view.session], memory);
  assert.doesNotMatch(cache, /只核对封面|按模块分组/);
  assert.deepEqual(restoreWorkspace(storage, [view.session]).decks.a, memory.decks.a);
});

type RequestBody = { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] };

async function session(t: TestContext) {
  const { root, home, workspace } = area(t);
  const inputs: RequestBody[] = [];
  const responses: (string | { name: string; args: object })[] = [];
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    inputs.push(JSON.parse(data));
    const reply = responses.shift() ?? '已结束。';
    const delta = typeof reply === 'string' ? { content: reply } : { tool_calls: [{
      type: 'function', index: 0, id: 'call_' + inputs.length,
      function: { name: reply.name, arguments: JSON.stringify(reply.args) },
    }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: typeof reply === 'string' ? 'stop' : 'tool_calls' },
    ]) res.write('data: ' + JSON.stringify({ id: 'sample', model: 'fixture', choices: [choice] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const config: Settings = {
    profiles: [{ id: 'fixture', model: 'fixture', active: true, locked: false, baseUrl }],
    permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  };
  const script = join(root, 'worker.mjs');
  writeFileSync(script, "import 'tsx/esm'; await import(" +
    JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href) + ');');
  const host = new PiHost(home, script, {
    get: () => config, model: () => ({ model: 'fixture', baseUrl, apiKey: 'test-local-only' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    server.close();
  });
  const chat = host.create({ workspace });
  const id = chat.id;
  await host.update(id, { workMode: 'plan' });
  const wait = async (status: 'waiting' | 'idle') => {
    for (let i = 0; i < 800; i++) {
      const view = host.view(id);
      if (view.session.status === status) return view;
      if (view.session.status === 'idle' || view.session.error) break;
      await delay(25);
    }
    throw Error('unexpected state ' + JSON.stringify(host.view(id).session));
  };
  const send = (text: string) => host.send({ id, type: 'send', mode: 'steer', text });
  const answer = (pending: Pending, value: boolean) => host.answer(id, pending.id, value);
  return { host, chat, inputs, responses, send, answer, wait, workspace, folder: host.catalog.dir(id) };
}

test('real Worker binds plan mode to the selected setting, supersedes the old plan and still asks to write', async t => {
  const { chat, inputs, responses, send, answer, wait, workspace, folder } = await session(t);
  const confirm = { name: 'confirm_plan', args: proposal };
  responses.push(confirm, { name: 'confirm_plan', args: { ...proposal, scope: '只做工具模块' } },
    { name: 'write', args: { path: 'records.txt', content: '未经文件审批不得写入' } }, '未执行写入。');
  const task = '整理本周的发布记录';
  send(task);
  const original = (await wait('waiting')).pending[0];
  assert.ok(original.planDocument);
  const system = inputs[0].messages.find(m => m.role === 'system');
  assert.match(JSON.stringify(system), /用户选择规划即要求先审计划/);
  assert.deepEqual(inputs[0].messages.findLast(m => m.role === 'user')?.content, [{ type: 'text', text: task }]);
  assert.ok(!inputs[0].tools.some(t => ['write', 'edit', 'run_shell'].includes(t.function.name)));
  verifyDocument(folder, original.planDocument);
  assert.match(original.planDocument.markdown, /逐项核对合入编号/);
  assert.match(original.planDocument.markdown, /整理本周的发布记录/);
  send('只汇总工具模块');
  const revised = (await wait('waiting')).pending[0];
  assert.ok(revised.planDocument);
  assert.notEqual(original.id, revised.id);
  assert.notEqual(original.planDocument.id, revised.planDocument.id);
  assert.throws(() => answer(original, true), /失效/);
  assert.match(revised.planDocument.markdown, /只汇总工具模块/);
  verifyDocument(folder, revised.planDocument);
  assert.deepEqual(readdirSync(workspace), []);
  answer(revised, true);
  const writing = await wait('waiting');
  assert.equal(writing.session.workMode, 'normal');
  assert.equal(writing.pending[0].risk, 'write');
  assert.deepEqual(readdirSync(workspace), []);
  answer(writing.pending[0], false);
  await wait('idle');
  assert.deepEqual(readdirSync(workspace), []);
  const receipts = readHistory(chat.file!, folder, workspace).filter(m => m.planDocument);
  assert.deepEqual(receipts.map(m => m.outcome), ['superseded', 'ok']);
  assert.deepEqual(receipts.map(m => m.planDocument), [original.planDocument, revised.planDocument]);
});

test('text-only planning replies become non-executable drafts and full permissions never accept plans', async t => {
  const { host, chat, inputs, responses, send, answer, wait, workspace, folder } = await session(t);
  await host.update(chat.id, { permission: 'allPermissions' });
  writeFileSync(join(workspace, 'input.txt'), 'read-only evidence content');
  responses.push({ name: 'read', args: { path: 'input.txt' } },
    '先统计每个模块的变更条数。', { name: 'confirm_plan', args: { steps: proposal.steps } }, '等待补充。');
  send('统计模块变更');
  const view = await wait('idle');
  assert.equal(view.session.workMode, 'plan');
  assert.deepEqual(view.pending, []);
  const draft = view.messages.at(-1)?.planDocument;
  assert.ok(draft);
  assert.equal(draft.stepCount, 0);
  verifyDocument(folder, draft);
  assert.match(draft.markdown, /本轮读取记录[\s\S]*input\.txt/);
  assert.doesNotMatch(draft.markdown, /read-only evidence content/);
  send('补充每个模块的明细');
  const pending = (await wait('waiting')).pending[0];
  assert.ok(pending.planDocument);
  assert.equal(pending.risk, 'plan');
  assert.doesNotMatch(pending.planDocument.markdown, /input\.txt/);
  answer(pending, false);
  const stopped = await wait('idle');
  assert.equal(stopped.session.workMode, 'plan');
  assert.ok(inputs.every(body => !body.tools.some(t => t.function.name === 'write')));
  const records = readHistory(chat.file!, folder, workspace).filter(m => m.planDocument);
  assert.deepEqual(records.map(m => m.planDocument), [draft, pending.planDocument]);
  assert.equal(records.at(-1)?.outcome, 'rejected');
  assert.deepEqual(readdirSync(workspace), ['input.txt']);
  assert.equal(readFileSync(join(workspace, 'input.txt'), 'utf8'), 'read-only evidence content');
});
