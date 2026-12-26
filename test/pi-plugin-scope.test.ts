import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AssistantPlugins, resourceSignature, scopedResources } from '../src/pi/plugin-scope';
import type { PiResources } from '../src/pi/resources';
import { assistantMcpHint } from '../src/pi/tool-mcp';

const owner = 'owner';
const resources: PiResources = {
  skills: [
    {
      name: 'outline',
      description: 'Outline',
      scope: 'global',
      enabled: true,
      sha256: 'a'.repeat(64),
      instructions: 'Draft an outline.',
    },
  ],
  mcpServers: [
    {
      name: 'catalog',
      source: 'global',
      exposure: 'deferred',
      transport: { type: 'stdio', command: 'fixture', env: { TOKEN: 'unique-fixture-secret' } },
    },
  ],
};

test('Personal discovery exposes only the enabled connector names, never configuration or untrusted names',()=>{
  assert.equal(assistantMcpHint(scopedResources(resources,'assistant').mcpServers??[]),undefined);
  assert.equal(assistantMcpHint([{source:'project',name:'outside'},{source:'global',name:'prompt injection'}]),undefined);
  const selected=scopedResources(resources,'assistant',{servers:{catalog:true},skills:{}});
  const hint=assistantMcpHint([...selected.mcpServers!,{source:'project',name:'outside'}])!;
  assert.match(hint,/\["catalog"\]/);
  assert.match(hint,/tool_search.*mcp_call/);
  assert.doesNotMatch(hint,/outside|fixture|TOKEN|stdio/);
});

test('assistant plugins preserve defaults and isolate independent overrides', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new AssistantPlugins(db);
  const config = (kind: 'skill' | 'mcp', name: string, enabled: boolean | null) =>
    store.set(owner, { type: 'assistantPlugin', id: owner, kind, name, enabled }, resources);
  const selected = (scope: 'assistant' | 'managed' | 'ordinary') =>
    scopedResources(resources, scope, store.policy(owner, resources));
  assert.deepEqual(selected('assistant'), {});
  assert.deepEqual(selected('managed'), resources);
  assert.deepEqual(selected('ordinary'), resources);
  config('skill', 'outline', true);
  assert.deepEqual(selected('assistant'), { skills: resources.skills });
  assert.deepEqual(selected('managed'), resources);
  config('mcp', 'catalog', false);
  assert.deepEqual(selected('managed'), { skills: resources.skills });
  assert.deepEqual(selected('ordinary'), resources);
  config('skill', 'outline', false);
  assert.deepEqual(selected('assistant'), {});
  assert.deepEqual(selected('managed'), {});
  config('mcp', 'catalog', null);
  assert.deepEqual(selected('managed'), { mcpServers: resources.mcpServers });
  assert.throws(() => config('mcp', 'missing', true), /尚未安装/);
  assert.deepEqual(scopedResources(resources, 'assistant', store.policy('new-owner', resources)), {});
  assert.deepEqual(scopedResources(resources, 'managed', store.policy('new-owner', resources)), resources);
});

test('reopening retains grants for the exact resource revision without exposing any configuration', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new AssistantPlugins(db);
  store.set(
    owner,
    { type: 'assistantPlugin', id: owner, kind: 'mcp', name: 'catalog', enabled: true },
    resources,
  );
  const reopened = new AssistantPlugins(db);
  const policy = reopened.policy(owner, resources);
  assert.equal(JSON.stringify(policy), '{"skills":{},"servers":{"catalog":true}}');
  assert.deepEqual(scopedResources(resources, 'assistant', policy), { mcpServers: resources.mcpServers });
  const changed = structuredClone(resources);
  changed.mcpServers![0].transport = { type: 'stdio', command: 'replacement' };
  assert.notEqual(resourceSignature(changed), resourceSignature(resources));
  assert.deepEqual(scopedResources(changed, 'assistant', reopened.policy(owner, changed)), {});
  reopened.prune(owner, changed);
  assert.deepEqual(scopedResources(resources, 'assistant', reopened.policy(owner, resources)), {});
});
