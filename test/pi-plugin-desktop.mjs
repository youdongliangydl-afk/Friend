import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  toolNames,
  toolText,
  userTexts,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'assistant-plugins');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
mkdirSync(out, { recursive: true });
const proof = {
  passed: false,
  packaged: Boolean(exe),
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  steps: [],
  errors: [],
};
const hold = deferred();
const endpoint = await fixture((body) => {
  const text = lastUser(body);
  const last = body.messages.at(-1);
  if (text.includes('[Friend 任务事件]')) {
    const id = text.match(/"taskId":"([^"]+)"/)?.[1];
    if (id && last.role !== 'tool') return tool('task_inspect', { taskId: id }, 'review_inspect');
    if (last.tool_call_id === 'review_inspect') {
      const { runId } = JSON.parse(last.content);
      if (runId)
        return tool(
          'task_review',
          { taskId: id, runId, verdict: 'done', summary: '已核验。' },
          'review_done',
        );
    }
    return '已复核。';
  }
  if (text === 'plugin-active-hold') return { hold: hold.promise, content: '已结束测试运行。' };
  if (text === 'plugin-assistant-enable') {
    if (last.role !== 'tool') return tool('list_skills', {}, 'show_skills');
    if (last.tool_call_id === 'show_skills')
      return tool('read_skill', { skillName: 'fixture-outline' }, 'read_outline');
    if (last.tool_call_id === 'read_outline')
      return tool('tool_search', { query: 'search_issues' }, 'find_mcp');
    if (last.tool_call_id === 'find_mcp')
      return tool(
        'mcp_call',
        { server: 'fixture-mcp', tool: 'search_issues', arguments: { repo: 'test/repo' } },
        'read_mcp',
      );
    return '技能及 MCP 均已执行。';
  }
  if (text === 'plugin-dispatch' && last.role !== 'tool')
    return tool('task_create', { title: '插件作用域验证', goal: 'plugin-managed-parent' }, 'create_task');
  if (
    text.includes('plugin-managed-parent') &&
    !toolNames(body).includes('task_create') &&
    last.role !== 'tool'
  )
    return tool('spawn_agent', { title: '插件子任务', prompt: 'plugin-managed-child' }, 'spawn_child');
  return '测试回复。';
});
const client = await isolatedApp(endpoint, exe, { hidden: true });
let page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const send = (id, text) => act({ type: 'send', id, text });
const waitIdle = (id) =>
  eventually(
    async () => {
      const current = await view(id);
      return current.session.status === 'idle' && current;
    },
    `wait for idle session ${id}`,
    25_000,
  );
const requestFor = (marker) =>
  endpoint
    .waitFor((body) => lastUser(body).includes(marker), `model request ${marker}`)
    .then((result) => result.body);
const b = (name) => page.getByRole('button', { name, exact: true });
const sw = (name) => page.getByRole('switch', { name: `启用插件 ${name}`, exact: true });
function capabilities(body, skill, mcp) {
  const names = toolNames(body);
  for (const name of ['list_skills', 'read_skill']) assert.equal(names.includes(name), skill, name);
  for (const name of ['tool_search', 'mcp_call']) assert.equal(names.includes(name), mcp, name);
}
const mcpConfig = (secret) =>
  JSON.stringify({
    mcpServers: {
      'fixture-mcp': {
        command: process.execPath,
        args: [join(repo, 'test/pi-mcp-fixture-server.mjs')],
        env: { TOKEN: secret },
        readOnlyTools: ['search_issues'],
      },
    },
  });
async function launch() {
  const instance = await client.launch();
  page = instance.page;
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  return instance;
}
try {
  const { app } = await launch();
  const source = join(client.root, 'fixture-outline');
  mkdirSync(source);
  const skillFile = join(source, 'SKILL.md');
  writeFileSync(
    skillFile,
    '---\nname: fixture-outline\ndescription: Fixture report outline\n---\nOutline instructions fixture 194.\n',
  );
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, skillFile);
  await act({ type: 'resource', op: 'installSkill' });
  const firstSecret = 'sensitive-fixture-value-a';
  await act({ type: 'resource', op: 'saveMcp', value: mcpConfig(firstSecret) });
  await b('个人助理').click();
  const owner = (await state()).assistantId;
  const ordinary = (await act({ type: 'new' })).id;
  await send(ordinary, 'plugin-ordinary-seed');
  capabilities(await requestFor('plugin-ordinary-seed'), true, true);
  await waitIdle(ordinary);
  await send(owner, 'plugin-assistant-default');
  capabilities(await requestFor('plugin-assistant-default'), false, false);
  await waitIdle(owner);
  await page.keyboard.press('Meta+Comma');
  await b('助理工具').click();
  await b('插件').click();
  const search = page.getByRole('searchbox', { name: '搜索插件', exact: true });
  await search.fill('absent');
  await page.getByText('没有匹配的插件', { exact: true }).waitFor();
  await search.clear();
  await page.locator('.pia-plugin-settings').getByRole('button',{name:'技能',exact:true}).click();
  assert.equal(await sw('fixture-mcp').count(), 0);
  await sw('fixture-outline').click();
  const set = (kind, name, enabled) => act({ type: 'assistantPlugin', id: owner, kind, name, enabled });
  const policy = async () => (await state()).sessions.find((s) => s.id === owner).assistantPluginPolicy;
  await eventually(
    async () =>
      (await policy()).skills['fixture-outline'] === true && (await sw('fixture-outline').isEnabled()),
    'skill toggle saved',
  );
  await page.locator('.pia-plugin-settings').getByRole('button',{name:'MCP',exact:true}).click();
  assert.equal(await sw('fixture-outline').count(), 0);
  await sw('fixture-mcp').click();
  await eventually(
    async () => (await policy()).servers['fixture-mcp'] === true && (await sw('fixture-mcp').isEnabled()),
    'MCP toggle saved',
  );
  await page.screenshot({ path: join(out, 'plugin-settings.png'), animations: 'disabled' });
  proof.steps.push('global assistant tools, source filter and search');
  await b('返回会话').click();
  await send(owner, 'plugin-assistant-enable');
  const enabled = await requestFor('plugin-assistant-enable');
  capabilities(enabled, true, true);
  assert.ok(userTexts(enabled).includes('plugin-assistant-default'));
  assert.ok(!toolNames(enabled).some((name) => ['write', 'edit', 'run_shell'].includes(name)));
  await waitIdle(owner);
  const assistantCalls = endpoint.requests.filter(({ body }) => lastUser(body) === 'plugin-assistant-enable');
  assert.ok(
    assistantCalls.some(({ body }) =>
      toolText(body).join('\n').includes('Outline instructions fixture 194.'),
    ),
  );
  assert.ok(assistantCalls.some(({ body }) => toolText(body).join('\n').includes('Safari 下登录页白屏')));
  await send(owner, 'plugin-active-hold');
  await requestFor('plugin-active-hold');
  await assert.rejects(set('skill', 'fixture-outline', false), /仍在运行/);
  hold.resolve();
  await waitIdle(owner);
  await set('skill', 'fixture-outline', false);
  await assert.rejects(set('mcp', 'absent', true), /尚未安装/);
  await send(owner, 'plugin-dispatch');
  capabilities(await requestFor('plugin-dispatch'), false, true);
  capabilities(await requestFor('plugin-managed-parent'), false, true);
  capabilities(await requestFor('plugin-managed-child'), false, true);
  const task = await eventually(
    async () =>
      (await state()).tasks.find((item) => item.title === '插件作用域验证' && item.status === 'done'),
    'managed task accepted',
    25_000,
  );
  await waitIdle(owner);
  const delegated = await eventually(
    async () => (await state()).sessions.find((s) => s.isChild && s.parentId === task.sessionId),
    'missing delegated plugin child',
    25000,
  );
  await waitIdle(delegated.id);
  await waitIdle(task.sessionId);
  await act({ type: 'task', op: 'takeover', taskId: task.id });
  await send(task.sessionId, 'plugin-taken-over');
  const takeover = await requestFor('plugin-taken-over');
  capabilities(takeover, true, true);
  assert.ok(userTexts(takeover).some((text) => text.includes('plugin-managed-parent')));
  await waitIdle(task.sessionId);
  await act({ type: 'task', op: 'return', taskId: task.id });
  await send(task.sessionId, 'plugin-returned');
  capabilities(await requestFor('plugin-returned'), false, true);
  await waitIdle(task.sessionId);
  await send(ordinary, 'plugin-ordinary-after');
  const after = await requestFor('plugin-ordinary-after');
  capabilities(after, true, true);
  assert.ok(userTexts(after).includes('plugin-ordinary-seed'));
  await waitIdle(ordinary);
  proof.steps.push(
    'native Pi model tools and calls, running guard, managed child, takeover, return and ordinary history',
  );

  await client.closeWindow();
  await launch();
  assert.equal((await state()).assistantId, owner);
  assert.equal((await policy()).skills['fixture-outline'], false);
  assert.equal((await policy()).servers['fixture-mcp'], true);
  await send(owner, 'plugin-restarted');
  const restarted = await requestFor('plugin-restarted');
  capabilities(restarted, false, true);
  assert.ok(userTexts(restarted).includes('plugin-assistant-default'));
  await waitIdle(owner);
  const nextSecret = 'sensitive-fixture-value-b';
  await act({ type: 'resource', op: 'saveMcp', value: mcpConfig(nextSecret) });
  await send(owner, 'plugin-replaced-mcp');
  capabilities(await requestFor('plugin-replaced-mcp'), false, false);
  await waitIdle(owner);
  await act({ type: 'resource', op: 'saveMcp', value: mcpConfig(firstSecret) });
  assert.equal((await policy()).servers['fixture-mcp'], undefined);
  const exported = JSON.stringify(await state());
  assert.ok(
    !exported.includes(firstSecret) && !exported.includes(nextSecret) && !exported.includes(process.execPath),
  );
  const reset = await act({ type: 'reset', assistantId: owner });
  assert.notEqual(reset.id, owner);
  await send(reset.id, 'plugin-reset-owner');
  capabilities(await requestFor('plugin-reset-owner'), false, false);
  await waitIdle(reset.id);
  const detached = (await state()).sessions.find((s) => s.id === task.sessionId);
  assert.equal(detached.kind, 'chat');
  await send(detached.id, 'plugin-detached');
  capabilities(await requestFor('plugin-detached'), true, true);
  await waitIdle(detached.id);
  proof.steps.push(
    'persistence, same-name replacement, reset, detached tool restoration and no configuration leak',
  );
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(String(error));
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await endpoint.close();
}
