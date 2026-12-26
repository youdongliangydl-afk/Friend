import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import { effectDigest, effectSpec, type EffectReceipt } from '../src/pi/tool-effect-contract';
import { installToolEffects, toolAuthorityDigest, type EffectScope } from '../src/pi/tool-effects';
import type { Pending, Settings } from '../src/pi/shared';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-effect-ledger-')));
  let catalog = new PiCatalog(root);
  const settings: Settings = {
    profiles: [],
    defaultMode: 'steer',
    permission: 'ask',
    webProvider: 'duckduckgo',
    webConfigured: false,
  };
  const session = catalog.create(settings);
  const sid = session.id;
  session.piSessionId = randomUUID();
  catalog.save(session);
  t.after(() => {
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  });
  const scope: EffectScope = {
    sid,
    workspace: session.workspace,
    intent: effectDigest('user-input'),
    authority: toolAuthorityDigest(session),
    current: () => true,
  };
  const spec = effectSpec('mcp_call', 'original', {
    server: 'local',
    tool: 'submit',
    arguments: { recipient: 'synthetic', body: 'do-not-store-this-body' },
  });
  const req: Pending = {
    kind: 'approval',
    callId: spec.callId,
    tool: spec.tool,
    id: randomUUID(),
    title: 'fixture',
    target: 'local/submit',
    detail: 'do-not-store-this-body',
    risk: 'external',
  };
  const claim = catalog.effects.reserve(scope, spec);
  assert.equal(claim.kind, 'reserved');
  const { operationId } = claim;
  const receipt: EffectReceipt = {
    operationId,
    callId: spec.callId,
    tool: spec.tool,
    status: 'ok',
    digest: effectDigest('receipt'),
  };
  return {
    get catalog() {
      return catalog;
    },
    get effects() {
      return catalog.effects;
    },
    reopen() {
      catalog.close();
      catalog = new PiCatalog(root);
    },
    rows: () => catalog.db.prepare('SELECT * FROM pi_tool_effects WHERE sid=? ORDER BY ordinal').all(sid),
    scope,
    spec,
    req,
    operationId,
    receipt,
    sid,
  };
}

test('the action ordinal is host-issued, canonical replay is safe and a changed call conflicts', (t) => {
  const f = fixture(t);
  const { scope, spec, req, receipt, operationId, sid } = f;
  const same = effectSpec('mcp_call', 'another', {
    arguments: { body: 'do-not-store-this-body', recipient: 'synthetic' },
    tool: 'submit',
    server: 'local',
  });
  assert.equal(same.signature, spec.signature);
  assert.equal(f.effects.reserve(scope, same).kind, 'blocked');
  assert.throws(() =>
    f.catalog.record(sid, { ...req, callId: same.callId }, 'user', true, { scope, operationId }),
  );
  assert.equal(f.catalog.unresolved(sid).length, 0);
  assert.equal(f.catalog.db.prepare('SELECT COUNT(*) AS n FROM decisions').get()?.n, 0);
  f.catalog.record(sid, req, 'user', true, { scope, operationId });
  assert.equal(f.effects.finish(scope, { ...receipt, callId: same.callId }).kind, 'blocked');
  assert.equal(f.effects.finish({ ...scope, intent: 'wrong' }, receipt).kind, 'blocked');
  assert.equal(f.effects.finish({ ...scope, authority: 'stale' }, receipt).kind, 'blocked');
  assert.equal(f.effects.finish(scope, { ...receipt, operationId: 'invented' }).kind, 'blocked');
  assert.equal(f.rows()[0].state, 'running');
  for (const args of [{ other: 42 }, { operationId }]) {
    const changed = effectSpec('mcp_call', spec.callId, { server: 'local', tool: 'submit', arguments: args });
    assert.equal(f.effects.reserve(scope, changed).kind, 'blocked');
  }
  assert.equal(f.effects.finish(scope, receipt).kind, 'recorded');
  assert.equal(f.catalog.unresolved(sid).length, 0);
  for (let i = 0; i < 2; i++) {
    f.reopen();
    assert.deepEqual(f.effects.reserve(scope, { ...spec, callId: 'replay-' + i }), {
      kind: 'observed',
      operationId,
    });
    assert.equal(f.rows().length, 1);
    assert.equal(f.rows()[0].state, 'done');
  }
  assert.doesNotMatch(JSON.stringify(f.rows()), /do-not-store-this-body|synthetic/);
  const next = { ...scope, intent: effectDigest('new-explicit-input') };
  const fresh = f.effects.reserve(next, spec);
  assert.equal(fresh.kind, 'reserved');
  assert.notEqual(fresh.operationId, operationId);
  assert.throws(() =>
    f.catalog.record(sid, req, 'user', true, { scope: next, operationId: fresh.operationId }),
  );
  assert.equal(f.rows()[1].state, 'prepared');
  assert.equal(f.rows()[1].approval, null);
});

test('MCP error, stale message projection and lost acknowledgements cannot clear a durable placeholder', (t) => {
  const f = fixture(t);
  const { scope, spec, req, operationId, sid, receipt } = f;
  f.catalog.record(sid, req, 'user', true, { scope, operationId });
  for (const outcome of ['error', 'conflict', 'rejected', 'cancelled', 'unknown', 'ok'] as const) {
    f.catalog.receipt(sid, {
      id: randomUUID(),
      role: 'tool',
      at: 0,
      text: 'uncorrelated history',
      outcome,
      tool: spec.tool,
      callId: spec.callId,
    });
    assert.equal(f.catalog.unresolved(sid)[0].id, req.id);
  }
  assert.equal(f.effects.finish(scope, { ...receipt, status: 'error' }).kind, 'blocked');
  assert.equal(f.rows()[0].state, 'unknown');
  for (let i = 0; i < 2; i++) {
    f.reopen();
    assert.equal(
      f.effects.reserve({ ...scope, intent: 'new' + i }, { ...spec, callId: 'next' + i }).kind,
      'blocked',
    );
    assert.throws(() => f.catalog.verified(sid, 'stale'));
    assert.throws(() => f.catalog.verified(sid, operationId));
    assert.equal(f.catalog.unresolved(sid)[0].id, req.id);
    assert.equal(f.rows().length, 1);
  }
  f.catalog.verified(sid, req.id);
  assert.equal(f.rows()[0].state, 'verified');
  assert.equal(f.effects.finish(scope, receipt).kind, 'blocked');
  assert.equal(f.effects.reserve(scope, { ...spec, callId: 'not-a-new-intent' }).kind, 'blocked');
  assert.equal(f.effects.reserve({ ...scope, intent: 'new-explicit' }, spec).kind, 'reserved');
});

test('reopening, schema installation and forgetting are idempotent, never replay or retain effect bindings', (t) => {
  const f = fixture(t);
  const { scope, req, sid, operationId } = f;
  f.catalog.record(sid, req, 'user', true, { scope, operationId });
  for (let i = 0; i < 2; i++) {
    f.reopen();
    installToolEffects(f.catalog.db);
    assert.equal(f.rows()[0].state, 'unknown');
    assert.equal(f.catalog.unresolved(sid).length, 1);
  }
  f.catalog.forget(sid);
  f.reopen();
  assert.equal(f.rows().length, 0);
  for (const table of ['pi_tool_attempts', 'external_calls', 'decisions'])
    assert.equal(f.catalog.db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE sid=?').get(sid)?.n, 0);
});

test('a positive isolated nonpublication receipt is distinct from an arbitrary command failure', (t) => {
  const f = fixture(t);
  const { sid, scope } = f;
  for (const isolatedProject of [false, true]) {
    const command = 'synthetic build ' + isolatedProject;
    const spec = effectSpec('run_shell', randomUUID(), { command });
    const current = { ...scope, isolatedProject };
    const claim = f.effects.reserve(current, spec);
    assert.equal(claim.kind, 'reserved');
    f.catalog.record(
      sid,
      { ...f.req, id: randomUUID(), tool: 'run_shell', risk: 'execute', callId: spec.callId },
      'user',
      true,
      { scope: current, operationId: claim.operationId },
    );
    f.effects.finish(current, {
      ...f.receipt,
      tool: spec.tool,
      callId: spec.callId,
      operationId: claim.operationId,
      status: 'error',
      isolatedUnpublished: true,
    });
    const next = f.effects.reserve(current, { ...spec, callId: randomUUID() });
    assert.equal(next.kind, isolatedProject ? 'reserved' : 'blocked');
    if (!isolatedProject) {
      assert.equal(
        f.effects.reserve(current, effectSpec('start_job', 'background', { command })).kind,
        'blocked',
      );
      assert.equal(
        f.effects.reserve(current, effectSpec('run_shell', 'independent', { command: 'independent' })).kind,
        'reserved',
      );
    }
  }
});
