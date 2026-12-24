import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, model, repo, textOf } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'agent-profiles');
mkdirSync(output, { recursive: true });
const proof = { sourceSha256, passed: false, checks: [], screens: [], errors: [], requests: [] };
const server = await fixture(() => 'Agent 模板测试完成。');
const client = await isolatedApp(server, executable);
let page;

const name = 'Evidence Planner';
const marker = '独立验收标记 ALDER_AGENT_7241';
const prompt = marker + '。按证据组织计划，并给出待核实项。';
const b = (name) => page.getByRole('button', { name, exact: true });
const input = (label) => page.getByLabel(label, { exact: true });
const composer = () => input('输入消息');
const editor = () => page.getByRole('form', { name: '编辑 Agent' });
const agentRow = (id) => page.locator('[data-pref-anchor="agent-' + id + '"]');
const state = () => page.evaluate(() => window.friendPi.snapshot());
const readAgents = async () => (await state()).settings.agents ?? [];
const getAgent = async (id) => (await readAgents()).find((agent) => agent.id === id);
const active = (id) => page.locator('[data-session-id="' + id + '"] button[aria-current=true]').waitFor();
const system = (body) =>
  body.messages
    .filter((message) => message.role === 'system')
    .map(textOf)
    .join('\n');

async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await composer().waitFor();
}

async function settings() {
  await b('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: 'Agents', exact: true })
    .click();
  await editor().waitFor();
}

async function shot(label) {
  await page.screenshot({ path: join(output, label + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(label);
}

async function send(text, sessionId, expectedPrompt) {
  await active(sessionId);
  await composer().fill(text);
  await composer().press('Enter');
  const request = await server.waitFor((body) => lastUser(body) === text, 'Agent 会话未实际请求模型');
  await eventually(
    async () => (await state()).sessions.find((session) => session.id === sessionId)?.status === 'idle',
    '会话未完成',
  );
  assert.equal(request.body.model, model);
  if (expectedPrompt)
    assert.ok(system(request.body).includes(expectedPrompt), '实际系统提示词缺少已保存的 Agent 配置');
  else assert.ok(!system(request.body).includes(marker), '普通会话不应附加 Agent 模板');
  proof.requests.push({ sessionId, user: text, model: request.body.model, promptMatched: !!expectedPrompt });
}

try {
  await launch();
  const initial = (await state()).sessions.find((session) => session.kind === 'chat');
  assert.ok(initial);
  await send('普通会话：检查边界', initial.id);
  await settings();
  for (const [id, label] of [
    ['explore', 'Explore'],
    ['worker', 'Worker'],
    ['verifier', 'Verifier'],
  ]) {
    await agentRow(id).getByRole('button', { name: label, exact: true }).waitFor();
  }
  const defaultExplore = await input('Agent 系统提示词').inputValue();
  assert.ok(defaultExplore.length > 20);
  await shot('01-default-templates');
  proof.checks.push('三个内置模板及普通会话 prompt 隔离');

  await b('新建 Agent').click();
  await input('Agent 名称').fill(name);
  await input('Agent 模型').selectOption('environment');
  await input('Agent 系统提示词').fill(prompt);
  await b('保存').click();
  const agent = await eventually(
    async () => (await readAgents()).find((agent) => agent.name === name),
    'Agent 未实际写入设置',
  );
  assert.equal(agent.profileId, 'environment');
  assert.equal(agent.prompt, prompt);
  await agentRow(agent.id).waitFor();
  await b('置顶 ' + name).click();
  await eventually(async () => (await getAgent(agent.id))?.pinned, '置顶未写入设置');
  await shot('02-custom-pinned');
  proof.checks.push('自定义模板、模型选择、提示词及置顶保存');

  await input('搜索设置').fill(name);
  await page.getByRole('option', { name, exact: true }).click();
  await agentRow(agent.id).locator('button[aria-current=true]').waitFor();
  assert.equal(await input('Agent 系统提示词').inputValue(), prompt);
  await shot('03-search-landing');
  await editor().getByRole('button', { name: '和他对话', exact: true }).click();
  await page.getByRole('main', { name: '设置', exact: true }).waitFor({ state: 'hidden' });
  const session = await eventually(
    async () => (await state()).sessions.find((session) => session.agent?.id === agent.id),
    '模板对话未创建',
  );
  assert.equal(session.agent.prompt, prompt);
  assert.equal(session.profileId, 'environment');
  await send('模板会话：检查系统提示词', session.id, prompt);
  await shot('04-agent-chat');
  proof.checks.push('Agent 设置搜索定位及真实模型 prompt 注入');

  await client.closeWindow();
  await launch();
  const persisted = await getAgent(agent.id);
  assert.equal(persisted?.pinned, true);
  assert.equal(persisted?.prompt, prompt);
  assert.equal(persisted?.profileId, 'environment');
  assert.equal((await state()).sessions.find((s) => s.id === session.id)?.agent.prompt, prompt);
  const pinned = page.locator('.pi-pinned-agent').getByText(name, { exact: true });
  await pinned.waitFor();
  await shot('05-restart-pinned');
  await pinned.click();
  const next = await eventually(
    async () => (await state()).sessions.find((s) => s.agent?.id === agent.id && s.id !== session.id),
    '侧栏置顶 Agent 未创建独立会话',
  );
  await send('重启后置顶 Agent：再次检查提示词', next.id, prompt);
  proof.checks.push('设置、置顶与会话模板重启恢复，置顶入口再次注入真实 prompt');

  await settings();
  await agentRow('explore').getByRole('button', { name: 'Explore', exact: true }).click();
  await input('Agent 系统提示词').fill('临时调整 Explore 角色');
  await b('保存').click();
  await eventually(
    async () => (await getAgent('explore'))?.prompt === '临时调整 Explore 角色',
    '内置模板编辑未保存',
  );
  await b('恢复默认').click();
  await eventually(async () => (await getAgent('explore'))?.prompt === defaultExplore, '内置模板未恢复默认');
  await agentRow(agent.id).getByRole('button', { name, exact: true }).click();
  await b('删除').click();
  await b('确认删除').click();
  await eventually(async () => !(await getAgent(agent.id)), '自定义模板未删除');
  assert.equal((await state()).sessions.find((s) => s.id === session.id)?.agent.prompt, prompt);
  await shot('06-reset-delete');
  await b('返回会话').click();
  await page.locator('.pi-pinned-agent').getByText(name, { exact: true }).waitFor({ state: 'hidden' });
  proof.checks.push('内置模板恢复、自定义模板删除与历史会话模板快照保留');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS Agent 模板的保存、搜索、直接对话、真实系统提示词、置顶、重启、重置与删除');
} finally {
  if (!proof.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
