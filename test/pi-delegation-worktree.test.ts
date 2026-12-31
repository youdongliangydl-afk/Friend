import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { publicSession, type StoredSession } from '../src/pi/catalog';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import type { Pending, Session, Settings } from '../src/pi/shared';
import { delegatedReceipts } from '../src/pi/renderer/child-receipts';

function git(cwd: string, args: string[], input?: string) {
  return execFileSync('/usr/bin/git', ['-C', cwd, ...args], {
    input, encoding: 'utf8', env: {
      PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
      GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  }).trim();
}

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(process.cwd(), '.w10-fixture-')));
  const root = join(dir, '图书馆 test');
  mkdirSync(root);
  git(root, ['init', '-q', '--initial-branch=main']);
  const blob = git(root, ['hash-object', '-w', '--stdin'], 'base\n');
  const attrs = git(root, ['hash-object', '-w', '--stdin'], '*.txt filter=fixture\n');
  const tree = git(root, ['mktree'], '100644 blob ' + blob + '\tdata.txt\n100644 blob ' + attrs + '\t.gitattributes\n');
  const base = git(root, ['commit-tree', tree, '-m', 'fixture']);
  git(root, ['update-ref', 'HEAD', base]);
  git(root, ['read-tree', 'HEAD']);
  git(root, ['checkout-index', '-a']);
  const settings: Settings = {
    permission: 'allPermissions', defaultMode: 'followUp', webProvider: 'duckduckgo', webConfigured: false,
    profiles: [{ id: 'fixture', model: 'fixture-model', baseUrl: '', locked: false, active: true }],
    desktop: { childDepth: 3, childLimit: 4 },
  };
  const sent: string[] = [];
  const approvals: Omit<Pending, 'id' | 'kind' | 'revision'>[] = [];
  const leaves = new Map<string, string>();
  function append(s: StoredSession, message: object) {
    const id = randomUUID().slice(0, 8);
    appendFileSync(s.file!, JSON.stringify({ type: 'message', id, parentId: leaves.get(s.id) ?? null, message }) + '\n');
    leaves.set(s.id, id);
    return id;
  }
  function open() {
    const host = new PiHost(join(dir, 'profile'), '', {
      get: () => settings,
      model() { throw Error('Unexpected dispatch'); },
      web: () => ({ provider: 'duckduckgo' }),
    }, () => {});
    const service = new Collaboration(host);
    const { catalog } = host;
    const close = async () => {
      service.close();
      await host.close();
    };
    host.confirm = async (_id, req) => { approvals.push(req); return true; };
    function receive(s: StoredSession, request: string, text: string) {
      s.status = 'running';
      catalog.admit(s, { id: request, text, attachments: [], mode: 'followUp', status: 'queued' });
      if (!s.file) {
        mkdirSync(catalog.dir(s.id), { recursive: true });
        s.piSessionId = randomUUID();
        s.file = join(catalog.dir(s.id), 'sample_' + s.piSessionId + '.jsonl');
        writeFileSync(s.file, JSON.stringify({ type: 'session', id: s.piSessionId, cwd: s.workspace, version: 3 }) + '\n');
        catalog.save(s);
      }
      const stamp = catalog.inputs.dispatch(s, request);
      const entry = append(s, {
        role: 'user', content: [{ type: 'text', text }], forestInput: {
          requestId: request, sid: s.id, piSessionId: s.piSessionId, parentId: leaves.get(s.id) ?? null,
          revision: stamp.inputRevision, operationId: stamp.inputOperation,
        },
      });
      catalog.mark(request, s.id, 'consumed', entry);
    }
    host.send = input => {
      const id = input.requestId ?? randomUUID();
      sent.push(input.id);
      receive(catalog.get(input.id), id, input.text);
      return id;
    };
    function settle(s: StoredSession, text?: string) {
      if (text) append(s, { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
      s.status = text ? 'idle' : 'interrupted';
      catalog.save(s);
      service.event(s, 'settled');
    }
    host.stop = id => settle(catalog.get(id));
    const call = (s: Session, name: string, args: Record<string, unknown>, id?: string) =>
      service.call(s, name, args, new AbortController().signal, id ? 0 : undefined, id);
    const spawn = async (s: Session, extra: Record<string, unknown> = {}) => {
      const result = await call(s, 'spawn_agent', { title: 'edit', prompt: 'task', ...extra });
      assert.ok('id' in result && typeof result.id === 'string');
      return catalog.get(result.id);
    };
    return { service, catalog, host, close, receive, settle, call, spawn };
  }
  let f = open();
  const owner = f.host.create({ workspace: root });
  async function reopen() {
    await f.close();
    f = open();
    return { ...f, owner: f.catalog.get(owner.id) };
  }
  t.after(async () => {
    await f.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const list = () => git(root, ['worktree', 'list', '--porcelain']).split('\n').filter(x => x.startsWith('worktree '));
  return { ...f, dir, root, owner, base, list, sent, approvals, append, reopen, settings };
}

test('the agent selects isolated or shared work, preserving HEAD, local changes, approvals and nested ownership', async t => {
  const f = fixture(t);
  const { root, owner } = f;
  owner.disabledTools = ['read_image'];
  f.catalog.save(owner);
  const tool = f.service.tools(owner).find(tool => tool.name === 'spawn_agent')!;
  assert.deepEqual(tool.schema.required, ['title', 'prompt']);
  assert.ok(Object.hasOwn(tool.schema.properties as object, 'worktree'));
  writeFileSync(join(root, 'data.txt'), 'staged\n');
  const staged = git(root, ['hash-object', '-w', '--stdin'], 'staged\n');
  git(root, ['update-index', '--cacheinfo', '100644,' + staged + ',data.txt']);
  writeFileSync(join(root, 'data.txt'), 'pending\n');
  writeFileSync(join(root, 'private.txt'), 'private');
  const hook = join(root, '.git/hooks/post-checkout');
  const marker = join(f.dir, 'ran');
  writeFileSync(hook, '#!/bin/sh\ntouch "' + marker + '"\n');
  chmodSync(hook, 0o700);
  git(root, ['config', 'filter.fixture.smudge', 'touch "' + marker + '" && cat']);
  git(root, ['config', 'filter.fixture.required', 'true']);
  const [one, two] = await Promise.all([f.spawn(owner, { worktree: true }), f.spawn(owner, { worktree: true })]);
  assert.equal(f.approvals.length, 2);
  assert.ok(f.approvals.every(p => p.risk === 'execute' && [one.workspace, two.workspace].includes(p.target!)));
  assert.equal(f.list().length, 3);
  assert.notEqual(one.workspace, two.workspace);
  assert.notEqual(one.workspace, root);
  assert.equal(git(one.workspace, ['rev-parse', 'HEAD']), f.base);
  assert.equal(git(one.workspace, ['branch', '--show-current']), '');
  assert.equal(git(root, ['branch', '--show-current']), 'main');
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(one.workspace, 'private.txt')), false);
  assert.equal(one.permission, 'ask');
  assert.deepEqual(one.disabledTools, ['read_image']);
  assert.equal(readFileSync(join(one.workspace, 'data.txt'), 'utf8'), 'base\n');
  writeFileSync(join(one.workspace, 'data.txt'), 'child\n');
  assert.equal(readFileSync(join(two.workspace, 'data.txt'), 'utf8'), 'base\n');
  assert.equal(readFileSync(join(root, 'data.txt'), 'utf8'), 'pending\n');
  assert.equal(git(root, ['show', ':data.txt']), 'staged');
  assert.equal(git(root, ['rev-parse', 'HEAD']), f.base);
  assert.equal('delegationWorktree' in publicSession(one), false);
  assert.equal(publicSession(one).delegationWorktreeName, basename(one.workspace));
  const snapshot = f.host.describe(f.catalog.list().find(item => item.id === one.id)!);
  assert.equal(snapshot.delegationWorktreeName, basename(one.workspace));
  assert.equal('delegationWorktree' in snapshot, false);
  const shared = await f.spawn(owner, { readFiles: ['data.txt'] });
  assert.equal(shared.workspace, root);
  assert.equal(publicSession(shared).delegationWorktreeName, undefined);
  const nested = await f.spawn(one);
  assert.equal(nested.workspace, one.workspace);
  assert.equal(publicSession(nested).delegationWorktreeName, basename(one.workspace));
  await assert.rejects(f.spawn(owner), /并发/);
  assert.equal(f.service.activeChildren(owner.id).length, 4);
  assert.equal(f.approvals.length, 2);
  f.service.stopChildren(owner.id);
  assert.equal(f.service.activeChildren(owner.id).length, 0);
  assert.equal(readFileSync(join(one.workspace, 'data.txt'), 'utf8'), 'child\n');
  assert.equal(f.list().length, 3);
});

test('batch receipts, private child history and subsequent messages survive restart in the original tree', async t => {
  const f = fixture(t);
  const child = await f.spawn(f.owner, { worktree: true });
  writeFileSync(join(child.workspace, 'output'), 'saved');
  f.settle(child, 'changed one file');
  const batch = await f.call(f.owner, 'list_agents', { waitForAll: [child.id], collectReady: true, timeoutMs: 0 });
  assert.ok('receipts' in batch && batch.receipts);
  assert.equal(batch.receipts[0].summary, 'changed one file');
  const cards = delegatedReceipts(
    [{ id: 'receipt', role: 'tool', tool: 'list_agents', text: JSON.stringify(batch), at: 1 }], f.owner.id,
    [f.owner, { ...publicSession(child), isChild: true }],
  );
  assert.equal(cards[0].session.id, child.id);
  const after = await f.reopen();
  assert.equal(f.sent.length, 1);
  const read = await after.call(after.owner, 'wait_agent', { id: child.id, readOnly: true });
  assert.ok('summary' in read && read.summary === 'changed one file');
  await after.call(after.owner, 'send_message', { id: child.id, text: 'continue' });
  assert.equal(after.catalog.get(child.id).workspace, child.workspace);
  assert.equal(readFileSync(join(child.workspace, 'output'), 'utf8'), 'saved');
  assert.equal(f.list().length, 2);
  assert.deepEqual(f.sent, [child.id, child.id]);
  const final = await f.reopen();
  assert.equal(final.catalog.get(child.id).status, 'interrupted');
  assert.equal(f.sent.length, 2);
  assert.equal(readFileSync(join(child.workspace, 'output'), 'utf8'), 'saved');
});

test('live spawn ledger creates one worktree, reuses the exact claim and rejects changed arguments', async t => {
  const f = fixture(t);
  const turn = randomUUID();
  f.host.currentRequestId = id => id === f.owner.id ? turn : undefined;
  f.receive(f.owner, turn, 'parallel edit');
  const args = { title: 'edit', prompt: 'task', worktree: true };
  f.append(f.owner, { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name: 'spawn_agent', arguments: args }] });
  const invoke = () => f.call(f.owner, 'spawn_agent', args, 'call');
  const first = invoke();
  await assert.rejects(invoke(), /重复派发/);
  const spawned = await first;
  assert.ok('id' in spawned && typeof spawned.id === 'string');
  const child = f.catalog.get(spawned.id);
  assert.ok('worktree' in spawned && spawned.worktree === basename(child.workspace));
  assert.deepEqual(await invoke(), spawned);
  await assert.rejects(f.call(f.owner, 'spawn_agent', { ...args, worktree: false }, 'call'));
  await assert.rejects(f.call(f.owner, 'spawn_agent', args, 'unknown'));
  assert.equal(f.list().length, 2);
  assert.equal(f.approvals.length, 1);
  assert.deepEqual(f.sent, [child.id]);
  assert.equal(f.service.reports.progress(f.owner.id, child.id), 'running');
  f.settle(child, 'saved child result');
  // The host stopped before the spawn receipt reached the parent. Recovery
  // may only display the exact result and must never submit a second request.
  const after = await f.reopen();
  const waiting = after.service.waits.status(after.owner.id)!;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].authorized, false);
  const target = waiting[0].targets[0];
  assert.equal(target.child, child.id);
  const peek = after.service.waits.peek({
    id: after.owner.id, waitId: waiting[0].id, child: target.child, request: target.request,
  });
  assert.equal(peek.text, 'saved child result');
  assert.deepEqual(f.sent, [child.id]);
  assert.equal(f.list().length, 2);
});

test('denial, cancellation, disallowed scopes and ordinary directories never silently downgrade to shared writes', async t => {
  const f = fixture(t);
  const isolated = { worktree: true };
  f.host.confirm = async () => false;
  await assert.rejects(f.spawn(f.owner, isolated), /未获准/);
  await assert.rejects(f.spawn(f.owner, { ...isolated, readFiles: ['data.txt'] }), /非只读/);
  await assert.rejects(f.spawn(f.owner, { worktree: '/other/project' }), /选项无效/);
  await assert.rejects(f.spawn(f.host.create({ kind: 'task', taskId: 'managed', workspace: f.root }), isolated), /普通 Work/);
  await assert.rejects(f.spawn(f.host.create({ workspace: f.dir }), isolated), /Git 项目根目录/);
  f.owner.disabledTools = ['run_shell'];
  await assert.rejects(f.spawn(f.owner, isolated), /普通 Work/);
  f.owner.disabledTools = [];
  f.host.confirm = async () => { f.service.stopChildren(f.owner.id); return true; };
  await assert.rejects(f.spawn(f.owner, isolated), /abort/i);
  assert.equal(f.list().length, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.service.childIds().size, 0);
});

test('a different workspace or a substituted checkout cannot regain the original delegation', async t => {
  const f = fixture(t);
  const child = await f.spawn(f.owner, { worktree: true });
  const another = await f.spawn(f.owner, { worktree: true });
  f.settle(child, 'finished');
  const original = child.workspace;
  const binding = child.delegationWorktree;
  child.workspace = another.workspace;
  child.delegationWorktree = another.delegationWorktree;
  await assert.rejects(f.call(f.owner, 'wait_agent', { id: child.id, readOnly: true }), /工作区/);
  child.workspace = original;
  child.delegationWorktree = binding;
  renameSync(original, original + '.saved');
  mkdirSync(original);
  copyFileSync(join(original + '.saved', '.git'), join(original, '.git'));
  await assert.rejects(f.call(f.owner, 'send_message', { id: child.id, text: 'edit' }), /工作区/);
  await assert.rejects(f.call(f.owner, 'wait_agent', { id: child.id, readOnly: true }), /工作区/);
  assert.equal(f.sent.length, 2);
  const list = await f.call(f.owner, 'list_agents', {});
  assert.ok('agents' in list && list.agents && list.agents.length === 1);
});


test('a pending checkout counts against capacity, then rechecks scope before any worktree is created', async t => {
  const f = fixture(t);
  f.settings.desktop!.childLimit = 1;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let waiting!: () => void;
  const ready = new Promise<void>(resolve => { waiting = resolve; });
  f.host.confirm = async () => { waiting(); await pending; return true; };
  const first = f.spawn(f.owner, { worktree: true });
  await ready;
  await assert.rejects(f.spawn(f.owner), /并发/);
  f.owner.disabledTools = ['run_shell'];
  release();
  await assert.rejects(first, /条件已变化/);
  assert.equal(f.list().length, 1);
  assert.equal(f.sent.length, 0);
  const shared = await f.spawn(f.owner);
  assert.deepEqual(f.sent, [shared.id]);
});

test('changed permissions invalidate follow-ups and the bound result without discarding the worktree', async t => {
  const f = fixture(t);
  const child = await f.spawn(f.owner, { worktree: true });
  f.settle(child, 'finished');
  f.owner.permission = 'ask';
  f.catalog.save(f.owner);
  await assert.rejects(f.call(f.owner, 'send_message', { id: child.id, text: 'edit again' }), /权限/);
  await assert.rejects(f.call(f.owner, 'wait_agent', { id: child.id, readOnly: true }), /权限/);
  assert.equal(f.sent.length, 1);
  assert.equal(f.list().length, 2);
});
