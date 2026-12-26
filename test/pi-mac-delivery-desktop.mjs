import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolText } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'mac-delivery');
mkdirSync(out, { recursive: true });
const build = JSON.parse(readFileSync(join(repo, 'dist-pi', 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256: build.sourceSha256, checks: [], screenshots: [], externalDelivery: false };
const modelAck = '这条模型过程回复不得出现在主对话';
const preview = 'R4 完整模拟预览正文';
const reviewGate = deferred();
const subjects = { normal: 'R4 单次模拟交付', draft: 'R4 纯本地草稿', unknown: 'R4 模拟收件失败' };
const markers = { normal: '场景甲', draft: '场景乙', unknown: '场景丙' };
const address = 'reader@friend.invalid';
const endpoint = await fixture((request, index) => {
  const input = lastUser(request);
  const scenario = Object.keys(markers).find(key => input.includes(markers[key]));
  assert.ok(scenario, '意外的模型请求');
  const last = request.messages.at(-1);
  if (last.role !== 'tool') return tool('local_delivery_draft', {
    recipient: address, subject: subjects[scenario], body: preview,
  }, `call_local_draft_${index}`);
  if (scenario === 'draft' || last.tool_call_id.startsWith('call_local_review_')) return modelAck;
  const draft = JSON.parse(toolText(request).at(-1));
  return {
    ...tool('local_delivery_review', { draftId: draft.draftId, version: draft.version }, `call_local_review_${index}`),
    ...(scenario === 'normal' && { hold: reviewGate.promise }),
  };
});
const client = await isolatedApp(endpoint, undefined, { hidden: true });
let page;
let ownerId;
let stage = '启动隔离应用';

function dbRead(callback) {
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=3000');
    return callback(db);
  } finally {
    db.close();
  }
}
const button = (name) => page.getByRole('button', { name, exact: typeof name === 'string' }).filter({ visible: true }).first();
const view = () => page.evaluate(id => window.friendPi.view(id), ownerId);
const decide = (op, args = {}) => page.evaluate(query => window.friendPi.personalTasks(query), { ownerId, op, ...args });
const act = args => page.evaluate(query => window.friendPi.act(query), args);
const reports = async text => (await view()).messages.filter(message => message.role === 'assistant' && message.text.includes(text));
const inbox = () => dbRead(db => db.prepare('SELECT id,ownerId,version,content FROM mac_simulated_inbox').all());

async function inspect(label, fn) {
  stage = label;
  await fn();
  proof.checks.push(label);
}

async function start() {
  ({ page } = await client.launch());
  await page.setViewportSize({ width: 1180, height: 840 });
  const current = await page.evaluate(async () => (await window.friendPi.snapshot()).assistantId);
  if (!current) await button(/^Personal Agent/).click();
  const found = await eventually(() => page.evaluate(async () => (await window.friendPi.snapshot()).assistantId), '个人助理未创建');
  if (ownerId) assert.equal(found, ownerId);
  ownerId = found;
}

async function capture(name) {
  await page.screenshot({ path: join(out, `${name}.png`), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(`${name}.png`);
}

async function matter(title) {
  await act({ type: 'createMatter', id: ownerId, requestId: randomUUID(), title, goal: '仅验证本地演练。', projects: [], files: [], dispatch: false });
  const list = await decide('list');
  return list.items.find(row => row.title === title).id;
}

async function submit(scenario, itemId) {
  const intent = scenario === 'draft' ? '只保存本地草稿，收件地址' : '预览并交给模拟收件箱，地址';
  await act({ type: 'send', id: ownerId, requestId: randomUUID(), matterId: itemId, text: `${markers[scenario]}。请${intent} ${address}。` });
}

async function singleCard() {
  return eventually(async () => {
    const result = await decide('decisions');
    return result.decisions.length === 1 ? result.decisions[0] : undefined;
  }, '缺少一条确定的模拟投递决定');
}

try {
  await start();
  const itemId = await matter(subjects.normal);
  let oldCard;
  await inspect('Work 保留输入，准备和待处理阶段无主动聊天或真实发送', async () => {
    await submit('normal', itemId);
    await endpoint.waitFor(request => lastUser(request).includes(markers.normal) && request.messages.at(-1).role === 'tool', '未实际保存本地草稿');
    await button('Work Agent').click();
    const editor = page.getByRole('textbox', { name: '输入消息', exact: true }).filter({ visible: true }).first();
    await editor.fill('独立 Work 草稿');
    await editor.focus();
    reviewGate.resolve();
    oldCard = await singleCard();
    assert.equal(oldCard.matterId, itemId);
    assert.ok(oldCard.detail.includes(preview));
    assert.equal((await decide('decisionCount')).count, 1);
    assert.equal(await editor.inputValue(), '独立 Work 草稿');
    assert.equal(await editor.evaluate(node => document.activeElement === node), true);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.getByText(preview, { exact: false }).count(), 0);
    assert.equal(await page.getByText(subjects.normal, { exact: false }).count(), 0);
    assert.equal((await reports(modelAck)).length, 0);
    assert.equal((await reports(subjects.normal)).length, 0);
    assert.equal(inbox().length, 0);
    await button(/Personal Agent.*待我处理 1/).waitFor();
    await capture('01-work-only-count');
  });

  let reportId;
  await inspect('重启恢复同一事项的预览审批，面板决定产生准确收件回执', async () => {
    await client.closeWindow();
    await start();
    const card = await singleCard();
    assert.equal(card.matterId, oldCard.matterId);
    assert.equal(card.detail, oldCard.detail);
    assert.equal(inbox().length, 0);
    await button(/Personal Agent.*待我处理 1/).click();
    const pending = page.getByRole('region', { name: '待我处理 1', exact: true });
    await pending.getByText(preview, { exact: false }).waitFor();
    await capture('02-panel-preview');
    await pending.getByRole('radio', { name: /投递到模拟收件箱/ }).check();
    await pending.getByRole('button', { name: '提交决定', exact: true }).click();
    await eventually(async () => (await decide('decisionCount')).count === 0, '决定未结清');
    const [message] = await eventually(async () => {
      const rows = await reports(subjects.normal);
      return rows.length ? rows : undefined;
    }, '缺少持久终报');
    reportId = message.id;
    const [receipt] = inbox();
    assert.equal(inbox().length, 1);
    assert.equal(receipt.ownerId, ownerId);
    assert.deepEqual(JSON.parse(receipt.content), { recipient: address, subject: subjects.normal, body: preview });
    assert.ok(message.text.includes(receipt.id));
    assert.equal((await reports(modelAck)).length, 0);
    const detail = await decide('detail', { itemId });
    assert.equal(detail.item.phase, 'done');
    assert.equal(detail.item.executionCount, 0);
    const activity = detail.activities.find(activity => activity.state === 'sent');
    assert.equal(activity.reportId, reportId);
    assert.equal(activity.local.version, receipt.version);
    assert.equal(activity.local.receipt.id, receipt.id);
    await button(new RegExp('查看任务详情.*' + subjects.normal)).click();
    const history = page.getByRole('region', { name: '电脑操作与本地代办', exact: true });
    await history.getByText(/仅限本机，未对外发送/).waitFor();
    await history.getByText(new RegExp(receipt.id)).waitFor();
    await history.getByText(/查看草稿全文/).click();
    await history.getByText(preview, { exact: true }).waitFor();
    await history.getByRole('button', { name: '查看回执', exact: true }).click();
    await page.getByText('模拟收件箱已收到草稿，已核对收件记录。', { exact: true }).waitFor();
    assert.equal(await page.locator('#msg-' + reportId).count(), 1);
    await capture('03-verified-inbox');
  });

  await inspect('运行中回执被替换，刷新恢复唯一只读核对卡，原记录恢复后仅核对一次', async () => {
    const [original] = inbox();
    const replace = content => dbRead(db => db.prepare('UPDATE mac_simulated_inbox SET content=? WHERE id=?')
      .run(content, original.id));
    replace('fixture: replaced receipt');
    assert.equal((await decide('decisionCount')).count, 1);
    const card = await singleCard();
    assert.equal(card.state, 'uncertain');
    assert.deepEqual(card.choices, []);
    const detail = await decide('detail', { itemId });
    assert.equal(detail.item.phase, 'active');
    assert.equal(detail.activities[0].state, 'unknown');
    assert.equal(detail.activities[0].local.receipt, undefined);
    assert.equal((await singleCard()).token, card.token);
    assert.equal((await reports(subjects.normal)).length, 0);
    const ticket = { decisionId: card.id, token: card.token };
    await assert.rejects(decide('resolveDecision', { ...ticket, response: { kind: 'choice', choiceId: 'deliver' } }));
    assert.equal((await decide('checkDecision', ticket)).status, 'uncertain');
    assert.equal(inbox()[0].content, 'fixture: replaced receipt');
    replace(original.content);
    assert.equal((await decide('checkDecision', ticket)).status, 'resolved');
    assert.equal((await decide('decisionCount')).count, 0);
    assert.deepEqual(inbox(), [original]);
    assert.deepEqual((await reports(subjects.normal)).map(message => message.id), [reportId]);
  });

  await inspect('已送达重启后仍只有同一回执和同一份终报，旧卡无效', async () => {
    await client.closeWindow();
    await start();
    assert.equal((await decide('decisionCount')).count, 0);
    await assert.rejects(decide('resolveDecision', { decisionId: oldCard.id, token: oldCard.token, response: { kind: 'choice', choiceId: 'deliver' } }));
    assert.equal(inbox().length, 1);
    assert.deepEqual((await reports(subjects.normal)).map(message => message.id), [reportId]);
  });

  await inspect('纯本地草稿直接交付一次，不进入待处理或模拟收件箱', async () => {
    await submit('draft', await matter(subjects.draft));
    await eventually(async () => (await reports(subjects.draft)).length === 1, '纯草稿没有交付');
    assert.equal((await decide('decisionCount')).count, 0);
    assert.equal(inbox().length, 1);
    assert.equal((await reports(modelAck)).length, 0);
  });

  await inspect('本地模拟失败保留结果不明，旧决定不可盲目重发', async () => {
    dbRead(db => db.exec(`CREATE TRIGGER r4_fixture_offline BEFORE INSERT ON mac_simulated_inbox
      BEGIN SELECT RAISE(ABORT,'fixture no receipt'); END`));
    const unknown = await matter(subjects.unknown);
    await submit('unknown', unknown);
    const card = await singleCard();
    const request = { decisionId: card.id, token: card.token };
    const result = await decide('resolveDecision', { ...request, response: { kind: 'choice', choiceId: 'deliver' } });
    assert.equal(result.status, 'uncertain');
    assert.equal((await decide('checkDecision', request)).status, 'uncertain');
    assert.equal(inbox().length, 1);
    assert.equal((await reports(subjects.unknown)).length, 0);
    await client.closeWindow();
    dbRead(db => db.exec('DROP TRIGGER r4_fixture_offline'));
    await start();
    assert.equal(dbRead(db => db.prepare('SELECT state FROM mac_delivery_drafts WHERE matterId=?').get(unknown)).state, 'unknown');
    const restored = await singleCard();
    assert.equal(restored.state, 'uncertain');
    assert.deepEqual(restored.choices, []);
    assert.equal(restored.canStopChecking, true);
    assert.equal(inbox().length, 1);
    assert.equal((await reports(subjects.unknown)).length, 0);
    await assert.rejects(decide('stopDecisionCheck', request));
    await button(/Personal Agent.*待我处理 1/).click();
    const pending = page.getByRole('region', { name: '待我处理 1', exact: true });
    await pending.getByRole('button', { name: '核对结果', exact: true }).waitFor();
    assert.equal(await pending.getByRole('radio').count(), 0);
    await pending.getByRole('button', { name: '结束等待', exact: true }).click();
    await eventually(async () => (await decide('decisionCount')).count === 0, '结束等待后仍有旧决定');
    const closed = await decide('detail', { itemId: unknown });
    assert.equal(closed.item.phase, 'closed');
    assert.equal(closed.activities[0].state, 'unchecked');
    assert.equal(closed.activities[0].local.receipt, undefined);
    const endings = await reports(subjects.unknown);
    assert.equal(endings.length, 1);
    assert.match(endings[0].text, /结果仍不明/);
    assert.equal(inbox().length, 1);
  });

  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  proof.passed = true;
} catch (error) {
  proof.failedAt = stage;
  proof.error = String(error?.stack ?? error);
  if (page && !page.isClosed()) await capture('failure').catch(() => {});
  throw error;
} finally {
  reviewGate.resolve();
  await client.close();
  await endpoint.close();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify(proof));
}
