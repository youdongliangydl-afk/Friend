import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { inspect } from './pi-sdk-boundary';

const root = resolve(import.meta.dirname, '..');

test('recognizes SDK mutations by type across aliases, assertions, reflection and loop keys', () => {
  // Parsed in memory only. This code never runs against an actual SDK object or directory.
  const findings = inspect(root, `
    import { Agent } from '@earendil-works/pi-agent-core';
    import type { AgentSession } from '@earendil-works/pi-coding-agent';
    import { resetApiProviders as changeGlobal } from '@earendil-works/pi-ai/compat';
    import { chmod as grant, open, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { install as replaceFetch, setGlobalDispatcher, setGlobalOrigin } from 'undici';
    declare const session: AgentSession;
    declare const limited: Pick<AgentSession, 'setCacheWarmingMode'>;
    limited.setCacheWarmingMode('off');
    declare const mapped: Pick<Agent, 'abort'>;
    mapped.abort = () => {};
    const a = session.agent;
    const b = a as any;
    b.prompt = () => {};
    (a.reset as any) = () => {};
    const { activeRun: run } = a as any;
    for (const key of ['steer', 'followUp'] as const) a[key] = () => {};
    Object.defineProperty(a, 'continue', { value() {} });
    Reflect.set(a, 'streamFunction', undefined);
    Object.assign(a, { transformContext: undefined });
    const queue = b.steeringQueue;
    (session.agent as any)['_state'];
    Reflect.get(a, 'followUpQueue');
    Agent.prototype.prompt = () => {};
    changeGlobal();
    replaceFetch();
    setGlobalDispatcher(undefined);
    setGlobalOrigin(undefined);
    const skill = { install() {} };
    skill.install();
    const location = join('node_modules', 'node-pty', 'helper');
    grant(location, 0o755);
    writeFile(new URL('../node_modules/dep/test.js', import.meta.url), 'x');
    open(location, 'w');
    open(location, 'r');
    const base = import.meta.resolve('@earendil-works/pi-coding-agent');
    import(new URL('./secret.js', base).href);
    import(new URL('./other.js', import.meta.url).href);
    session.setAutoRetryEnabled(false);
    session.subscribe(() => {});
    import('@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
    import('@earendil-works/pi-ai/api/openai-responses');
    const user = { prompt: '', steer: '', _state: 3 };
    user.prompt = 'agent.prompt = replacement';
    user['steer'] = user._state;
    // a.prompt = a.prompt;
  `);
  const list = (category: string) => findings.filter(f => f.category === category).map(f => f.detail).sort();
  assert.deepEqual(list('instanceMethod'), ['Agent.abort', 'Agent.continue', 'Agent.followUp', 'Agent.prompt', 'Agent.reset', 'Agent.steer']);
  assert.deepEqual(list('hookWrite'), ['Agent.streamFunction', 'Agent.transformContext']);
  assert.deepEqual(list('privateMember'), ['Agent._state', 'Agent.activeRun', 'Agent.followUpQueue', 'Agent.steeringQueue']);
  assert.deepEqual(list('globalWrite'), ['Agent.prototype.prompt', 'resetApiProviders']);
  assert.deepEqual(list('httpGlobal'), ['undici.install', 'undici.setGlobalDispatcher', 'undici.setGlobalOrigin']);
  assert.deepEqual(list('dependencyWrite'), ['chmod', 'open', 'writeFile']);
  assert.deepEqual(list('configuration'), ['setAutoRetryEnabled', 'setCacheWarmingMode']);
  assert.deepEqual(list('publicHook'), ['subscribe']);
  assert.deepEqual(list('privateImport'), [
    '@earendil-works/pi-coding-agent -> ./secret.js',
    '@earendil-works/pi-coding-agent/dist/core/extensions/loader.js',
  ]);
  assert.ok(list('publicImport').includes('@earendil-works/pi-ai/api/openai-responses'));
});

test('Friend uses public configuration and keeps compatibility exceptions local', () => {
  const results = inspect(root);
  const inCategory = (...categories: string[]) => results.filter(f => categories.includes(f.category));
  assert.deepEqual(inCategory('instanceMethod', 'hookWrite', 'privateMember', 'dependencyWrite', 'globalWrite', 'httpGlobal'), []);
  const names = (category: string) => inCategory(category).map(f => f.file + ' ' + f.detail).sort();

  // The session worker sets its own offline configuration before loading the SDK.
  assert.deepEqual(names('workerEnvironment'), [
    'src/pi/worker.ts PI_CODING_AGENT_DIR',
    'src/pi/worker.ts PI_CODING_AGENT_SESSION_DIR',
    'src/pi/worker.ts PI_OFFLINE',
  ]);
  const configurations = inCategory('configuration').map(f => f.detail);
  for (const name of ['createAgentSession', 'registerProvider', 'bindExtensions', 'setAutoRetryEnabled',
    'setAutoCompactionEnabled', 'setCacheWarmingMode', 'preflightResult', 'streamSimple', 'resourceLoader'])
    assert.ok(configurations.includes(name), 'Missing public Pi configuration: ' + name);
  assert.ok(inCategory('queueRead').some(f => f.detail === 'peekQueuedMessages'), 'Missing public queue observation');
  const hooks = inCategory('publicHook').map(f => f.detail);
  for (const name of ['subscribe', 'on.context_with_system', 'registerTool', 'on.session_before_compact'])
    assert.ok(hooks.includes(name), 'Missing public Pi hook: ' + name);

  // The only unexported runtime module avoids disk discovery. The worker loads the
  // unmodified SDK bundle. pi-worker-pack tests the resulting built module graph.
  assert.deepEqual(names('privateImport'), [
    'src/pi/inline-extensions.ts @earendil-works/pi-coding-agent -> ./core/extensions/loader.js',
  ]);
  const sdk = '../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js';
  assert.deepEqual(names('buildEntry'), ['scripts/pi-runtime.mjs ' + sdk]);
  const based = 'scripts/pi-build.mjs onResolve ';
  assert.deepEqual(names('buildResolver'), [
    based + /^@earendil-works\/pi-coding-agent$/ + ' -> ' + sdk,
    based + /^@earendil-works\/pi-ai\/api\/openai-completions$/ + ' -> ./openai-completions.mjs',
    // Exact public static utilities only. Worker pack checks their resulting
    // graph and requires providers and the official SDK to remain separate.
    based + /^(?:@earendil-works\/pi-ai(?:\/utils\/transcript|\/api\/simple-options)?|diff)$/ + ' -> <entry map>',
    based + /^@earendil-works\/pi-schema(?:\/formats)?$/ + ' -> <entry map>',
    based + /^typebox(?:\/value)?$/ + ' -> <entry map>',
    based + /^openai$/ + ' -> <package openai>',
  ].sort());
});
