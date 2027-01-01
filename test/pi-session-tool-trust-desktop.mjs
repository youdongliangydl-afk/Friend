// Isolated Electron acceptance for per-session write/edit tool trust.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolText } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'session-tool-trust');
mkdirSync(out, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], screenshots: [], errors: [] };
const check = (text) => proof.checks.push(text);

const FIRST = 'trust-one.txt';
const SECOND = 'trust-two.txt';
const THIRD = 'trust-three.txt';
const FOURTH = 'trust-four.txt';
const FIFTH = 'trust-five.txt';
const VALUE_ONE = Array.from({ length: 96 }, (_, i) => 'TRUST_ONE_7421_' + i).join('\n');
const VALUE_TWO = 'TRUST_TWO_8421';
const VALUE_THREE = 'TRUST_THREE_9421';
const VALUE_FOUR = 'TRUST_FOUR_6421';
const VALUE_FIVE = 'TRUST_FIVE_5421';
const SHELL_MARKER = 'TRUST_SHELL_5186';
const PROMPT_A = 'TRUST-A 请连续写入两个文件，再运行终端命令，最后汇报。';
const PROMPT_B = 'TRUST-B 撤销后请再次写入并汇报。';
const PROMPT_C = 'TRUST-C 新会话请写入并汇报。';
const PROMPT_D = 'TRUST-D 切换项目后请写入并汇报。';
const FINAL_A = 'TRUST-A 已完成：两次写入自动通过，终端经人工批准。';
const FINAL_B = 'TRUST-B 已完成：撤销后写入再次人工批准。';
const FINAL_C = 'TRUST-C 已完成：新会话写入经人工批准。';
const FINAL_D = 'TRUST-D 已完成：切换项目后的写入重新经人工批准。';

// Only the declared tool sequence is served: write -> write -> run_shell -> answer,
// then a write after revocation, then a write in a brand-new chat.
const server = await fixture((body) => {
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  const prompt = lastUser(body);
  if (prompt === PROMPT_A) {
    if (!receipt) return tool('write', { path: FIRST, content: VALUE_ONE }, 'trust_write_one');
    if (receipt === 'trust_write_one') {
      assert.match(toolText(body).at(-1) ?? '', /applied/, '第一次 write 应执行成功');
      return tool('write', { path: SECOND, content: VALUE_TWO }, 'trust_write_two');
    }
    if (receipt === 'trust_write_two') {
      assert.match(toolText(body).at(-1) ?? '', /applied/, '第二次 write 应自动批准并执行成功');
      return tool('run_shell', { command: 'printf ' + SHELL_MARKER, cwd: '.' }, 'trust_shell');
    }
    if (receipt === 'trust_shell') {
      assert.match(toolText(body).at(-1) ?? '', new RegExp(SHELL_MARKER), 'run_shell 应执行成功');
      return FINAL_A;
    }
    throw Error('意外的 TRUST-A 工具回执：' + receipt);
  }
  if (prompt === PROMPT_B) {
    if (!receipt) return tool('write', { path: THIRD, content: VALUE_THREE }, 'trust_write_three');
    if (receipt === 'trust_write_three') {
      assert.match(toolText(body).at(-1) ?? '', /applied/, '撤销后的 write 应人工批准并执行成功');
      return FINAL_B;
    }
    throw Error('意外的 TRUST-B 工具回执：' + receipt);
  }
  if (prompt === PROMPT_C) {
    if (!receipt) return tool('write', { path: FOURTH, content: VALUE_FOUR }, 'trust_write_four');
    if (receipt === 'trust_write_four') {
      assert.match(toolText(body).at(-1) ?? '', /applied/, '新会话的 write 应人工批准并执行成功');
      return FINAL_C;
    }
    throw Error('意外的 TRUST-C 工具回执：' + receipt);
  }
  if (prompt === PROMPT_D) {
    if (!receipt) return tool('write', { path: FIFTH, content: VALUE_FIVE }, 'trust_write_five');
    if (receipt === 'trust_write_five') {
      assert.match(toolText(body).at(-1) ?? '', /applied/, '切换项目后的 write 应人工批准并执行成功');
      return FINAL_D;
    }
    throw Error('意外的 TRUST-D 工具回执：' + receipt);
  }
  throw Error('未预期的验收输入：' + prompt.slice(0, 120));
});

const client = await isolatedApp(server, executable);
let page;
let app;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const chat = () => page.locator('.pi-ordinary-chat').first();
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const card = (text) => page.locator('.pi-pending-card').filter({ hasText: text });
const alwaysAllowButton = (scope) =>
  scope.getByRole('button', { name: '本会话始终允许此工具', exact: true });
async function openScope(scope) {
  const more = scope.getByRole('button', { name: '其他授权', exact: true });
  assert.equal(await more.getAttribute('aria-expanded'), 'false');
  assert.equal(await alwaysAllowButton(scope).count(), 0, '首次展示不直接提供整个会话的授权');
  await more.click();
  await alwaysAllowButton(scope).waitFor();
  assert.equal(await more.getAttribute('aria-expanded'), 'true');
}
const allowlist = () => chat().locator('.pi-tool-allowlist');
const revokeButton = () => chat().getByRole('button', { name: '撤销本会话始终允许 write', exact: true });

const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};

function decisions(sessionId) {
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true });
  try {
    return db
      .prepare('SELECT actor, tool, approved FROM decisions WHERE sid=? ORDER BY rowid')
      .all(sessionId)
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

async function activate(id) {
  const row = page.locator(`.pi-session-row[data-session-id="${id}"]`);
  await row.waitFor();
  await row.locator('button').first().click();
  await eventually(
    async () => (await chat().getAttribute('data-visible-session')) === id,
    '未切换到会话 ' + id,
  );
  await composer().waitFor();
}

async function waitFinal(id, text) {
  await eventually(
    async () => {
      const current = await view(id);
      return (
        current.session.status === 'idle' &&
        current.messages.some(
          (message) => message.role === 'assistant' && message.text === text,
        )
      );
    },
    '会话未完成：' + text,
    60_000,
  );
  await chat().getByText(text, { exact: true }).first().waitFor();
}

try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await composer().waitFor();
  const initial = await eventually(
    async () => (await snapshot()).sessions.find((session) => session.kind === 'chat'),
    '未找到初始普通会话',
  );
  const sessionId = initial.id;
  proof.sessionId = sessionId;
  const workspace = (await view(sessionId)).session.workspace;

  // 1. First write asks for approval and offers the new session-scoped trust button.
  await composer().fill(PROMPT_A);
  await composer().press('Enter');
  const firstCard = card(FIRST);
  await firstCard.waitFor({ timeout: 60_000 });
  const disclosure = firstCard.getByRole('button', { name: '查看完整差异', exact: true });
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'false');
  await firstCard.getByRole('region', { name: '本次变更' }).waitFor();
  await disclosure.focus();
  await disclosure.press('Enter');
  assert.equal(await disclosure.getAttribute('aria-expanded'), 'true');
  await firstCard.getByRole('button', { name: '修改前', exact: true }).click();
  await firstCard.getByText('空文件', { exact: true }).waitFor();
  await firstCard.getByRole('button', { name: '修改后', exact: true }).click();
  const contents = firstCard.getByRole('region', { name: '拟写入 · 尚未执行' });
  await contents.waitFor();
  const layout = await contents.evaluate(element => {
    const actions = element.closest('.pi-pending-card').querySelector('.pi-pending-actions');
    const before = actions.getBoundingClientRect().top;
    element.scrollTop = element.scrollHeight;
    return {
      scrolled: element.scrollTop > 0,
      separate: element.getBoundingClientRect().bottom <= before,
      fixed: before === actions.getBoundingClientRect().top,
    };
  });
  assert.deepEqual(layout, { scrolled: true, separate: true, fixed: true });
  await shot('00-content-and-actions');
  await disclosure.click();
  await openScope(firstCard);
  assert.equal(await alwaysAllowButton(firstCard).count(), 1, 'write 审批卡应显示本会话始终允许');
  assert.equal(
    await firstCard.getByRole('button', { name: '批准本次', exact: true }).count(),
    1,
    'write 审批卡仍应保留批准本次',
  );
  assert.equal((await view(sessionId)).toolAllowlist, undefined, '批准前不应有工具信任');
  check('正文独立滚动，展开其他授权后可选「本会话始终允许此工具」');
  await shot('01-write-approval');

  await alwaysAllowButton(firstCard).click();

  // 2. The second write must not present a card: the flow reaches the run_shell request.
  const shellCard = card(SHELL_MARKER);
  await shellCard.waitFor({ timeout: 60_000 });
  const atShell = await view(sessionId);
  assert.equal(atShell.pending.length, 1, '到达 run_shell 时只应剩一个待审批请求');
  assert.equal(atShell.pending[0].tool, 'run_shell');
  assert.deepEqual(atShell.toolAllowlist, ['write']);
  assert.equal(
    atShell.messages.filter((message) => message.role === 'tool' && message.tool === 'write').length,
    2,
    '两次 write 都应在 run_shell 前执行成功（第二次自动批准）',
  );
  assert.equal(
    await alwaysAllowButton(shellCard).count(),
    0,
    'run_shell 审批卡不得显示本会话始终允许',
  );
  check('第二次 write 无审批卡并由 policy 自动批准；run_shell 在 write 信任下仍弹审批');
  await shot('02-shell-approval');

  await shellCard.getByRole('button', { name: '批准本次', exact: true }).click();
  await waitFinal(sessionId, FINAL_A);
  const afterA = await view(sessionId);
  assert.equal(afterA.session.status, 'idle');
  assert.deepEqual(afterA.toolAllowlist, ['write']);
  assert.equal(readFileSync(join(workspace, FIRST), 'utf8'), VALUE_ONE);
  assert.equal(readFileSync(join(workspace, SECOND), 'utf8'), VALUE_TWO);
  const rowsA = decisions(sessionId);
  const policyWrites = rowsA.filter(
    (row) => row.actor === 'policy' && row.tool === 'write' && row.approved === 1,
  );
  assert.equal(policyWrites.length, 2, '两次写入的决定 actor 均应为 policy');
  const shellDecision = rowsA.find((row) => row.tool === 'run_shell');
  assert.equal(shellDecision?.actor, 'user', 'run_shell 仍应记录人工批准');
  assert.equal(shellDecision?.approved, 1);
  check('decisions 中两次 write 为 policy、run_shell 为 user；三个工具均成功，session 回到 idle');

  // 3. The Composer shows the session-scoped trust tag and its revoke button.
  await allowlist().waitFor();
  const allowlistText = (await allowlist().innerText()).replace(/\s+/g, ' ').trim();
  assert.match(allowlistText, /本会话始终允许\s*write/, 'Composer 应显示「本会话始终允许 write」');
  assert.equal(await revokeButton().count(), 1, '应提供撤销本会话始终允许 write 的按钮');
  assert.equal(await revokeButton().getAttribute('aria-label'), '撤销本会话始终允许 write');
  check('Composer 显示「本会话始终允许 write」标签和 aria-label 撤销按钮');
  await shot('03-composer-allowlist');

  // 4. Revoking removes the tag and makes the next write ask again.
  await revokeButton().click();
  await eventually(
    async () => (await view(sessionId)).toolAllowlist === undefined,
    '撤销后 view.toolAllowlist 未清空',
  );
  await allowlist().waitFor({ state: 'detached' });
  check('点击撤销后 Composer 标签消失且 view.toolAllowlist 为空');

  await composer().fill(PROMPT_B);
  await composer().press('Enter');
  const revokedCard = card(THIRD);
  await revokedCard.waitFor({ timeout: 60_000 });
  await openScope(revokedCard);
  assert.equal(await alwaysAllowButton(revokedCard).count(), 1, '撤销后 write 仍应可重新设置本会话允许');
  check('撤销后下一次 write 重新弹出审批卡');
  await shot('04-revoked-approval');
  await revokedCard.getByRole('button', { name: '批准本次', exact: true }).click();
  await waitFinal(sessionId, FINAL_B);
  assert.equal((await view(sessionId)).toolAllowlist, undefined);
  assert.equal(readFileSync(join(workspace, THIRD), 'utf8'), VALUE_THREE);
  const writeRowsB = decisions(sessionId).filter((row) => row.tool === 'write');
  assert.equal(writeRowsB.length, 3);
  assert.equal(writeRowsB.at(-1)?.actor, 'user', '撤销后的 write 应由人工批准');
  assert.equal(
    writeRowsB.filter((row) => row.actor === 'policy').length,
    2,
    '撤销后不应再产生 policy write 决定',
  );
  check('撤销后的 write 经人工批准成功，policy write 总数仍为 2');

  // 5. A new chat does not inherit the previous chat's trust.
  const created = await act({ type: 'new', title: 'TRUST-C 新会话' });
  assert.ok(created.id, '新建会话失败');
  await eventually(
    async () => (await snapshot()).sessions.some((session) => session.id === created.id),
    '新会话未出现在 snapshot',
  );
  await activate(created.id);
  assert.equal((await view(created.id)).toolAllowlist, undefined, '新会话不应继承工具信任');
  await composer().fill(PROMPT_C);
  await composer().press('Enter');
  const newCard = card(FOURTH);
  await newCard.waitFor({ timeout: 60_000 });
  await openScope(newCard);
  assert.equal(await alwaysAllowButton(newCard).count(), 1, '新会话的 write 仍应显示本会话始终允许');
  check('新会话不继承 write 信任，第一次 write 仍弹审批卡');
  await shot('05-new-session-approval');
  await alwaysAllowButton(newCard).click();
  await waitFinal(created.id, FINAL_C);
  const newView = await view(created.id);
  assert.deepEqual(newView.toolAllowlist, ['write'], '新会话勾选后只应信任自己的 write');
  assert.equal(newView.pending.length, 0);
  assert.equal(
    newView.messages.filter((message) => message.role === 'tool' && message.tool === 'write').length,
    1,
  );
  assert.deepEqual(
    decisions(created.id).filter((row) => row.tool === 'write'),
    [{ actor: 'policy', tool: 'write', approved: 1 }],
  );
  assert.equal(
    readFileSync(join(newView.session.workspace, FOURTH), 'utf8'),
    VALUE_FOUR,
  );
  check('新会话写入经本会话始终允许后成功，policy 决定只属于新会话');

  // 6. Switching the project clears trust for that session.
  const project = join(client.root, 'trust-project');
  mkdirSync(project, { recursive: true });
  await app.evaluate(({ dialog }, dir) => {
    if (typeof dialog.showOpenDialog !== 'function') throw new Error('缺少原生文件夹选择器');
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, project);
  const projectChat = await act({ type: 'new', choose: true, title: 'TRUST-PROJECT 项目会话' });
  assert.ok(projectChat.id, '创建项目会话失败');
  await eventually(
    async () =>
      (await snapshot()).sessions.find((session) => session.id === projectChat.id)?.workspace === project,
    '项目会话未使用所选目录',
  );
  await activate(created.id);
  const beforeSwitch = await view(created.id);
  await act({
    type: 'switchProject',
    id: created.id,
    workspace: project,
    from: beforeSwitch.session.workspace,
  });
  await eventually(
    async () => (await view(created.id)).session.workspace === project,
    '切换项目未生效',
    30_000,
  );
  const switched = await view(created.id);
  assert.equal(switched.toolAllowlist, undefined, '切换项目应清空本会话始终允许');
  assert.equal(switched.pending.length, 0);
  check('切换项目后 view.toolAllowlist 为空');

  await composer().fill(PROMPT_D);
  await composer().press('Enter');
  const switchedCard = card(FIFTH);
  await switchedCard.waitFor({ timeout: 60_000 });
  await openScope(switchedCard);
  assert.equal(
    await alwaysAllowButton(switchedCard).count(),
    1,
    '切换项目后的 write 应重新弹审批并可再次设置本会话允许',
  );
  await shot('06-switched-project-approval');
  await switchedCard.getByRole('button', { name: '批准本次', exact: true }).click();
  await waitFinal(created.id, FINAL_D);
  const afterSwitch = await view(created.id);
  assert.equal(afterSwitch.toolAllowlist, undefined, '仅批准本次不得添加工具信任');
  assert.equal(readFileSync(join(project, FIFTH), 'utf8'), VALUE_FIVE);
  const afterSwitchDecisions = decisions(created.id).filter((row) => row.tool === 'write');
  assert.equal(afterSwitchDecisions.length, 2);
  assert.equal(afterSwitchDecisions.at(-1)?.actor, 'user');
  check('切换项目后 write 重新审批并由人工批准成功');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS per-session write/edit tool trust');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack || error.message : String(error));
  try {
    if (page) await shot('failure');
  } catch {}
  console.error(error);
  process.exitCode = 1;
} finally {
  proof.requestCount = server.requests.length;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
