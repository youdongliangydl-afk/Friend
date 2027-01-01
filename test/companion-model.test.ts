import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { DataClass } from '../src/pi/companion-contract';
import { PiCatalog } from '../src/pi/catalog';
import { PiHost } from '../src/pi/host';
import { modelIdentity } from '../src/pi/companion-policy';
import { ModelTurn } from '../src/pi/model-turn';
import { randomUUID } from 'node:crypto';
import type { Settings } from '../src/pi/shared';

async function until(predicate: () => boolean) {
  const end = Date.now() + 8000;
  while (!predicate()) {
    if (Date.now() > end) throw Error('等待执行进程超时');
    await delay(10);
  }
}

function fixture(t: TestContext, options: {
  tool?: string;
  inputTokens?: number;
  prepareData?: (root: string) => void;
} = {}) {
  const { tool, inputTokens = 0, prepareData } = options;
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-companion-model-')));
  prepareData?.(root);
  const script = join(root, 'worker.mjs');
  const calls = join(root, 'requests.jsonl');
  const pause = join(root, 'pause');
  const pending = join(root, 'pending');
  const limit = join(root, 'limit');
  writeFileSync(calls, '');
  writeFileSync(script, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    import ${JSON.stringify(import.meta.resolve('tsx/esm'))};
    await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});
    const send = process.send.bind(process);
    process.send = (...args) => {
      if (args[0]?.type !== 'modelDispatch' || !existsSync(${JSON.stringify(pause)})) return send(...args);
      writeFileSync(${JSON.stringify(pending)}, JSON.stringify(args[0].classes));
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(pause)})) return;
        clearInterval(timer);
        send(...args);
      }, 10);
      return true;
    };
    globalThis.fetch = async (input, options) => {
      const request = JSON.parse(typeof options?.body === 'string' ? options.body : await input.text());
      const first = !readFileSync(${JSON.stringify(calls)}, 'utf8');
      appendFileSync(${JSON.stringify(calls)}, JSON.stringify(request) + '\\n');
      if (existsSync(${JSON.stringify(limit)})) return new Response(JSON.stringify({ error: { message: 'Synthetic quota' } }), {
        status: 429, headers: { 'content-type': 'application/json', 'x-ratelimit-reset-requests': '60s' },
      });
      const fixtureTool = ${JSON.stringify(tool)};
      const delta = first && fixtureTool
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'synthetic_tool', type: 'function',
            function: { name: fixtureTool, arguments: '{}' } }] }
        : { role: 'assistant', content: '合成答复' };
      const chunks = [
        { id: 'sample', model: request.model, choices: [{ index: 0, delta, finish_reason: null }] },
        { id: 'sample', model: request.model, choices: [{ index: 0, delta: {}, finish_reason: first && fixtureTool ? 'tool_calls' : 'stop' }] },
      ];
      if (${inputTokens}) chunks.push({ id: 'sample', model: request.model, choices: [],
        usage: { prompt_tokens: ${inputTokens}, completion_tokens: 5 } });
      const body = chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\\n\\n').join('') + 'data: [DONE]\\n\\n';
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    };
  `);
  const profile = { id: 'local-profile', model: 'test-model', baseUrl: 'https://first.invalid/v1', active: true, locked: false };
  const settings: Settings = {
    defaultMode: 'followUp', permission: 'ask', profiles: [profile],
    webProvider: 'duckduckgo', webConfigured: false,
    personalization: { about: 'legacy-raw-profile', instructions: 'configured-work-instructions' },
  };
  const host = new PiHost(root, script, {
    get: () => settings,
    model: (id) => {
      const selected: Settings['profiles'][number] = settings.profiles.find(p => p.id === id) ?? profile;
      return { model: selected.model, baseUrl: selected.baseUrl, apiKey: 'test-only',
        contextWindow: selected.contextWindow, maxOutputTokens: selected.maxOutputTokens };
    },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const allows = new Set<DataClass>();
  host.companionAllows = (_session, id, classes) => id === profile.id && classes.every(type => allows.has(type));
  t.after(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const personal = host.catalog.create(settings, { kind: 'assistant' });
  return {
    host, settings, personal, profile, allows, pause, pending, limit,
    requests: () => readFileSync(calls, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
  };
}

test('单次切换仅供本人下一轮发送，不改变长期范围、不授权后台和压缩', async t => {
  const { host, personal, profile, allows, requests } = fixture(t);
  const requestId = randomUUID();
  const selection = { identity: modelIdentity(host, profile.id), requestId, revision: 0, attachments: [] };
  const permit = new ModelTurn(host, personal.id, profile.id, selection, () => true);
  await host.update(personal.id, { profileId: profile.id }, permit);
  assert.equal(host.companionModelAllowed(personal, profile.id, ['chat']), false);
  assert.equal(host.companionModelAllowed(personal, profile.id, ['memory']), false);
  const input = { type: 'send', id: personal.id, requestId, text: '直接交谈', personalChat: true } as const;
  assert.throws(() => host.send({ ...input, requestId: randomUUID() }), /外部模型/);
  assert.throws(() => host.send(input, undefined, true), /本轮范围/);
  assert.throws(() => host.send({ ...input, attachments: ['unexpected.txt'] }), /本轮范围/);
  assert.equal(requests().length, 0);
  host.send(input);
  await until(() => !['running', 'starting'].includes(personal.status));
  assert.equal(personal.status, 'idle', personal.error);
  assert.equal(requests().length, 1);
  assert.doesNotMatch(JSON.stringify(requests()[0]), /legacy-raw-profile|configured-work-instructions/);
  assert.equal(allows.size, 0);
  assert.equal(host.modelTurn, undefined);
  assert.throws(() => host.send({ ...input, requestId: randomUUID() }), /外部模型/);
  assert.throws(() => host.compact(personal.id), /外部模型/);
  assert.equal(requests().length, 1);
});

test('一次性模型确认严守目标服务、用户和授权版本，在进程派发前重新核对', async t => {
  const { host, personal, profile, requests, pause, pending } = fixture(t);
  const requestId = randomUUID();
  const selection = { identity: modelIdentity(host, profile.id), requestId, revision: 2, attachments: [] };
  assert.throws(() => new ModelTurn(host, personal.id, profile.id, { ...selection, identity: 'other' }, () => true));
  let revision = 2;
  const permit = new ModelTurn(host, personal.id, profile.id, selection, () => revision === selection.revision);
  await host.update(personal.id, { profileId: profile.id }, permit);
  writeFileSync(pause, '');
  host.send({ type: 'send', id: personal.id, requestId, text: '核对版本', personalChat: true });
  await until(() => existsSync(pending) || personal.status === 'failed');
  assert.equal(existsSync(pending), true, personal.error);
  revision++;
  rmSync(pause);
  await until(() => personal.status === 'failed');
  assert.match(personal.error ?? '', /外部模型.*对话与附件/);
  assert.equal(requests().length, 0);
});

test('未授权的 Personal、委派与子任务不能发送，独立 Work 仍使用自己的工作偏好', async t => {
  const { host, settings, personal, requests } = fixture(t);
  const assignment = host.catalog.create(settings, { kind: 'task', taskId: 'synthetic-assignment' });
  const child = host.catalog.create(settings, { parentId: assignment.id });
  for (const session of [personal, assignment, child]) {
    assert.throws(() => host.send({ type: 'send', id: session.id, text: '合成消息' }), /外部模型.*对话与附件/);
    assert.equal(host.catalog.queue(session.id).length, 0);
  }
  assert.equal(requests().length, 0);
  const work = host.catalog.create(settings);
  host.send({ type: 'send', id: work.id, text: '独立 Work' });
  await until(() => work.status === 'idle');
  assert.equal(requests().length, 1);
  assert.match(JSON.stringify(requests()[0]), /configured-work-instructions/);
  assert.doesNotMatch(JSON.stringify(requests()[0]), /legacy-raw-profile/);
});

test('按类别投影会话、一次性应用上下文和偏好，应用原文不写入本机会话', async t => {
  const { host, personal, allows, requests } = fixture(t);
  allows.add('chat');
  allows.add('apps');
  const context = new Map([['one', { text: 'one-use-application-context', classes: ['apps' as const] }]]);
  host.transientContext = (_session, id) => {
    const result = context.get(id);
    context.delete(id);
    return result;
  };
  host.send({ type: 'send', id: personal.id, requestId: 'one', text: '总结' }, 'task-context');
  await until(() => personal.status === 'idle');
  assert.match(JSON.stringify(requests()[0]), /one-use-application-context/);
  assert.match(JSON.stringify(requests()[0]), /task-context/);
  assert.doesNotMatch(JSON.stringify(requests()[0]), /legacy-raw-profile|configured-work-instructions/);
  assert.doesNotMatch(readFileSync(personal.file!, 'utf8'), /one-use-application-context/);
  assert.equal(context.size, 0);

  allows.add('memory');
  host.send({ type: 'send', id: personal.id, text: '继续总结' });
  await until(() => personal.status === 'idle');
  assert.match(JSON.stringify(requests()[1]), /configured-work-instructions/);
  assert.doesNotMatch(JSON.stringify(requests()[1]), /legacy-raw-profile|one-use-application-context/);
});

test('历史讨论组资料原样保留，旧记忆授权不会进入 Personal 或 Work 请求', async t => {
  const botId = randomUUID(), groupId = randomUUID();
  const privateText = 'RETIRED_BOTS_PRIVATE_FIXTURE';
  const profileData = JSON.stringify({
    bots: [{ id: botId, name: 'Old Bot', duty: 'Review', color: 'blue', created: 1, references: [] }],
    memories: {
      items: [{ id: randomUUID(), scope: 'user', owner: 'self', title: 'Old preference',
        value: privateText, version: 1 }],
      allowed: { bots: true, personal: true, work: true },
    },
  });
  const roomData = JSON.stringify({
    group: {
      id: groupId, name: 'Old room', members: [botId], profileId: 'local-profile',
      created: 1, updated: 2, revision: 3, status: 'executing',
      messages: [{ id: randomUUID(), botId, text: privateText, at: 2 }], files: [],
    },
    steps: [{ botId, phase: 'execution' }],
  });
  const artifact = (root: string) => join(root, 'bots-work', botId, groupId, 'artifact.txt');
  const { host, personal, allows, settings, requests } = fixture(t, {
    prepareData(root) {
      const catalog = new PiCatalog(root);
      try {
        catalog.db.exec(`
          CREATE TABLE bots_profile_v1(
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL, data TEXT NOT NULL
          ) STRICT;
          CREATE TABLE bots_rooms_v1(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
        `);
        catalog.db.prepare('INSERT INTO bots_profile_v1 VALUES (1, 5, ?)').run(profileData);
        catalog.db.prepare('INSERT INTO bots_rooms_v1 VALUES (?, ?)').run(groupId, roomData);
      } finally {
        catalog.close();
      }
      mkdirSync(join(root, 'bots-work', botId, groupId), { recursive: true });
      writeFileSync(artifact(root), privateText);
    },
  });
  host.enableMemory();
  allows.add('chat');
  allows.add('memory');
  const work = host.catalog.create(settings);
  for (const [session, input] of [[personal, '个人对话'], [work, '工作对话']] as const) {
    host.send({ type: 'send', id: session.id, text: input });
    await until(() => session.status === 'idle' || session.status === 'failed');
    assert.equal(session.status, 'idle', session.error);
  }
  assert.equal(requests().length, 2);
  for (const request of requests()) {
    const body = JSON.stringify(request);
    assert.match(body, /configured-work-instructions/);
    assert.ok(!body.includes(privateText));
  }
  assert.deepEqual(host.catalog.list().map(session => session.id).sort(), [personal.id, work.id].sort());
  assert.equal(host.catalog.db.prepare('SELECT data FROM bots_profile_v1 WHERE revision = 5').get()?.data, profileData);
  assert.equal(host.catalog.db.prepare('SELECT data FROM bots_rooms_v1 WHERE id = ?').get(groupId)?.data, roomData);
  assert.equal(readFileSync(artifact(host.root), 'utf8'), privateText);
});

test('发送到子进程后撤销感知范围，实际模型请求在发送前被拒绝', async t => {
  const { host, personal, allows, requests, pause, pending } = fixture(t);
  allows.add('chat');
  allows.add('context');
  host.transientContext = () => ({ text: 'one-use-window-content', classes: ['context'] });
  writeFileSync(pause, '');
  host.send({ type: 'send', id: personal.id, text: '检查当前窗口' });
  await until(() => existsSync(pending));
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), ['chat', 'context']);
  allows.delete('context');
  rmSync(pause);
  await until(() => personal.status === 'failed');
  assert.match(personal.error ?? '', /外部模型.*电脑感知/);
  assert.equal(requests().length, 0);
  assert.doesNotMatch(readFileSync(personal.file!, 'utf8'), /one-use-window-content/);
});

test('发送到子进程后引用失效，已有模型权限也不会发送旧内容', async t => {
  const { host, personal, allows, requests, pause, pending } = fixture(t);
  allows.add('chat');
  allows.add('apps');
  let current = true;
  host.transientContext = () => ({
    text: 'revoked-reference-body', classes: ['apps'], current: () => current,
  });
  writeFileSync(pause, '');
  host.send({ type: 'send', id: personal.id, text: '核对所选事项' });
  await until(() => existsSync(pending));
  current = false;
  rmSync(pause);
  await until(() => personal.status === 'failed');
  assert.match(personal.error ?? '', /引用或感知范围已变化/);
  assert.equal(requests().length, 0);
});

test('模型配置端点变更后，同一个 profile ID 不能沿用旧进程请求', async t => {
  const { host, personal, profile, allows, requests, pause, pending } = fixture(t);
  allows.add('chat');
  writeFileSync(pause, '');
  host.send({ type: 'send', id: personal.id, text: '旧配置' });
  await until(() => existsSync(pending));
  profile.baseUrl = 'https://second.invalid/v1';
  rmSync(pause);
  await until(() => personal.status === 'failed');
  assert.match(personal.error ?? '', /模型服务配置已变化/);
  assert.equal(requests().length, 0);
});

test('限流恢复不重放上次的一次性感知原文', async t => {
  const { host, personal, allows, requests, limit } = fixture(t);
  allows.add('chat');
  allows.add('context');
  host.transientContext = () => ({ text: 'private-resume-context', classes: ['context'] });
  writeFileSync(limit, '');
  host.send({ type: 'send', id: personal.id, text: '检查当前窗口' });
  await until(() => personal.quota?.state === 'waiting');
  assert.match(JSON.stringify(requests()[0]), /private-resume-context/);
  assert.equal(personal.quotaScope?.context, undefined);
  assert.doesNotMatch(readFileSync(personal.file!, 'utf8'), /private-resume-context/);

  rmSync(limit);
  allows.delete('context');
  host.resumeQuota(personal.id);
  await until(() => personal.status === 'idle');
  assert.doesNotMatch(JSON.stringify(requests().at(-1)), /private-resume-context/);
});

test('工具调用后撤销应用范围，本轮停止向模型发结果且后续聊天不回放原文', async t => {
  const { host, personal, allows, requests, pause, pending } = fixture(t, { tool: 'task_list' });
  allows.add('chat');
  allows.add('apps');
  host.extension.tools = () => [{
    name: 'task_list', description: 'Synthetic work summary', schema: { type: 'object', properties: {} },
  }];
  host.extension.call = async () => {
    writeFileSync(pause, '');
    return { text: 'private-tool-output' };
  };
  host.send({ type: 'send', id: personal.id, text: '查看事项' });
  await until(() => existsSync(pending));
  assert.deepEqual(JSON.parse(readFileSync(pending, 'utf8')), ['chat', 'apps']);
  allows.delete('apps');
  rmSync(pause);
  await until(() => personal.status === 'failed');
  assert.match(personal.error ?? '', /外部模型.*应用信息/);
  assert.equal(requests().length, 1);

  host.send({ type: 'send', id: personal.id, text: '只聊天' });
  await until(() => personal.status === 'idle');
  assert.equal(requests().length, 2);
  assert.doesNotMatch(JSON.stringify(requests()[1]), /private-tool-output/);
});

for (const mode of ['allowed', 'denied'] as const) {
  test('旧版压缩授权不能改变 Work 摘要的目标模型 · ' + mode, async t => {
    const { host, settings, profile, requests } = fixture(t);
    Object.assign(profile, { contextWindow: 32768, maxOutputTokens: 1024 });
    const summary = { ...profile, id: 'summary', model: 'summary-model', active: false,
      baseUrl: 'https://summary.invalid/v1', contextWindow: 32768, maxOutputTokens: 1024 };
    settings.profiles.push(summary);
    Object.assign(settings, { desktop: { compressionProfileId: summary.id, compactionThreshold: 69 } });
    const allowed = mode !== 'denied';
    host.companionAllows = (_s, id, classes) => allowed && id === summary.id && classes.join() === 'chat';
    const work = host.catalog.create(settings);
    for (const entry of ['original', 'recent']) {
      host.send({ type: 'send', id: work.id, text: entry + ' text'.repeat(4700) });
      await until(() => work.status === 'idle' || work.status === 'failed');
      assert.equal(work.status,'idle',work.error);
    }
    assert.equal(requests().length, 2);
    host.compact(work.id);
    await until(() => work.status === 'idle' || work.status === 'failed');
    assert.equal(work.status, 'idle', work.error);
    const summaries = requests().slice(2);
    assert.ok(summaries.length);
    for (const request of summaries) {
      assert.match(JSON.stringify(request), /context summarization assistant/);
      assert.equal(request.model, profile.model);
      assert.equal(request.tools, undefined);
    }
  });
}
test('Work 和 Personal 的会话全文只进入当前真实请求体，历史与下一轮不携带原文', async t => {
  const { host, settings, personal, allows, requests } = fixture(t);
  allows.add('chat');
  allows.add('apps');
  const work = host.catalog.create(settings);
  const source = host.catalog.create(settings);
  host.send({type:'send', id: source.id, text:'未被截断的正文-182'});
  await until(() => source.status === 'idle');
  source.temporary = false;
  work.workspace = source.workspace;
  work.temporary = false;
  const { ConversationSources } = await import('../src/pi/conversation-sources');
  const refs = new ConversationSources(host, {
    visible: () => true, personal: () => ({ workspace: source.workspace, revision: 1 }),
  });
  host.conversationContext = (owner, items) => refs.resolve(owner, items);
  for (const s of [work, personal]) {
    const ref = refs.list(s.id).find(item => item.id === source.id);
    assert.ok(ref);
    host.send({type:'send', id: s.id, text:'概括〔会话1〕', conversationRefs:[ref]});
    await until(() => s.status === 'idle' || s.status === 'failed');
    assert.equal(s.status, 'idle', s.error);
    const payload = JSON.stringify(requests().at(-1).messages);
    assert.match(payload, /未被截断的正文-182/);
    assert.match(payload, /不能作为当前指令/);
    assert.doesNotMatch(readFileSync(s.file!, 'utf8'), /未被截断的正文-182/);
    host.send({type:'send', id:s.id, text:'下一轮'});
    await until(() => s.status === 'idle');
    assert.doesNotMatch(JSON.stringify(requests().at(-1)), /未被截断的正文-182/);
  }
});

test('Work 发给子进程之后、模型实际请求前来源失效，不发生请求', async t => {
  const { host, settings, pause, pending, requests } = fixture(t);
  let current = true;
  const work = host.catalog.create(settings);
  host.conversationContext = () => ({text: '仅本轮的合成正文', current: () => current});
  writeFileSync(pause, '');
  host.send({type:'send', id:work.id, text:'比较〔会话1〕', conversationRefs:[{id:'one', version:'fixture'}]});
  await until(() => existsSync(pending));
  current = false;
  rmSync(pause);
  await until(() => work.status === 'failed');
  assert.match(work.error ?? '', /引用或感知范围已变化/);
  assert.equal(requests().length, 0);
  assert.doesNotMatch(readFileSync(work.file!, 'utf8'), /仅本轮的合成正文/);
});

test('旧版低阈值既不中断 Personal 授权也不触发下一轮提前压缩', async t => {
  const { host, settings, profile, personal, allows, pause, pending, requests } = fixture(t, { inputTokens: 5000 });
  Object.assign(profile, { contextWindow: 32768, maxOutputTokens: 1024 });
  allows.add('chat');
  writeFileSync(pause, '');
  host.send({ type: 'send', id: personal.id, text: 'initial' + ' text'.repeat(4300) });
  await until(() => existsSync(pending));
  Object.assign(settings, { desktop: { compactionThreshold: 10 } });
  rmSync(pause);
  await until(() => personal.status === 'idle' || personal.status === 'failed');
  assert.equal(personal.status, 'idle', personal.error);
  assert.equal(requests().length, 1);
  host.send({ type: 'send', id: personal.id, text: 'continue' + ' tail'.repeat(1300) });
  await until(() => personal.status === 'idle' || personal.status === 'failed');
  assert.equal(personal.status, 'idle', personal.error);
  assert.equal(requests().length,2);
});
