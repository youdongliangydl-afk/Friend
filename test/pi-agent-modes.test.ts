import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PiCatalog, active } from '../src/pi/catalog';
import { workPreview } from '../src/pi/work-skill';
import { WorkSkillService } from '../src/pi/work-skill-service';
import { createPiResources } from '../src/pi/resources';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { desktopPatch, desktopPrefs } from '../src/pi/preferences';
import type { Settings } from '../src/pi/shared';

const settings: Settings = {
  profiles: [{ id: 'fixture', model: 'fixture', active: true, locked: false, baseUrl: '' }],
  permission: 'ask',
  defaultMode: 'steer',
  webProvider: 'duckduckgo',
  webConfigured: false,
  desktop: { academicSearch: true, generativeUI: true },
};
const definition = {
  id: 'paper-review',
  name: '论文精读',
  description: '核对论文证据',
  base: 'standard',
  prompt: '逐条核对原文的结论和数据。',
  tools: ['fetch_url', 'academic_search'],
  actions: [{ label: '核对摘要', prompt: '请核对摘要中的每一项结论。' }],
  expectedVersion: 0,
};

function directory(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-modes-')));
  const workspace = join(base, 'project');
  mkdirSync(workspace);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, workspace, root: join(base, 'data') };
}

test('legacy session flags migrate once, defaults persist and application state never becomes a sandbox root', (t) => {
  const { base, workspace, root } = directory(t);
  let catalog = new PiCatalog(root);
  for (const enabled of [true, false, undefined]) {
    const row = catalog.create(settings, { workspace, title: String(enabled) });
    delete row.agentMode;
    catalog.save(Object.assign(row, { programmaticTools: enabled }));
  }
  catalog.close();
  catalog = new PiCatalog(root);
  t.after(() => catalog.close());
  assert.deepEqual(Object.fromEntries(catalog.list().map((s) => [s.title, s.agentMode])), {
    true: 'ptc',
    false: 'standard',
    undefined: 'standard',
  });
  assert.ok(!catalog.db.prepare("SELECT 1 FROM sessions WHERE data LIKE '%programmaticTools%'").get());
  assert.deepEqual(desktopPatch({ programmaticTools: false }), {});
  assert.ok(!('programmaticTools' in desktopPrefs({ desktop: { programmaticTools: true } })));
  assert.equal(catalog.create(settings, { workspace: base }).agentMode, 'standard');
  assert.equal(catalog.create(settings).agentMode, 'ptc');
  assert.equal(catalog.create(settings, { kind: 'assistant' }).agentMode, undefined);
  assert.equal(catalog.create(settings, { kind: 'task' }).agentMode, undefined);
  assert.equal(catalog.create(settings, { parentId: 'child' }).agentMode, undefined);
  catalog.modes.define(definition);
  catalog.modes.setDefault(definition.id);
  const session = catalog.create(settings);
  catalog.modes.define({ ...definition, expectedVersion: 1, prompt: 'v2' });
  catalog.close();
  catalog = new PiCatalog(root);
  assert.equal(catalog.get(session.id).agentModeDefinition?.version, 1);
  assert.equal(catalog.create(settings).agentModeDefinition?.version, 2);
});

test('definitions use strict data, unique names, immutable builtins, revision checks and protected deletion', (t) => {
  const { root } = directory(t);
  const catalog = new PiCatalog(root);
  t.after(() => catalog.close());
  const modes = catalog.modes;
  for (const patch of [
    { id: 'ptc' },
    { id: 'bad/../id' },
    { name: 'ＰＴＣ模式' },
    { name: ' 标准模式 ' },
    { base: 'chat', tools: ['read'] },
    { base: 'minimal', tools: ['run_shell'] },
    { tools: ['codemode'] },
    { base: 'minimal', tools: ['web_search'] },
    ...['define_mode', 'mcp_call', 'read_skill', 'start_job', 'spawn_agent', 'browser_open'].map((tool) => ({
      base: 'standard',
      tools: [tool],
    })),
    { plugin: 'app.js' },
    { permission: 'allPermissions' },
    { prompt: ' ' },
    { prompt: 'x'.repeat(6001) },
    { actions: [] },
    { actions: [{ label: 'run', prompt: '/run' }] },
    { actions: [{ label: 'run', prompt: 'text', onClick: 'code' }] },
    { actions: [...definition.actions, ...definition.actions] },
    { expectedVersion: 1 },
  ])
    assert.throws(() => modes.define({ ...definition, ...patch }));
  assert.equal(modes.list().length, 3);
  modes.define(definition);
  assert.throws(() => modes.define(definition), /版本/);
  assert.throws(() => modes.define({ ...definition, expectedVersion: 1, tools: ['web_search'] }), /扩大/);
  assert.throws(() => modes.define({ ...definition, expectedVersion: 1, base: 'ptc' }), /扩大/);
  assert.throws(() => modes.remove('ptc'), /内置/);
  assert.throws(() => modes.setDefault('missing'), /找不到/);
  modes.setDefault(definition.id);
  const current = catalog.create(settings);
  assert.throws(() => modes.remove(definition.id), /默认/);
  modes.setDefault('ptc');
  assert.throws(() => modes.remove(definition.id), /仍有会话/);
  catalog.forget(current.id);
  modes.remove(definition.id);
  assert.equal(modes.list().length, 3);
});

type Call = { name: string; args: object };
async function workerFixture(t: TestContext) {
  const { base, workspace, root } = directory(t);
  const calls: (Call | string)[] = [];
  const sent: { tools: string[]; messages: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools, model, messages } = JSON.parse(body);
    sent.push({
      tools: (tools ?? []).map((tool: { function: { name: string } }) => tool.function.name).sort(),
      messages: JSON.stringify(messages),
    });
    const action = calls.shift() ?? 'done';
    const message =
      typeof action === 'string'
        ? { content: action }
        : {
            tool_calls: [
              {
                index: 0,
                id: 'call_' + sent.length,
                type: 'function',
                function: { name: action.name, arguments: JSON.stringify(action.args) },
              },
            ],
          };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { delta: { role: 'assistant', ...message }, finish_reason: null },
      { delta: {}, finish_reason: typeof action === 'string' ? 'stop' : 'tool_calls' },
    ])
      res.write(
        'data: ' + JSON.stringify({ id: 'fixture', model, choices: [{ index: 0, ...choice }] }) + '\n\n',
      );
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const worker = join(base, 'worker.mjs');
  writeFileSync(
    worker,
    `import 'tsx/esm'; await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`,
  );
  const host = new PiHost(
    root,
    worker,
    {
      get: () => settings,
      model: () => ({ model: 'fixture', baseUrl, apiKey: 'fixture-mode-key' }),
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  const coordinator = new Coordinator(host, {
    tools: () => [{ name: 'browser_open', description: 'browser', schema: { type: 'object' } }],
  } as unknown as DesktopActions);
  t.after(async () => {
    coordinator.close();
    await host.close();
    server.closeAllConnections();
    server.close();
  });
  const chat = host.create({ workspace });
  const change = (mode: string, id = chat.id) =>
    coordinator.agentMode({ type: 'agentMode', op: 'switch', mode, id });
  async function run(text: string, actions: Call[] = [], id = chat.id) {
    const before = sent.length;
    calls.push(...actions, 'done');
    host.send({ type: 'send', text, id });
    for (let i = 0; i < 500 && active(host.catalog.get(id)); i++) await delay(30);
    const view = host.view(id);
    assert.equal(view.session.status, 'idle', view.session.error ?? JSON.stringify(view.pending));
    assert.equal(sent.length - before, actions.length + 1);
    return { requests: sent.slice(before), messages: view.messages };
  }
  return { host, coordinator, chat, change, run, workspace };
}

test('real Pi switches tool registration on one transcript, rejects fabricated calls, and preserves independent permissions and work mode', async (t) => {
  const { host, coordinator, chat, workspace, change, run } = await workerFixture(t);
  const id = chat.id;
  assert.equal(coordinator.snapshot().defaultAgentMode, 'ptc');
  assert.equal(coordinator.snapshot().modes?.length, 2);
  assert.ok((await run('initial')).requests[0].tools.includes('codemode'));
  const { file, piSessionId } = chat;
  await change('standard');
  const standard = (await run('direct')).requests[0].tools;
  assert.ok(
    standard.includes('run_shell') && !standard.includes('codemode') && !standard.includes('define_mode'),
  );
  await host.update(id, { workMode: 'plan' });
  await change('ptc');
  assert.equal(chat.workMode, 'plan');
  await assert.rejects(change('create'), /普通 Work/);
  const planning = (await run('plan')).requests[0].tools;
  assert.ok(
    planning.includes('confirm_plan') && !planning.includes('run_shell') && !planning.includes('codemode'),
  );
  await host.update(id, { workMode: 'normal' });
  await assert.rejects(change('chat'), /找不到/);
  await assert.rejects(change('minimal'), /找不到/);
  host.catalog.modes.define({ ...definition, tools: ['academic_search', 'fetch_url', 'web_search'] });
  await change(definition.id);
  assert.throws(() => host.update(id, { workMode: 'goal' }), /目标/);
  await assert.rejects(coordinator.adopt(id, 'follow up'), /标准模式/);
  writeFileSync(join(workspace, 'AGENTS.md'), 'PRIVATE_PROJECT_INSTRUCTION');
  writeFileSync(join(workspace, 'secret.txt'), 'PRIVATE_CONTENT');
  const attempts = [
    { name: 'read', args: { path: 'secret.txt' } },
    { name: 'write', args: { path: 'bad', content: 'oops' } },
    { name: 'run_shell', args: { command: 'touch bad' } },
    { name: 'codemode', args: { code: 'return 4' } },
    ...[
      'confirm_plan',
      'read_skill',
      'mcp_call',
      'spawn_agent',
      'start_job',
      'browser_open',
      'define_mode',
    ].map((name) => ({ name, args: {} })),
  ];
  const result = await run('chat', attempts);
  for (const request of result.requests) {
    assert.deepEqual(
      request.tools.filter((name) => name !== 'remember'),
      ['academic_search', 'fetch_url', 'web_search'],
    );
    assert.doesNotMatch(request.messages, /PRIVATE_PROJECT_INSTRUCTION|PRIVATE_CONTENT/);
  }
  assert.ok(!existsSync(join(workspace, 'bad')));
  assert.equal(result.messages.filter((m) => m.role === 'tool' && m.error).length, attempts.length);
  assert.equal(chat.permission, 'ask');
  assert.equal(chat.piSessionId, piSessionId);
  assert.equal(chat.file, file);
  assert.ok(result.messages.some((m) => m.text === 'initial'));
  host.catalog.modes.define({
    ...definition,
    id: 'terminal-tools',
    name: '终端测试',
    tools: ['read_image', 'run_shell', 'show_image'],
  });
  await change('terminal-tools');
  const minimal = (await run('terminal')).requests[0];
  assert.deepEqual(minimal.tools, ['read_image', 'run_shell', 'show_image']);
  assert.doesNotMatch(minimal.messages, /PRIVATE_PROJECT_INSTRUCTION/);
});

test('real Pi previews drafts inside ordinary Work, trials with the bound model and saves only the tested revision', async t => {
  const { host, coordinator, chat, change, run, workspace } = await workerFixture(t);
  await assert.rejects(change('create'), /普通 Work/);
  const resources = createPiResources(join(workspace, 'fixture'));
  t.after(() => resources.close());
  let confirmed = 0;
  const service = new WorkSkillService(host, resources, () => {}, async () => { confirmed++; });
  const suggestion = await run('再核对行数', [{ name: 'suggest_skill', args: { reason: '重复核对了行数' } }]);
  const confirm = { op: 'confirm' as const, id: chat.id, reply: suggestion.messages.at(-1)!.id };
  assert.equal(confirmed, 0);
  await assert.rejects(service.handle({ ...confirm, reply: 'wrong' }), /变化/);
  await service.handle(confirm);
  assert.equal(confirmed, 1);
  assert.deepEqual(resources.library(), []);
  const recipe = {name: 'row-count', description: '统计行数', instructions: '按行计数', sample: 'a\nb'};
  const first = await run('请创建统计行数技能', [{name:'preview_skill',args:recipe}]);
  assert.ok(first.requests[0].tools.includes('preview_tool'));
  assert.ok(!first.requests[0].tools.includes('define_capability'));
  const draft = workPreview(host.view(chat.id));
  assert.ok(draft?.kind === 'skill');
  const context = { id: chat.id, reply: first.messages.at(-1)!.id };
  assert.deepEqual(resources.library(), []);
  await assert.rejects(service.handle({ ...context, op:'confirm' }), /原建议已失效/);
  await assert.rejects(service.handle({...context, op:'save', ticket:'fake'}), /试跑/);
  const trial = await service.handle({...context, op:'trial', draft});
  assert.ok(trial.status === 'trial');
  assert.equal(trial.output, 'done');
  assert.deepEqual(resources.library(), []);
  draft.recipe.instructions = 'different rule';
  await assert.rejects(service.handle({...context, reply:'stale', op:'save', ticket:trial.ticket}), /变化/);
  await service.handle({...context, op:'save', ticket:trial.ticket});
  assert.equal(resources.read().skills![0].instructions, recipe.instructions);
  await assert.rejects(service.handle({...context, op:'save', ticket:trial.ticket}), /试跑/);
  assert.equal(coordinator.snapshot().modes?.some(mode => mode.id === 'create'), false);
  const tool = {id:'twice', name:'双倍', description:'乘二', code:'return input * 2;',
    tests:[{input:1,expected:2},{input:0,expected:0}]};
  const next = await run('请制作双倍工具', [{name:'preview_tool',args:tool}]);
  const proposed = workPreview(host.view(chat.id));
  assert.ok(proposed?.kind === 'tool');
  const source = {id:chat.id,reply:next.messages.at(-1)!.id};
  const verified = await service.handle({...source,op:'trial',draft:proposed});
  assert.ok(verified.status === 'trial');
  assert.match(verified.output,/用例 2 通过/);
  assert.deepEqual(host.capabilities.list(),[]);
  await service.handle({...source,op:'save',ticket:verified.ticket});
  assert.equal((await host.capabilities.run({id:tool.id,input:5})).output,10);
  const invalid = {...tool, expectedVersion:1, code:'return 0;'};
  await assert.rejects(service.handle({...source,op:'trial',draft:{kind:'tool',tool:invalid}}), /原对话/);
  const revise = await run('请修改上次的工具', [{ name: 'preview_tool', args: invalid }]);
  const revision = { id: chat.id, reply: revise.messages.at(-1)!.id };
  await assert.rejects(service.handle({...revision,op:'trial',draft:{kind:'tool',tool:invalid}}), /failed/);
  assert.equal(host.capabilities.inspect(tool.id).version,1);
  const revised = { ...invalid, code:'return input + input;' };
  const checked = await service.handle({...revision,op:'trial',draft:{kind:'tool',tool:revised}});
  assert.ok(checked.status === 'trial');
  await service.handle({...revision,op:'save',ticket:checked.ticket});
  assert.equal(host.capabilities.inspect(tool.id).version,2);
});

test('real Pi runs only the pinned prompt and selected tools of existing custom modes', async (t) => {
  const { host, coordinator, workspace, change, run } = await workerFixture(t);
  host.catalog.modes.define(definition);
  assert.equal(coordinator.snapshot().modes?.find((m) => m.id === definition.id)?.version, 1);
  await coordinator.agentMode({ type: 'agentMode', op: 'default', mode: definition.id });
  const pinned = host.create({ workspace });
  assert.match(JSON.stringify(host.catalog.modes.inspect({id:definition.id})), /核对摘要/);
  host.catalog.modes.define({...definition, expectedVersion:1, prompt:'新版工作流程', tools:['fetch_url']});
  assert.equal(coordinator.snapshot().modes?.find((m) => m.id === definition.id)?.version, 2);
  assert.equal(pinned.agentModeDefinition?.version, 1);
  const old = (await run(definition.actions[0].prompt, [], pinned.id)).requests[0];
  assert.deepEqual(old.tools, ['academic_search', 'fetch_url']);
  assert.match(old.messages, /逐条核对原文/);
  await change(definition.id, pinned.id);
  const next = (await run('latest', [], pinned.id)).requests[0];
  assert.deepEqual(next.tools, ['fetch_url']);
  assert.match(next.messages, /新版工作流程/);
  assert.equal(pinned.agentModeDefinition?.version, 2);
  assert.deepEqual(pinned.agentModeDefinition?.actions, definition.actions);
});

test('upgrading removed modes preserves restricted transcripts, historical snapshots and default PTC', (t) => {
  const { root } = directory(t);
  let c = new PiCatalog(root);
  const sessionIds = ['chat', 'minimal'].map((id) => {
    const s = c.create(settings);
    s.agentMode = id;
    s.draft = 'keep';
    c.save(s);
    return s.id;
  });
  c.db.prepare('INSERT OR REPLACE INTO pi_default_mode VALUES(1,?)').run('minimal');
  c.db
    .prepare('INSERT INTO pi_modes VALUES(?,?)')
    .run(
      definition.id,
      JSON.stringify({ ...definition, base: 'chat', version: 3, tools: ['read', 'web_search'] }),
    );
  c.close();
  for (let i = 0; i < 2; i++) {
    c = new PiCatalog(root);
    assert.deepEqual(
      c.modes.list().map((m) => m.id),
      ['standard', 'ptc', 'create', definition.id],
    );
    assert.equal(c.modes.defaultId, 'ptc');
    const [web, shell] = sessionIds.map((id) => c.get(id));
    assert.equal(web.draft, 'keep');
    assert.deepEqual(c.modes.forSession(web)?.tools, ['web_search', 'academic_search', 'fetch_url']);
    assert.deepEqual(c.modes.forSession(shell)?.tools, ['run_shell', 'read_image', 'show_image']);
    assert.deepEqual(c.modes.get(definition.id).tools, ['web_search']);
    c.close();
  }
});
