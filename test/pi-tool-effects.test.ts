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

for (const fault of ['none', 'other-operation', 'damaged', 'revoked', 'ordinary'] as const) {
  test('A06 an isolated project conflict needs an exact unpublished journal / ' + fault, async (t) => {
    const f = fixture(t);
    const { writeFileSync, readFileSync } = await import('node:fs');
    const { effectReceipt } = await import('../src/pi/tool-effect-contract');
    const { executeProject } = await import('../src/tools/project-integration');
    const scope = { ...f.scope, isolatedProject: fault !== 'ordinary' };
    const spec = effectSpec('run_shell', 'test-call', { command: 'test' });
    const claim = f.effects.reserve(scope, spec);
    assert.equal(claim.kind, 'reserved');
    const { operationId } = claim;
    f.catalog.record(
      f.sid,
      { ...f.req, id: randomUUID(), tool: spec.tool, risk: 'execute', callId: spec.callId },
      'user',
      true,
      { scope, operationId },
    );
    const original = join(scope.workspace, 'shared.txt');
    writeFileSync(original, 'old');
    const execution = {
      recoveryRoot: join(f.catalog.root, 'project-recovery', scope.sid),
      effectOperation: fault === 'other-operation' ? effectDigest('elsewhere') : operationId,
    };
    const { change } = await executeProject(
      execution,
      scope.workspace,
      new AbortController().signal,
      async (project) => {
        writeFileSync(join(project.draft, 'shared.txt'), 'candidate');
        return true;
      },
      () => true,
      () => false,
    );
    assert.equal(change.status, 'conflict');
    assert.ok(change.recoveryRecord);
    if (fault === 'damaged') writeFileSync(join(change.recovery!, 'journal.json'), '{}');
    if (fault === 'revoked') scope.current = () => false;
    const receipt = effectReceipt({
      operationId,
      tool: spec.tool,
      callId: spec.callId,
      status: 'conflict',
      projectChange: change,
    })!;
    assert.equal(f.effects.finish(scope, receipt, fault !== 'revoked').kind, 'recorded');
    for (let n = 0; n < 3; n++) {
      if (n) f.reopen();
      assert.equal(readFileSync(original, 'utf8'), 'old');
      assert.equal(readFileSync(join(change.recovery!, 'draft', 'shared.txt'), 'utf8'), 'candidate');
      assert.equal(f.catalog.unresolved(scope.sid).length, fault === 'none' ? 0 : 1);
      const duplicate = f.effects.reserve(scope, { ...spec, callId: 'again-' + n });
      assert.equal(duplicate.kind, 'blocked');
      if (fault === 'none') assert.equal(duplicate.status, 'conflict');
    }
  });
}

test('A06 only an ended recognized build can coexist with a separate repair, never with a command retry', async (t) => {
  const { effectReceipt } = await import('../src/pi/tool-effect-contract');
  for (const variant of ['exit', 'timed-out', 'arbitrary', 'changed', 'revoked', 'no-exit', 'wrong-cwd']) {
    const f = fixture(t);
    const command = variant === 'arbitrary' ? 'make build; echo done' : 'make build';
    const raw = variant === 'changed' ? 'other' : command;
    const approvalId = randomUUID();
    const spec = effectSpec('run_shell', 'first', { command: raw });
    const claim = f.effects.reserve(f.scope, spec);
    assert.equal(claim.kind, 'reserved');
    f.catalog.record(
      f.sid,
      { ...f.req, id: approvalId, tool: spec.tool, risk: 'execute', callId: spec.callId },
      'user',
      true,
      { scope: f.scope, operationId: claim.operationId },
    );
    const receipt = effectReceipt({
      tool: spec.tool,
      callId: spec.callId,
      operationId: claim.operationId,
      status: 'error',
      command,
      cwd: variant === 'wrong-cwd' ? 'subdir' : '.',
      exitCode: variant === 'no-exit' ? null : 2,
      termination: variant === 'timed-out' ? 'timeout' : undefined,
    })!;
    f.effects.finish(f.scope, receipt);
    const session = f.catalog.get(f.sid);
    if (variant === 'revoked') session.effectEpoch = 1;
    assert.equal(f.effects.completedBuild(session, claim.operationId), variant === 'exit', variant);
    assert.equal(f.catalog.unresolved(f.sid).length, 1, variant);
    assert.equal(f.effects.reserve(f.scope, { ...spec, callId: 'retry' }).kind, 'blocked', variant);
    const version = effectDigest('verified build');
    assert.equal(f.effects.verifiedBuild(session, randomUUID(), spec.callId, version, 'candidate'), false);
    assert.equal(f.effects.verifiedBuild(session, approvalId, 'wrong', version, 'candidate'), false);
    assert.equal(
      f.effects.verifiedBuild(session, approvalId, spec.callId, version, 'candidate'),
      variant === 'exit',
    );
    assert.equal(f.effects.verifiedBuild(session, approvalId, spec.callId, version, 'candidate'), false);
    assert.equal(f.effects.reserve(f.scope, { ...spec, callId: 'same-business' }).kind, 'blocked');
    if (variant === 'exit') {
      f.reopen();
      assert.equal(f.catalog.unresolved(f.sid).length, 0);
      assert.equal(
        f.effects.reserve({ ...f.scope, intent: effectDigest('new user turn') }, spec).kind,
        'reserved',
      );
    }
  }
});
