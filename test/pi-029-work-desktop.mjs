// After the shared build, run with no arguments or select W04, W01, W01b, W07.
// Hidden Electron uses real Friend sessions, UI, Pi tools and policy, with loopback SSE and local stdio.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  eventually, fixture, isolatedApp, lastUser, model, repo, tool, toolNames, toolText, userTexts,
} from './pi-desktop-fixture.mjs';

const cases = { W04: childChat, W01: planApproval, W01b: revisePlan, W07: commentApproval };
const selected = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(cases);
assert.ok(selected.every(key => Object.hasOwn(cases, key)));
assert.ok(!process.env.FRIEND_TEST_CANDIDATE, 'Run against the development build in this tree only');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'),
  'work-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid);
mkdirSync(out, { recursive: true });
const manifest = join(repo, 'dist-pi/build-info.json');
const build = JSON.parse(readFileSync(manifest, 'utf8'));
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function assertBuild() {
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), build, 'Build changed during test');
  for (const [name, digest] of Object.entries(build.files))
    assert.equal(hash(join(repo, 'dist-pi', name)), digest, name);
}
const report = {
  source: build.sourceSha256, manifest: hash(manifest), test: hash(import.meta.filename),
  fixture: hash(join(repo, 'test/pi-desktop-fixture.mjs')),
  plugin: hash(join(repo, 'test/pi-029-work-comment.mjs')),
  isolated: true, packaged: false, model: 'loopback SSE', mcp: 'local stdio', cases: {},
};
console.log(out);
const parent = '请派一个独立子任务核对报名接口，等它完成，再告诉我结论。';
const child = '核对报名接口的最后一个名额。';
const childTitle = '接口分析';
const follow = '请再给我一次核对编号。';
const parentReply = '子任务已完成报名接口核对。';
const childReply = '核对完成，编号 CEDAR_3921。';
const followReply = '复核编号 BIRCH_5083。';
const revisePrompt = '先提一版报名接口修复计划，等我修改。';
const requirement = '只补并发测试。';
const initialDraft = '保留已有的边界条件。';
const planPrompt = '整理报名接口的修复计划。';
const plan = {
  title: '修复报名上限', summary: '防止重复占用最后一个名额，并补充并发测试。',
  scope: '只修改报名接口和相关测试。', publication: '不发布，也不发送通知。',
  approach: '在同一事务内检查余量并写入记录。',
  steps: ['检查剩余名额。', '增加并发测试。'].map((text, i) => ({ id: 's' + i, text, status: 'pending' })),
  verification: '仅剩一个名额时，两人同时报名只能有一人成功。', risks: '如结果异常，停止改动。',
};
const file = 'registration.txt';
const commentPrompt = '请准备报名问题的评论，提交前等我确认。';
const comment = { owner: 'acme', repo: 'BookClub', issue_number: 128, body: '并发报名测试未通过，正在排查。' };
let page, client, endpoint, proof;
function mock(body) {
  const request = lastUser(body);
  const last = body.messages.at(-1);
  const call = last.role === 'tool' ? last.tool_call_id : undefined;
  const receipt = toolText(body).at(-1);
  if (request === parent) {
    if (!call) return tool('spawn_agent', { title: childTitle, prompt: child }, 'spawn_child');
    if (call === 'spawn_child') {
      proof.childId = JSON.parse(receipt).id;
      assert.ok(proof.childId);
      return tool('wait_agent', { id: proof.childId, timeoutMs: 30000 }, 'wait_child');
    }
    assert.equal(call, 'wait_child');
    assert.equal(JSON.parse(receipt).id, proof.childId);
    assert.match(JSON.parse(receipt).summary, /CEDAR_3921/);
    return parentReply;
  }
  if (request === child || request === follow) {
    assert.deepEqual(userTexts(body), request === child ? [child] : [child, follow]);
    return request === child ? childReply : followReply;
  }
  if (request === revisePrompt || request.endsWith(requirement)) {
    assert.ok(!toolNames(body).includes('write'));
    const first = request === revisePrompt;
    if (!call) return tool('confirm_plan', first ? plan : {
      ...plan, title: '只补并发测试', scope: requirement, steps: plan.steps.slice(-1),
    }, first ? 'first' : 'second');
    assert.equal(call, first ? 'first' : 'second');
    assert.match(receipt, /拒绝|rejected/);
    return first ? '原计划已退回。' : '修改版已拒绝。';
  }
  if (request === planPrompt) {
    if (!call) {
      assert.ok(toolNames(body).includes('confirm_plan'));
      assert.ok(!toolNames(body).some(name => ['write', 'edit', 'run_shell'].includes(name)));
      return tool('confirm_plan', plan, 'review_plan');
    }
    if (call === 'review_plan') {
      assert.equal(JSON.parse(receipt).status, 'approved');
      assert.ok(toolNames(body).includes('write'));
      return tool('write', { path: file, content: '报名接口修复记录' }, 'review_write');
    }
    assert.equal(call, 'review_write');
    assert.match(receipt, /拒绝|rejected/);
    return '已拒绝写入，未创建文件。';
  }
  if (request === commentPrompt) {
    if (!call) return tool('tool_search', { server: 'github', query: '*' }, 'discover_comment');
    if (call === 'discover_comment') {
      assert.match(receipt, /add_issue_comment/);
      return tool('mcp_call', { server: 'github', tool: 'add_issue_comment', arguments: comment }, 'comment');
    }
    assert.equal(call, 'comment');
    assert.match(receipt, /拒绝|rejected/);
    return '评论已取消。';
  }
  throw Error('Unexpected model turn: ' + request);
}
const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
const editor = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = id => page.evaluate(key => window.friendPi.view(key), id);
const mainChat = id => page.locator('.pi-chat-area:not(.pi-side-chat)[data-visible-session="' + id + '"]');
async function shot(name) {
  await page.mouse.move(2, 2);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
}
async function send(text, input = editor()) {
  await input.fill(text);
  await input.press('Enter');
}
async function newChat() {
  const chats = (await snapshot()).sessions.filter(s => s.kind === 'chat');
  assert.equal(chats.length, 1, 'Expected one fresh Work session');
  const chat = chats[0];
  assert.equal(relative(join(client.data, 'workspaces'), chat.workspace), chat.id);
  await mainChat(chat.id).waitFor();
  return chat;
}
async function settled(id, text, scope = mainChat(id)) {
  await scope.locator('.pi-message-assistant').filter({ hasText: text }).last().waitFor({ timeout: 30_000 });
  return eventually(async () => {
    const state = await view(id);
    return state.session.status === 'idle' && !state.pending.length &&
      state.messages.some(m => m.role === 'assistant' && m.text.includes(text)) && state;
  }, 'No persisted response: ' + text);
}

async function childChat() {
  const { id } = await newChat();
  proof.parentId = id;
  await send(parent);
  const start = await settled(id, parentReply);
  const children = async () => (await snapshot()).sessions.filter(s => s.parentId === id).map(s => s.id);
  assert.deepEqual(await children(), [proof.childId]);
  const draft = '保留这条主对话草稿';
  await editor().fill(draft);
  await button('工作台', page.locator('.pi-titlebar')).click();
  await page.locator('.studio-home').waitFor();
  await button('任务详情').click();
  const group = page.locator('.work-detail-sheet > details').filter({ hasText: 'Subagents' });
  await group.waitFor();
  assert.equal(await group.getAttribute('open'), '');
  const target = group.getByRole('button', { name: /接口分析/ });
  await target.waitFor();
  assert.equal((await view(proof.childId)).session.workspace, start.session.workspace);
  assert.equal(await target.locator('.pwb-overview-tree').count(), 0, 'Shared child must have no tree badge');
  await shot('W04-1-list');
  const popups = [];
  page.on('popup', () => popups.push('popup'));
  page.on('dialog', dialog => { popups.push(dialog.type()); void dialog.dismiss(); });
  await page.evaluate(() => {
    window.testDialogs = [];
    const query = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[popover]';
    window.testHiddenControls = new Set();
    function detect() {
      for (const el of document.querySelectorAll(query)) {
        const label = [el.tagName, el.getAttribute('role'), el.getAttribute('aria-label'), el.id].join(' ');
        if (el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length)
          window.testDialogs.push(label);
        else window.testHiddenControls.add(label);
      }
    }
    new MutationObserver(detect).observe(document.body, {
      subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'class', 'style', 'hidden'],
    });
    document.addEventListener('beforetoggle', e => {
      if (e.newState === 'open' && e.target.matches('[popover],dialog')) window.testDialogs.push(e.target.tagName);
    }, true);
  });
  await target.click();
  await group.waitFor({ state: 'hidden' });
  const side = page.locator('.pi-side-chat[data-visible-session="' + proof.childId + '"]');
  await side.locator('.pi-message-assistant').filter({ hasText: childReply }).waitFor();
  const input = side.getByRole('textbox', { name: /侧栏输入消息/ });
  assert.ok(await input.isEditable());
  assert.ok(await mainChat(id).isVisible());
  assert.equal(await page.locator('[role="dialog"]:visible,dialog[open]').count(), 0);
  assert.equal(await button('打开子会话').count(), 0);
  assert.equal(await editor().inputValue(), draft);
  await shot('W04-2-direct-chat');
  await send(follow, input);
  const state = await settled(proof.childId, followReply, side);
  assert.deepEqual(state.messages.filter(m => m.role === 'user').map(m => m.text), [child, follow]);
  assert.deepEqual((await view(id)).messages, start.messages);
  assert.deepEqual(await children(), [proof.childId]);
  assert.equal(endpoint.requests.length, 5);
  proof.hiddenControls = await page.evaluate(() => Array.from(window.testHiddenControls));
  proof.popups = [...popups, ...await page.evaluate(() => window.testDialogs)];
  assert.deepEqual(proof.popups, []);
  await shot('W04-3-followup');
  await button('关闭子任务').click();
  await side.waitFor({ state: 'hidden' });
  await mainChat(id).locator('.pi-delegated-main').filter({ hasText: childTitle }).click();
  await side.locator('.pi-message-assistant').filter({ hasText: followReply }).waitFor();
  assert.deepEqual([...popups, ...await page.evaluate(() => window.testDialogs)], []);
  await shot('W04-3b-from-receipt');
  await button('在主区域打开子任务').click();
  await mainChat(proof.childId).locator('.pi-message-assistant').filter({ hasText: followReply }).waitFor();
  await shot('W04-4-main');
  await page.locator('[data-session-id="' + id + '"] > button').first().click();
  await mainChat(id).waitFor();
  assert.equal(await editor().inputValue(), draft);
  assert.equal(endpoint.requests.length, 5, 'Reopening the child must not repeat a request');
  proof.parentDraftPreserved = true;
  proof.childUserMessages = [child, follow];
}

async function checkApprovalContext(id, request, steps) {
  const chat = mainChat(id);
  const visible = await chat.innerText();
  assert.doesNotMatch(visible, /add_issue_comment|调用 MCP|确认任务计划|confirm_plan|调用扩展工具/);
  const dock = chat.locator('.work-progress-dock');
  assert.equal((await dock.innerText()).trim(), '查看执行记录');
  assert.ok(await button('暂停任务', dock).isEnabled());
  await dock.getByRole('button', { name: /^查看执行记录/ }).click();
  const history = page.getByRole('dialog', { name: '任务进度' });
  await history.waitFor();
  assert.equal(await history.locator('[data-event]').count(), steps);
  await button('关闭执行记录', history).click();
  await history.waitFor({ state: 'detached' });
  assert.equal((await view(id)).pending[0].id, request.id);
  proof.reviewedSteps = steps;
}

async function beginPlan(prompt) {
  const { id, workspace } = await newChat();
  await button('添加附件与工作模式').click();
  await button('规划模式', page.getByRole('group', { name: '添加附件与工作模式', exact: true })).click();
  await eventually(async () => (await view(id)).session.workMode === 'plan', 'Plan mode not selected');
  await send(prompt);
  const card = page.locator('[data-work-plan][data-request-id]');
  const preview = button('查看完整计划', card);
  await preview.waitFor();
  const [request] = (await view(id)).pending;
  assert.equal(request.tool, 'confirm_plan');
  const doc = request.planDocument;
  assert.equal(await preview.getAttribute('data-plan-id'), doc.id);
  assert.equal(await card.getAttribute('data-request-id'), request.id);
  assert.equal(await card.getByRole('button').count(), 1);
  const clean = text => text.replace(/\s/g, '');
  assert.equal(clean(await card.innerText()), clean(plan.title + plan.summary + '查看完整计划'));
  assert.equal(await button('按计划执行').count(), 0);
  return { id, workspace, preview, request, doc };
}

async function planApproval() {
  const { id, workspace, preview, request, doc } = await beginPlan(planPrompt);
  const draft = '别改报名页';
  await editor().fill(draft);
  await shot('W01-1-preview');
  await checkApprovalContext(id, request, 1);
  await preview.click();
  const reader = page.locator('.work-plan-document[data-plan-view="' + doc.id + '"]');
  const actions = reader.locator('footer[data-request-id="' + request.id + '"]');
  await actions.waitFor();
  for (const part of [plan.scope, plan.publication, plan.approach, ...plan.steps.map(s => s.text),
    plan.verification, plan.risks]) assert.ok((await reader.innerText()).includes(part), part);
  assert.deepEqual(await actions.getByRole('button').allTextContents(), ['修改计划', '拒绝', '按计划执行']);
  assert.ok(await actions.evaluate(el => el === el.parentElement.lastElementChild));
  await shot('W01-2-reader');
  await button('查看原文', reader).click();
  assert.equal(await reader.locator('pre').textContent(), doc.markdown);
  await button('返回对话', reader).click();
  await reader.waitFor({ state: 'hidden' });
  assert.equal(await editor().inputValue(), draft);
  assert.equal((await view(id)).pending[0].id, request.id);
  assert.equal(endpoint.requests.length, 1, 'Reading and returning must not start execution');
  assert.equal(existsSync(join(workspace, file)), false);
  await editor().fill('');
  await page.setViewportSize({ width: 900, height: 770 });
  await preview.click();
  await actions.scrollIntoViewIfNeeded();
  await shot('W01-3-narrow-actions');
  await button('按计划执行', actions).click();
  const write = await eventually(async () => (await view(id)).pending.find(p => p.risk === 'write'),
    'Plan acceptance did not yield a separate write approval');
  assert.notEqual(write.id, request.id);
  assert.equal(write.after, '报名接口修复记录');
  assert.equal(existsSync(join(workspace, file)), false);
  const approval = page.locator('[data-write-review][data-request-id="' + write.id + '"]');
  await approval.waitFor({ state: 'attached' });
  await actions.waitFor({ state: 'detached' });
  proof.narrowReturnedAutomatically = !await reader.isVisible();
  await shot('W01-4-after-approval');
  assert.equal(proof.narrowReturnedAutomatically, true, 'Narrow reader obscures the write approval');
  await button('拒绝', approval).waitFor();
  assert.ok((await approval.innerText()).includes(file));
  await shot('W01-5-write');
  await button('拒绝', approval).click();
  const end = await settled(id, '已拒绝写入，未创建文件。');
  assert.equal(end.session.workMode, 'normal');
  proof.tools = end.messages.filter(m => m.role === 'tool').map(m => [m.tool, m.outcome]);
  assert.deepEqual(proof.tools, [['confirm_plan', 'ok'], ['write', 'rejected']]);
  assert.equal(endpoint.requests.length, 3);
  proof.fileCreated = existsSync(join(workspace, file));
  assert.equal(proof.fileCreated, false);
  proof.planId = doc.id;
  await shot('W01-6-denied');
}

async function revisePlan() {
  const { id, workspace, preview, request, doc } = await beginPlan(revisePrompt);
  await editor().fill(initialDraft);
  await preview.click();
  const first = page.locator('[data-plan-view="' + doc.id + '"]');
  await button('修改计划', first).click();
  const amend = first.getByRole('textbox', { name: '修改要求' });
  const submit = button('退回并加入草稿', first);
  assert.ok(await submit.isDisabled());
  await amend.fill(requirement);
  await shot('W01b-1-revise');
  await submit.click();
  await first.waitFor({ state: 'hidden' });
  const rejected = await settled(id, '原计划已退回。');
  assert.equal(rejected.session.workMode, 'plan');
  assert.equal(await editor().inputValue(), initialDraft + '\n请先修改上一版计划，重新提交给我确认，暂不执行。\n' + requirement);
  assert.equal(endpoint.requests.length, 2);
  assert.deepEqual(rejected.messages.filter(m => m.role === 'user').map(m => m.text), [revisePrompt]);
  await shot('W01b-2-draft');
  await editor().press('Enter');
  await preview.waitFor();
  const [next] = (await view(id)).pending;
  assert.notEqual(next.id, request.id);
  assert.notEqual(next.planDocument.id, doc.id);
  const old = page.locator('[data-plan-id="' + doc.id + '"]');
  await old.click();
  await first.waitFor();
  assert.match(await first.innerText(), /未批准.*只读/);
  assert.equal(await first.locator('footer').count(), 0);
  assert.equal(await button('按计划执行').count(), 0);
  assert.equal((await view(id)).pending[0].id, next.id);
  await shot('W01b-3-old-readonly');
  await button('返回对话', first).click();
  await preview.click();
  const second = page.locator('[data-plan-view="' + next.planDocument.id + '"]');
  await second.waitFor();
  assert.ok((await second.innerText()).includes(requirement));
  await button('拒绝', second).click();
  const result = await settled(id, '修改版已拒绝。');
  proof.versions = result.messages.filter(m => m.tool === 'confirm_plan').map(m => [m.planDocument.id, m.outcome]);
  assert.deepEqual(proof.versions, [[doc.id, 'rejected'], [next.planDocument.id, 'rejected']]);
  assert.equal(result.session.workMode, 'plan');
  assert.equal(endpoint.requests.length, 4);
  assert.equal(existsSync(join(workspace, file)), false);
  await shot('W01b-4-rejected');
}

const methods = join(out, 'W07-methods.log');
function seedLocalPlugin() {
  const dir = join(client.data, 'pi-settings', 'resources');
  mkdirSync(dir, { recursive: true });
  const github = { command: process.execPath, args: [join(repo, 'test/pi-029-work-comment.mjs'), methods] };
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { github } }), { mode: 0o600, flag: 'wx' });
}

async function commentApproval() {
  const { id } = await newChat();
  await send(commentPrompt);
  const card = page.locator('[data-work-approval][data-request-id]');
  await card.waitFor();
  const [request] = (await view(id)).pending;
  assert.equal(request.id, await card.getAttribute('data-request-id'));
  assert.equal(request.tool, 'mcp_call');
  assert.equal(request.target, 'github/add_issue_comment');
  assert.deepEqual(JSON.parse(request.detail), comment);
  const text = await card.innerText();
  assert.match(text, /向 github · acme\/BookClub #128 发表评论/i);
  for (const part of [comment.body, 'acme/BookClub #128']) assert.equal(text.split(part).length - 1, 1);
  assert.doesNotMatch(text, /mcp|add_issue_comment|技能|参数|issue_number|body|owner|repo/i);
  assert.deepEqual(await card.getByRole('button').allTextContents(), ['拒绝', '允许这一次']);
  const calls = () => readFileSync(methods, 'utf8').trim().split('\n');
  assert.ok(calls().includes('tools/list'));
  assert.ok(!calls().includes('tools/call'));
  await shot('W07-1-comment');
  await checkApprovalContext(id, request, 2);
  await button('拒绝', card).click();
  const end = await settled(id, '评论已取消。');
  assert.deepEqual(end.messages.filter(m => m.tool === 'mcp_call').map(m => m.outcome), ['rejected']);
  assert.equal(endpoint.requests.length, 3);
  proof.card = text;
  proof.dispatched = calls().filter(m => m === 'tools/call').length;
  assert.equal(proof.dispatched, 0);
  await shot('W07-2-rejected');
}

for (const key of selected) {
  console.log('RUN', key);
  proof = report.cases[key] = { passed: false, errors: [] };
  page = client = endpoint = undefined;
  try {
    assertBuild();
    endpoint = await fixture(mock);
    client = await isolatedApp(endpoint, undefined, { hidden: true, profileName: 'work-029-' + key });
    const settingsDir = join(client.data, 'pi-settings');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, 'preferences.json'), JSON.stringify({ desktop: { startupView: 'last' } }),
      { mode: 0o600, flag: 'wx' });
    if (key === 'W07') seedLocalPlugin();
    ({ page } = await client.launch());
    page.on('pageerror', error => proof.errors.push(error.message));
    await page.setViewportSize({ width: 1410, height: 890 });
    await page.locator('.pi-product-mode[data-selected="work"]').waitFor();
    await editor().waitFor();
    const { settings } = await snapshot();
    assert.ok(settings.profiles.some(p => p.active && p.model === model));
    assert.equal(settings.permission, 'ask');
    await cases[key]();
    assert.deepEqual(endpoint.errors, []);
    assert.deepEqual(endpoint.blocked, []);
    assert.deepEqual(proof.errors, []);
    assertBuild();
    proof.passed = true;
    console.log('PASS', key);
  } catch (error) {
    proof.failure = String(error.stack ?? error);
    if (page && !page.isClosed()) {
      await shot(key + '-failure').catch(() => {});
      proof.ui = (await page.locator('body').innerText().catch(() => '')).slice(0, 2500);
    }
    console.error('FAIL', key, proof.failure, endpoint?.errors);
    process.exitCode = 1;
  } finally {
    await client?.close();
    await endpoint?.close();
    if (key === 'W07' && existsSync(methods)) {
      proof.dispatched = readFileSync(methods, 'utf8').split('\n').filter(m => m === 'tools/call').length;
      if (proof.dispatched) {
        proof.passed = false;
        proof.errors.push('The MCP double received a dispatch despite rejection');
        process.exitCode = 1;
      }
    }
    proof.requests = endpoint?.requests.length;
    proof.modelErrors = endpoint?.errors;
    proof.blocked = endpoint?.blocked;
    writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
