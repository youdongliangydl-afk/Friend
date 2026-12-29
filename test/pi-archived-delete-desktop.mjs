// Real Electron acceptance for permanently deleting an archived standalone chat.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eventually, fixture, isolatedApp, lastUser, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'archived-delete');
mkdirSync(output, { recursive: true });
const proof = { sourceSha256, passed: false, checks: [], screens: [], errors: [] };

const TARGET_TITLE = '永久删除验收会话';
const TARGET_PROMPT = '请记住永久删除验收标记：丹顶鹤永久删除九号。';
const TARGET_REPLY = '已记录永久删除验收标记：丹顶鹤永久删除九号。';
const SEARCH_TERM = '丹顶鹤永久删除九号';
const SINGLE_TITLE = '单独恢复验收';
const BULK_A_TITLE = '批量恢复验收甲';
const BULK_B_TITLE = '批量恢复验收乙';
const PARENT_TITLE = '子会话保护父会话';
const PARENT_PROMPT = '父会话分叉种子：白鹭档案。';
const PARENT_REPLY = '父会话回答：白鹭档案已收。';
const ACTIVE_TITLE = '活跃不可删除会话';
const TASK_REF_TITLE = '任务引用保护会话';
const TASK_RUN_REF_TITLE = '任务运行引用保护会话';
const TASK_FILE_REF_TITLE = '任务文件引用保护会话';
const TASK_REF_ID = 'archived-delete-task-reference';
const TASK_RUN_REF_ID = 'archived-delete-run-reference';
const TASK_FILE_REF_ID = 'archived-delete-file-reference';
const LOCAL_KEYS = [
  'friend-pi-draft-pending',
  'friend-pi-draft-attachments',
  'friend-pi-draft-quotes',
  'friend-pi-task-refs',
];

const service = await fixture((body) => {
  const text = lastUser(body);
  if (text.includes('丹顶鹤永久删除九号')) return TARGET_REPLY;
  if (text.includes('父会话分叉种子')) return PARENT_REPLY;
  return '验收回复：已完成。';
});
const client = await isolatedApp(service, executable);
let app;
let page;
let targetId, singleId, bulkAId, bulkBId, activeId, parentId, childId, capturePathOfTarget;
let refId, runRefId, fileRefId;

const state = () => page.evaluate(() => window.friendPi.snapshot());
const sessions = async () => (await state()).sessions;
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const b = (name) => page.getByRole('button', { name, exact: true });
const composer = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const nav = () => page.getByRole('navigation', { name: '设置导航' });
const archiveRegion = () => page.getByRole('region', { name: '已归档任务列表' });
const archiveSearch = () => archiveRegion().getByRole('searchbox', { name: '搜索已归档任务' });
const deleteDialog = () => page.getByRole('dialog', { name: '永久删除会话' });
const archiveRows = () => archiveRegion().locator('.pref-archive-row');
const local = (key) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '{}'), key);

async function shot(name) {
  await page.screenshot({ path: join(output, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(name + '.png');
}
async function check(name, body) {
  try {
    await body();
    proof.checks.push(name);
  } catch (error) {
    proof.errors.push(name + '：' + (error instanceof Error ? error.message : String(error)));
    throw error;
  }
}
async function waitText(locator, text, timeout = 15_000) {
  return eventually(
    async () => (await locator.count()) > 0 && (await locator.first().innerText()).includes(text),
    `未显示文本：${text}`,
    timeout,
  );
}
async function current(id) {
  return (await sessions()).find((session) => session.id === id);
}
async function newChat(title) {
  const { id } = await act({ type: 'new', title });
  assert.ok(id, '创建会话失败：' + title);
  await eventually(async () => (await current(id))?.title === title, '未创建会话：' + title);
  await page.locator(`[data-session-id="${id}"]`).first().waitFor();
  return id;
}
async function selectSession(id) {
  await page.locator(`[data-session-id="${id}"] button`).first().click();
  await eventually(
    async () => (await page.locator(`[data-session-id="${id}"] button[aria-current="true"]`).count()) === 1,
    '会话未选中：' + id,
  );
}
async function sendFromComposer(id, text, reply) {
  await selectSession(id);
  await composer().fill(text);
  await composer().press('Enter');
  await page.getByText(reply, { exact: true }).waitFor();
  await eventually(
    async () => {
      const value = await page.evaluate((id) => window.friendPi.view(id), id);
      return value.session.status === 'idle' && value.messages.some((message) => message.text.includes(reply));
    },
    '回复未完成：' + text,
    30_000,
  );
}
async function archiveSession(id) {
  await act({ type: 'update', id, patch: { archived: true } });
  await eventually(async () => (await current(id))?.archived === true, '会话未归档：' + id);
  // Archiving releases a live worker in the background; let its cleanup finish before deleting.
  await page.waitForTimeout(500);
}
async function openArchivedSettings() {
  if (!(await nav().isVisible())) await b('设置').click();
  await nav().getByRole('button', { name: '已归档任务', exact: true }).click();
  await archiveRegion().waitFor();
  await archiveSearch().waitFor();
}
async function backToSessions() {
  await b('返回会话').click();
  await page.locator('.pi-settings-panel').waitFor({ state: 'hidden' });
}
async function openGlobalSearch(term) {
  await page.keyboard.press('Meta+KeyK');
  const search = page.getByRole('textbox', { name: '搜索会话', exact: true });
  await search.waitFor();
  await search.fill(term);
  await page.locator('.pg-empty').waitFor();
  assert.equal(await page.locator('.pg-list [role=option]').count(), 0, '已删除会话不应出现在全局搜索');
  await search.press('Escape');
  await search.waitFor({ state: 'hidden' });
}
async function deleteOutcome(promise) {
  try {
    await promise;
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

try {
  await check('准备：建立目标会话并写入消息、引用、长粘贴捕获', async () => {
    ({ app, page } = await client.launch());
    page.on('pageerror', (error) => proof.errors.push(error.message));
    await page.locator('.pi-sidebar').waitFor();
    await composer().waitFor();
    await eventually(async () => (await sessions()).some((session) => session.kind === 'chat'), '没有初始聊天会话');
    await shot('00-initial');

    targetId = await newChat(TARGET_TITLE);
    singleId = await newChat(SINGLE_TITLE);
    bulkAId = await newChat(BULK_A_TITLE);
    bulkBId = await newChat(BULK_B_TITLE);
    activeId = await newChat(ACTIVE_TITLE);
    parentId = await newChat(PARENT_TITLE);

    await sendFromComposer(targetId, TARGET_PROMPT, TARGET_REPLY);
    await page.getByRole('button', { name: '引用', exact: true }).last().click();
    await eventually(
      async () => Object.hasOwn(await local('friend-pi-draft-quotes'), targetId),
      '引用没有写入 friend-pi-draft-quotes',
    );

    const longText = 'LONGPASTE-ARCHIVED-DELETE-START\n' + '长'.repeat(5900) + '\nLONGPASTE-ARCHIVED-DELETE-END';
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), longText);
    await composer().click();
    await page.keyboard.press('Meta+V');
    await page.locator('.pi-draft-chip').first().waitFor();
    const capturePath = await page.locator('.pi-draft-chip').first().getAttribute('title');
    assert.ok(capturePath && existsSync(capturePath), '长粘贴没有生成 capture 文件');
    await eventually(
      async () => {
        const value = await page.evaluate(() => window.friendPi.captureInfo());
        return value.kept >= 1;
      },
      '长粘贴没有占用 capture',
    );
    await eventually(
      async () => {
        const value = await local('friend-pi-draft-attachments');
        return Array.isArray(value[targetId]) && value[targetId].includes(capturePath);
      },
      '长粘贴没有写入 friend-pi-draft-attachments',
    );
    capturePathOfTarget = capturePath;

    await sendFromComposer(parentId, PARENT_PROMPT, PARENT_REPLY);

    for (const id of [targetId, singleId, bulkAId, bulkBId]) await archiveSession(id);
    assert.equal((await current(targetId)).archived, true);
    assert.ok(existsSync(join(client.data, 'pi-sessions', targetId)), '删除前会话目录应存在');
    await page.evaluate(
      ({ id }) => {
        for (const [key, value] of [
          ['friend-pi-draft-pending', '待永久删除的本地草稿'],
          ['friend-pi-task-refs', 'task:fixture'],
        ]) {
          const data = JSON.parse(localStorage.getItem(key) || '{}');
          data[id] = value;
          localStorage.setItem(key, JSON.stringify(data));
        }
      },
      { id: targetId },
    );
    for (const key of LOCAL_KEYS) {
      assert.ok(Object.hasOwn(await local(key), targetId), '删除前缺少本地状态：' + key);
    }
    await shot('01-seeded-archived');
  });

  await check('永久删除收在归档会话的更多操作中，确认框说明不可恢复且取消保留会话', async () => {
    await openArchivedSettings();
    assert.equal(await archiveRegion().getByRole('button', { name: '永久删除 ' + TARGET_TITLE, exact: true }).count(), 0);
    await archiveRegion().getByRole('button', { name: '更多操作 ' + TARGET_TITLE, exact: true }).click();
    await shot('02-archived-row-delete');
    await archiveRegion()
      .getByRole('button', { name: '永久删除 ' + TARGET_TITLE, exact: true })
      .click();
    const dialog = deleteDialog();
    await dialog.waitFor();
    const text = await dialog.innerText();
    assert.ok(text.includes('不可恢复'), '确认框没有说明不可恢复：' + text);
    assert.ok(text.includes(TARGET_TITLE), '确认框没有列出会话名');
    await shot('03-delete-dialog');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await current(targetId))?.archived, true, '取消后会话应仍在');
    assert.ok(existsSync(join(client.data, 'pi-sessions', targetId)), '取消后会话目录应仍在');
  });

  await check('确认永久删除后行、快照、目录、搜索与本地状态全部消失', async () => {
    const captureInfoBefore = await page.evaluate(() => window.friendPi.captureInfo());
    await archiveRegion().getByRole('button', { name: '更多操作 ' + TARGET_TITLE, exact: true }).click();
    await archiveRegion()
      .getByRole('button', { name: '永久删除 ' + TARGET_TITLE, exact: true })
      .click();
    const dialog = deleteDialog();
    await dialog.waitFor();
    await dialog.getByRole('button', { name: '确认永久删除', exact: true }).click();
    await eventually(async () => (await current(targetId)) === undefined, '永久删除后快照仍包含会话');
    await dialog.waitFor({ state: 'hidden' });
    await waitText(archiveRegion().getByRole('status'), '已永久删除「' + TARGET_TITLE + '」');
    assert.equal(await archiveRows().filter({ hasText: TARGET_TITLE }).count(), 0, '永久删除后归档行应消失');
    assert.equal(existsSync(join(client.data, 'pi-sessions', targetId)), false, '永久删除后会话目录应移除');
    const viewError = await page.evaluate(async (id) => {
      try {
        await window.friendPi.view(id);
        return '';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }, targetId);
    assert.match(viewError, /找不到会话/, '旧引用 view 应报错：' + viewError);
    const captureInfoAfter = await page.evaluate(() => window.friendPi.captureInfo());
    assert.ok(captureInfoAfter.count < captureInfoBefore.count, '永久删除后 capture 数量应减少');
    assert.equal(captureInfoAfter.kept, 0, '永久删除后 capture 不应被继续占用');
    assert.equal(existsSync(capturePathOfTarget), false, '永久删除后 capture 文件应移除');
    for (const key of LOCAL_KEYS) {
      const value = await local(key);
      assert.equal(Object.hasOwn(value, targetId), false, '删除后仍残留 ' + key);
    }
    await shot('04-deleted');
  });

  await check('删除后进行全局搜索没有该会话的内容', async () => {
    await backToSessions();
    await openGlobalSearch(SEARCH_TERM);
  });

  await check('不归档的活跃会话无法通过 action 永久删除', async () => {
    const message = await deleteOutcome(act({ type: 'deleteArchivedSession', id: activeId }));
    assert.match(message, /只能永久删除已归档的会话/);
    assert.ok(await current(activeId), '被拒绝的活跃会话必须保留');
    await archiveSession(activeId);
    // Restore it so later snapshot checks see the active, non-archived state again.
    await act({ type: 'update', id: activeId, patch: { archived: false } });
    await eventually(async () => (await current(activeId))?.archived === false, '活跃会话未恢复');
  });

  await check('已归档会话的普通恢复与批量恢复仍然工作', async () => {
    await openArchivedSettings();
    await archiveRegion()
      .getByRole('button', { name: '恢复 ' + SINGLE_TITLE, exact: true })
      .click();
    await eventually(async () => (await current(singleId))?.archived === false, '单条恢复失败');
    await archiveRegion().getByRole('button', { name: '批量恢复', exact: true }).click();
    await archiveRegion()
      .getByRole('checkbox', { name: '选择归档任务 ' + BULK_A_TITLE, exact: true })
      .click();
    await archiveRegion()
      .getByRole('checkbox', { name: '选择归档任务 ' + BULK_B_TITLE, exact: true })
      .click();
    await archiveRegion().getByRole('button', { name: '确认恢复', exact: true }).click();
    await eventually(
      async () => {
        const all = await sessions();
        return (
          all.find((session) => session.id === bulkAId)?.archived === false &&
          all.find((session) => session.id === bulkBId)?.archived === false
        );
      },
      '批量恢复失败',
    );
    await eventually(
      async () =>
        (await archiveRows().filter({ hasText: SINGLE_TITLE }).count()) === 0 &&
        (await archiveRows().filter({ hasText: BULK_A_TITLE }).count()) === 0 &&
        (await archiveRows().filter({ hasText: BULK_B_TITLE }).count()) === 0,
      '恢复后的行未从已归档任务列表消失',
    );
    await shot('05-restored');
  });

  await check('有子会话的父会话拒绝永久删除并在确认框显示原因', async () => {
    await archiveSession(parentId);
    await archiveRegion().getByRole('button', { name: '更多操作 ' + PARENT_TITLE, exact: true }).click();
    await archiveRegion().getByRole('button', { name: '永久删除 ' + PARENT_TITLE, exact: true }).click();
    const dialog = deleteDialog();
    await dialog.waitFor();
    await act({ type: 'update', id: parentId, patch: { archived: false } });
    await eventually(async () => (await current(parentId))?.archived === false, '父会话未解除归档');
    const forked = await act({ type: 'fork', id: parentId });
    assert.ok(forked.id, 'fork 未返回子会话 id');
    childId = forked.id;
    await eventually(async () => (await current(childId))?.parentId === parentId, 'fork 未创建子会话');
    await archiveSession(parentId);
    await dialog.getByRole('button', { name: '确认永久删除', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    const errorText = await dialog.getByRole('alert').innerText();
    assert.match(errorText, /此会话还有子会话，不能永久删除/);
    assert.ok(await current(parentId), '有子会话时不能删除父会话');
    await shot('06-child-refused');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await archiveSession(childId);
    assert.equal(
      await archiveRegion().getByRole('button', { name: '永久删除 ' + PARENT_TITLE, exact: true }).count(),
      0,
      '有子会话的父会话不应显示永久删除按钮',
    );
    const childError = await deleteOutcome(act({ type: 'deleteArchivedSession', id: childId }));
    assert.match(childError, /只能永久删除独立的已归档普通会话/);
    const parentError = await deleteOutcome(act({ type: 'deleteArchivedSession', id: parentId }));
    assert.match(parentError, /此会话还有子会话/);
    assert.ok(await current(parentId));
    assert.ok(await current(childId));
  });

  await check('准备被任务引用的归档会话', async () => {
    await backToSessions();
    refId = await newChat(TASK_REF_TITLE);
    runRefId = await newChat(TASK_RUN_REF_TITLE);
    fileRefId = await newChat(TASK_FILE_REF_TITLE);
    for (const id of [refId, runRefId, fileRefId]) await archiveSession(id);
  });

  await check('重启后删除结果、其余会话和恢复结果均保留', async () => {
    const taskWorkspaces = {
      session: (await current(refId)).workspace,
      owner: (await current(singleId)).workspace,
    };
    await client.closeWindow();
    const seededAt = Date.now();
    const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'));
    try {
      const insert = db.prepare('INSERT OR REPLACE INTO assignments(id,data) VALUES(?,?)');
      const base = (id, title, sessionId, workspace) => ({
        id,
        matterId: id,
        delegationId: id,
        topic: '归档删除验收',
        title,
        goal: '验证任务引用会阻止永久删除',
        sessionId,
        workspace,
        status: 'cancelled',
        summary: '',
        created: seededAt,
        updated: seededAt,
        takeover: false,
        files: [],
        runs: [],
        revisions: 0,
        authority: 0,
      });
      insert.run(
        TASK_REF_ID,
        JSON.stringify(base(TASK_REF_ID, '任务引用保护', refId, taskWorkspaces.session)),
      );
      insert.run(
        TASK_RUN_REF_ID,
        JSON.stringify({
          ...base(TASK_RUN_REF_ID, '任务运行引用保护', singleId, taskWorkspaces.owner),
          runs: [
            {
              id: 'archived-delete-run-1',
              at: seededAt,
              status: 'cancelled',
              summary: '',
              sessionId: runRefId,
            },
          ],
        }),
      );
      insert.run(
        TASK_FILE_REF_ID,
        JSON.stringify({
          ...base(TASK_FILE_REF_ID, '任务文件引用保护', singleId, taskWorkspaces.owner),
          files: [{ path: '归档删除验收.txt', sessionId: fileRefId, at: seededAt }],
        }),
      );
    } finally {
      db.close();
    }
    ({ app, page } = await client.launch());
    page.on('pageerror', (error) => proof.errors.push(error.message));
    await page.locator('.pi-sidebar').waitFor();
    await eventually(async () => (await sessions()).length > 0, '重启后没有可用会话');
    const tasks = (await state()).tasks;
    assert.ok(
      tasks.some(
        (task) => task.id === TASK_REF_ID && task.status === 'cancelled' && task.sessionId === refId,
      ),
      '已取消任务引用应进入快照',
    );
    assert.ok(
      tasks.some(
        (task) => task.id === TASK_RUN_REF_ID && task.runs.some((run) => run.sessionId === runRefId),
      ),
      'task.runs 引用应进入快照',
    );
    assert.ok(
      tasks.some(
        (task) =>
          task.id === TASK_FILE_REF_ID && task.files.some((file) => file.sessionId === fileRefId),
      ),
      'task.files 引用应进入快照',
    );
    assert.equal(await current(targetId), undefined, '重启后已删除会话不应复活');
    assert.equal(existsSync(join(client.data, 'pi-sessions', targetId)), false);
    const all = await sessions();
    assert.equal(all.find((session) => session.id === singleId)?.archived, false);
    assert.equal(all.find((session) => session.id === bulkAId)?.archived, false);
    assert.equal(all.find((session) => session.id === bulkBId)?.archived, false);
    assert.equal(all.find((session) => session.id === parentId)?.archived, true);
    assert.equal(all.find((session) => session.id === childId)?.archived, true);
    await shot('07-restarted');
    await openArchivedSettings();
    assert.equal(await archiveRows().filter({ hasText: TARGET_TITLE }).count(), 0);
    assert.equal(
      await archiveRegion().getByRole('button', { name: '永久删除 ' + TARGET_TITLE, exact: true }).count(),
      0,
    );
    await shot('08-restart-archived');
    await backToSessions();
    await openGlobalSearch(SEARCH_TERM);
    for (const key of LOCAL_KEYS) {
      const value = await local(key);
      assert.equal(Object.hasOwn(value, targetId), false, '重启后仍残留 ' + key);
    }
  });

  await check('被任务引用（含已取消任务）的归档会话拒绝永久删除并显示原因', async () => {
    await openArchivedSettings();
    await archiveRegion().getByRole('button', { name: '更多操作 ' + TASK_REF_TITLE, exact: true }).click();
    await archiveRegion()
      .getByRole('button', { name: '永久删除 ' + TASK_REF_TITLE, exact: true })
      .click();
    const dialog = deleteDialog();
    await dialog.waitFor();
    await dialog.getByRole('button', { name: '确认永久删除', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    assert.match(
      await dialog.getByRole('alert').innerText(),
      /此会话仍被助理任务引用，不能永久删除/,
    );
    assert.ok(await current(refId), '被任务引用的会话不能删除');
    await shot('09-task-reference-refused');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    for (const id of [refId, runRefId, fileRefId]) {
      const error = await deleteOutcome(act({ type: 'deleteArchivedSession', id }));
      assert.match(error, /此会话仍被助理任务引用，不能永久删除/);
      assert.ok(await current(id), '任务引用拒绝必须保留会话');
    }
    await backToSessions();
  });

  await check('未产生页面异常，未删除工作区或服务端数据', async () => {
    assert.deepEqual(proof.errors, []);
    assert.deepEqual(service.errors, []);
    assert.equal(service.requests.length >= 2, true, '应至少发送过两次验收消息');
  });

  proof.passed = true;
  console.log('PASS archived permanent delete: dialog, cancel, confirmation, local storage, capture, restart, child/task-reference refusal, restore');
} catch (error) {
  if (!proof.errors.includes(error instanceof Error ? error.message : String(error)))
    proof.errors.push(error instanceof Error ? error.message : String(error));
  throw error;
} finally {
  if (!proof.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await service.close();
}
