// Electron acceptance for remembered text memory: remember tool → async organizer → accepted → recall → edit → restart.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  textOf,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'note-workflow');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const sourceSha256 = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256;

const TEXT_MEMORY_PREFIX = '你是 Friend 本机文本记忆整理助手';
const TOPIC = '方案讨论偏好';
const PREF_MARK = 'PREF-7319';
const PREF_TEXT = `以后和我讨论方案时，先给结论再列步骤，语气简洁。${PREF_MARK}`;
const PREF_REPLY = '明白，后续会按先结论、再步骤的方式回复。';
const CANDIDATE_TEXT = PREF_TEXT;
const EDIT_MARK = 'EDIT-8842';
const EDITED_TEXT = `方案讨论偏好：先给结论，再列关键步骤，并提示主要风险。${EDIT_MARK}`;
const CANCEL_TEXT = '取消编辑不应保存的内容。';
const NEG_MARK = 'NEG-5521';
const NEG_TEXT = `帮我翻译记住这句话：Good morning. ${NEG_MARK}`;
const NEG_REPLY = '这句英文的意思是“早上好”。';
const SAVE_MARK = 'SAVE-REJECT-6633';
const SAVE_TEXT = `不应通过 save 新增的记忆。${SAVE_MARK}`;
const RECALL_A = '按我平时的方案讨论偏好来安排流程。RECALL-A-101';
const RECALL_B = '继续按我的方案讨论偏好给出建议。RECALL-B-202';
const RECALL_C = '重启后仍按我的方案讨论偏好回答。RECALL-C-303';

const proof = { sourceSha256, passed: false, checks: [], errors: [], screenshots: [] };
const check = (text) => proof.checks.push(text);

const systemOf = (body) => {
  const system = (body.messages ?? [])
    .filter((item) => item.role === 'system')
    .map(textOf)
    .join('\n');
  return system || (typeof body.system === 'string' ? body.system : '');
};
const isOrganizer = (body) =>
  systemOf(body).trimStart().startsWith(TEXT_MEMORY_PREFIX) ||
  (body.messages ?? []).some((item) => textOf(item).trimStart().startsWith(TEXT_MEMORY_PREFIX));
const payloadOf = (body) => {
  try {
    return JSON.parse(lastUser(body));
  } catch {
    return null;
  }
};

const organizerRequests = [];
const server = await fixture((body) => {
  if (isOrganizer(body)) {
    organizerRequests.push(body);
    const payload = payloadOf(body);
    const turns = Array.isArray(payload?.turns) ? payload.turns : [];
    const userTurn = turns.find(
      (turn) => turn.role === 'user' && typeof turn.text === 'string' && turn.text.includes(PREF_MARK),
    );
    if (!userTurn) return JSON.stringify({ notes: [] });
    return JSON.stringify({
      notes: [
        {
          topic: TOPIC,
          kind: 'preference',
          text: CANDIDATE_TEXT,
          entryIds: [userTurn.entryId],
          scope: 'global',
        },
      ],
    });
  }
  const user = lastUser(body);
  if (user.includes(PREF_MARK)) {
    if (body.messages.at(-1)?.role === 'tool') return PREF_REPLY;
    return tool('remember', {}, 'remember_pref');
  }
  if (user.includes(NEG_MARK)) return NEG_REPLY;
  if (user.includes(RECALL_A)) return '已按偏好安排。';
  if (user.includes(RECALL_B)) return '已按修改后的偏好建议。';
  if (user.includes(RECALL_C)) return '重启后仍按偏好回复。';
  return '普通回复。';
});

const client = await isolatedApp(server, exe);
let page;

const shot = async (name) => {
  await page.evaluate(() => document.fonts.ready).catch(() => {});
  const file = join(out, name + '.png');
  await page.screenshot({ path: file, animations: 'disabled', scale: 'css' });
  proof.screenshots.push(file);
};
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const textMemory = async (action) => {
  const result = await page.evaluate((action) => window.friendPi.textMemory(action), action);
  assert.ok(result && Array.isArray(result.notes), 'textMemory 必须返回 notes：' + action.op);
  return result;
};
const list = () => textMemory({ op: 'list' });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const button = (name) => page.getByRole('button', { name, exact: true });

const launch = async () => {
  const open = await client.launch();
  page = open.page;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
};

const openPersonalization = async () => {
  const navigation = page.getByRole('navigation', { name: '设置导航' });
  if (!(await navigation.isVisible().catch(() => false))) await page.keyboard.press('Meta+,');
  await navigation.getByRole('button', { name: '个性化', exact: true }).click();
  await page.getByRole('heading', { name: '个性化', exact: true }).first().waitFor();
};

const leaveSettings = async () => {
  const back = button('返回会话');
  if (await back.isVisible().catch(() => false)) await back.click();
  await input().waitFor();
};

const freshSession = async () => {
  const before = new Set((await state()).sessions.map((session) => session.id));
  await page.keyboard.press('Meta+n');
  const fresh = await eventually(async () => {
    const snap = await state();
    return snap.sessions.find((session) => !before.has(session.id));
  }, '新会话未建立');
  await page.locator('[data-visible-session="' + fresh.id + '"]').waitFor();
  await input().waitFor();
  return fresh.id;
};

const send = async (text) => {
  const box = input();
  await box.fill(text);
  await box.press('Enter');
};

const waitReply = (id, text) =>
  eventually(
    async () => {
      try {
        return JSON.stringify(await view(id)).includes(text);
      } catch {
        return false;
      }
    },
    '等待回复超时：' + text,
    20_000,
  );

const waitIdle = (id) =>
  eventually(
    async () => (await state()).sessions.find((session) => session.id === id)?.status === 'idle',
    '会话未回到空闲',
    20_000,
  );

const sendInNewChat = async (text, marker, reply) => {
  const id = await freshSession();
  await send(text);
  const request = await server.waitFor(
    (body) => !isOrganizer(body) && lastUser(body).includes(marker),
    '未收到普通模型请求：' + marker,
  );
  await waitReply(id, reply);
  await waitIdle(id);
  return request;
};

let note;
let editButton;

try {
  await launch();
  check('启动隔离 Electron 与本地 SSE 模型，无外部服务');
  assert.equal((await list()).notes.length, 0, '初始文本记忆应为空');

  // 1. Preference expressed without 记住/记忆; ordinary chat calls remember, then replies briefly.
  const sidA = await freshSession();
  await send(PREF_TEXT);
  const prefReq = await server.waitFor(
    (body) => !isOrganizer(body) && lastUser(body).includes(PREF_MARK),
    '未收到偏好普通模型请求',
  );
  assert.ok(toolNames(prefReq.body).includes('remember'), '普通会话模型工具缺少 remember');
  await waitReply(sidA, PREF_REPLY);
  await waitIdle(sidA);
  const viewA = await view(sidA);
  const userMsg = viewA.messages.find((m) => m.role === 'user' && m.text.includes(PREF_MARK));
  assert.ok(userMsg, '真实问答缺少可见用户消息');
  await shot('01-remember-chat');
  check('普通会话模型收到无参数 remember 工具并真实调用，随后返回简短说明');

  // 2. remember only queues; a new independent organizer request has the right system prefix and payload.
  const organizer = await server.waitFor(
    (body) => isOrganizer(body) && lastUser(body).includes(PREF_MARK),
    '未收到文字记忆整理请求',
    20_000,
  );
  assert.ok(systemOf(organizer.body).trimStart().startsWith(TEXT_MEMORY_PREFIX), '整理请求 system 前缀不符');
  assert.equal(organizer.body.tools?.length ?? 0, 0, '整理请求不得提供工具');
  const payload = payloadOf(organizer.body);
  assert.ok(
    payload && Array.isArray(payload.turns) && Array.isArray(payload.existing),
    '整理输入必须含 turns 和 existing',
  );
  const userTurn = payload.turns.find(
    (turn) => turn.role === 'user' && typeof turn.text === 'string' && turn.text.includes(PREF_MARK),
  );
  assert.ok(userTurn, '整理请求未包含用户原话');
  assert.equal(userTurn.text.trim(), PREF_TEXT, '整理请求用户原话不一致');
  assert.ok(typeof userTurn.entryId === 'string' && userTurn.entryId.length > 0, '用户 entryId 无效');
  const realIds = new Set(
    viewA.messages.flatMap((m) =>
      ['id', 'entryId', 'entryKey'].map((key) => m[key]).filter((value) => typeof value === 'string'),
    ),
  );
  const viewJson = JSON.stringify(viewA);
  assert.ok(
    realIds.has(userTurn.entryId) || viewJson.includes(userTurn.entryId),
    'user entryId 非真实会话 id',
  );
  check('整理请求为独立后台调用，system 前缀正确，user JSON 含 turns/existing、原话与真实 user entryId');

  // 3. Fixture JSON notes become accepted entries with original evidence.
  note = await eventually(
    async () => {
      const result = await list();
      return result.notes.find((item) => item.text === CANDIDATE_TEXT);
    },
    '整理后未生成已接受记忆',
    20_000,
  );
  assert.equal(note.topic, TOPIC);
  assert.equal(note.state, 'accepted', '整理后的记忆状态应为 accepted');
  assert.ok(typeof note.id === 'string' && note.id.length > 0, '记忆缺少 id');
  assert.ok(typeof note.version === 'number', '记忆缺少 version');
  assert.ok(Array.isArray(note.evidence) && note.evidence.length > 0, '记忆缺少来源证据');
  const evidence = note.evidence.find((item) => item.sid === sidA && item.entryId === userTurn.entryId);
  assert.ok(evidence, '来源证据缺少真实 sid/entryId');
  assert.ok(evidence.text.includes(PREF_MARK), '来源证据文本不是用户原话');
  check('fixture 返回合法 JSON notes 后直接生成 state:accepted 记忆并保留原始条目证据');

  // 4. save cannot add new memories.
  const beforeSave = await list();
  let saveRejected = false;
  try {
    const saved = await page.evaluate((action) => window.friendPi.textMemory(action), {
      op: 'save',
      topic: '新增',
      kind: 'fact',
      text: SAVE_TEXT,
      scope: 'global',
      state: 'accepted',
    });
    saveRejected = !(
      saved &&
      Array.isArray(saved.notes) &&
      saved.notes.some((item) => item.text === SAVE_TEXT)
    );
  } catch {
    saveRejected = true;
  }
  assert.ok(saveRejected, 'textMemory save 不得新增记忆');
  const afterSave = await list();
  assert.equal(
    afterSave.notes.some((item) => item.text === SAVE_TEXT),
    false,
    'save 新增内容进入了记忆列表',
  );
  assert.deepEqual(
    afterSave.notes.map((item) => item.id).sort(),
    beforeSave.notes.map((item) => item.id).sort(),
    'save 新增改变了记忆列表',
  );
  check('textMemory 拒绝 save 新增，仅支持 list/edit');

  // 5. "帮我翻译记住这句话" without remember tool call must not trigger extraction.
  const organizerCount = organizerRequests.length;
  const negId = await freshSession();
  await send(NEG_TEXT);
  await server.waitFor(
    (body) => !isOrganizer(body) && lastUser(body).includes(NEG_MARK),
    '未收到否定场景模型请求',
  );
  await waitReply(negId, NEG_REPLY);
  await waitIdle(negId);
  await new Promise((done) => setTimeout(done, 1200));
  assert.equal(organizerRequests.length, organizerCount, '模型未调用 remember 时却触发提前整理');
  assert.equal(
    organizerRequests.some((body) => lastUser(body).includes(NEG_MARK)),
    false,
    '否定场景文本触发了整理',
  );
  assert.equal(
    (await view(negId)).messages.some((m) => m.role === 'tool'),
    false,
    '不应出现工具消息',
  );
  assert.equal(
    (await list()).notes.some((item) => item.text.includes(NEG_MARK)),
    false,
    '翻译语句被误存为记忆',
  );
  check('用户说“帮我翻译记住这句话”而模型不调用 remember 时不触发提前整理');

  // 6. Second ordinary session auto-recalls the received preference.
  const recallReq = await sendInNewChat(RECALL_A, RECALL_A, '已按偏好安排。');
  const recallBody = JSON.stringify(recallReq.body.messages);
  assert.ok(recallBody.includes(CANDIDATE_TEXT), '第二会话未自动召回已接受偏好');
  await shot('02-recalled');
  check('收到的偏好在第二个会话自动召回');

  // 7. Settings → 个性化 memory section: article rows, edit via aria-label, save / cancel.
  await openPersonalization();
  const section = page.locator('section.memory-settings');
  await section.waitFor();
  await section.getByRole('heading', { name: '记忆', exact: true }).waitFor();
  const editLabel = `编辑记忆 ${TOPIC}`;
  const row = section.locator('article.memory-row').filter({ hasText: TOPIC }).first();
  await row.waitFor();
  assert.equal(
    await page.getByRole('switch', { name: '使用记忆', exact: true }).count(),
    0,
    '不应存在旧式使用记忆开关',
  );
  assert.equal(
    await page.getByRole('switch', { name: '自动整理此会话', exact: true }).count(),
    0,
    '不应存在旧式自动整理开关',
  );
  assert.equal(await page.locator('.text-notes-card').count(), 0, '不应存在旧式待确认卡片');
  assert.equal(await page.locator('.text-notes-auto').count(), 0, '不应存在旧式自动整理控件');
  await row.scrollIntoViewIfNeeded();
  editButton = row.getByRole('button', { name: editLabel, exact: true });
  await editButton.waitFor();
  await editButton.click();
  const editor = row.getByRole('textbox', { name: '记忆内容', exact: true });
  await editor.waitFor();
  assert.equal(await editor.inputValue(), CANDIDATE_TEXT, '编辑框未回显当前记忆内容');
  await editor.fill(EDITED_TEXT);
  await shot('03-settings-edit');
  await row.getByRole('button', { name: '保存', exact: true }).click();
  const edited = await eventually(async () => {
    const found = (await list()).notes.find((item) => item.id === note.id);
    return found && found.text === EDITED_TEXT ? found : undefined;
  }, '界面保存修改未生效');
  assert.ok(edited.version > note.version, '编辑后 version 应递增');
  assert.equal(edited.state, 'accepted', '编辑后状态应保持 accepted');
  assert.equal(
    (await list()).notes.some((item) => item.text === CANDIDATE_TEXT),
    false,
    '旧值仍存在于列表',
  );
  await eventually(async () => (await row.innerText()).includes(EDIT_MARK), '界面未回显修改后的记忆');
  await eventually(async () => !(await editor.isVisible().catch(() => false)), '保存后编辑框未关闭');

  await editButton.click();
  const editor2 = row.getByRole('textbox', { name: '记忆内容', exact: true });
  await editor2.waitFor();
  assert.equal(await editor2.inputValue(), EDITED_TEXT, '再次编辑未回显新值');
  await editor2.fill(CANCEL_TEXT);
  await row.getByRole('button', { name: '取消', exact: true }).click();
  await eventually(async () => {
    const found = (await list()).notes.find((item) => item.id === note.id);
    return found && found.text === EDITED_TEXT;
  }, '取消编辑改变了已保存记忆');
  assert.equal(
    (await list()).notes.some((item) => item.text === CANCEL_TEXT),
    false,
    '取消内容被保存',
  );
  await eventually(async () => !(await editor2.isVisible().catch(() => false)), '取消后编辑框未关闭');
  note = (await list()).notes.find((item) => item.id === note.id);
  await shot('04-settings-edited');
  await leaveSettings();
  check(
    '个性化记忆区展示 section.memory-settings / h2 记忆 / article.memory-row，按 aria-label 编辑并保存/取消',
  );

  // 8. Edited value is recalled; the old value is no longer recalled.
  const afterEditReq = await sendInNewChat(RECALL_B, RECALL_B, '已按修改后的偏好建议。');
  const afterEditBody = JSON.stringify(afterEditReq.body.messages);
  assert.ok(afterEditBody.includes(EDITED_TEXT), '修改后的完整偏好未注入');
  assert.equal(afterEditBody.includes(PREF_MARK), false, '已修改的旧偏好仍被召回');
  await shot('05-recall-after-edit');
  check('修改后的新值被召回，旧值不再召回');

  // 9. Restart persists the edited memory and recall behavior.
  await client.closeWindow();
  await launch();
  const restarted = await list();
  const persisted = restarted.notes.find((item) => item.id === note.id);
  assert.ok(persisted, '重启后记忆丢失');
  assert.equal(persisted.text, EDITED_TEXT, '重启后未保留修改后的内容');
  assert.equal(persisted.state, 'accepted', '重启后状态应为 accepted');
  assert.equal(
    restarted.notes.some((item) => item.text === CANDIDATE_TEXT),
    false,
    '重启后旧值复活',
  );
  const restartReq = await sendInNewChat(RECALL_C, RECALL_C, '重启后仍按偏好回复。');
  const restartBody = JSON.stringify(restartReq.body.messages);
  assert.ok(restartBody.includes(EDITED_TEXT), '重启后修改后的偏好未召回');
  assert.equal(restartBody.includes(PREF_MARK), false, '重启后旧偏好仍被召回');
  await shot('06-restarted');
  check('重启后记忆、修改内容与召回行为持久化');

  assert.deepEqual(proof.errors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  proof.passed = true;
  console.log('PASS note workflow remember / organizer / accepted / edit / recall / restart');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.message : String(error));
  if (page) await shot('failed').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
