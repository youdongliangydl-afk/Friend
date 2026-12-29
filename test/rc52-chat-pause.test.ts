import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import { desktopSnapshot } from '../src/pi/desktop-visibility';
import { pausePersonalMatter, personalPauseSnapshot } from '../src/pi/personal-pause';
import { personalPauseTarget } from '../src/pi/renderer/personal-pause-target';
import { groupTasksByMatter } from '../src/pi/renderer/assistant-desk';
import { personalMatterGroups } from '../src/pi/renderer/personal-matter-view';
import type { Action, Settings, Snapshot, View } from '../src/pi/shared';

const css = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { Composer } = await import('../src/pi/renderer/Composer').finally(() => css.deregister());
const settings: Settings = {
  profiles: [{ id: 'local', model: 'fixture', baseUrl: '', active: true, locked: false }],
  defaultMode: 'steer', permission: 'ask', webConfigured: false, webProvider: 'duckduckgo',
};

// Real SQLite admission, source check, manager and task_control. Replace only the
// model transport. The independent signed test observes the actual abort/reply.
async function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rc52-chat-')));
  const folder = join(root, 'test-source');
  mkdirSync(folder);
  const host = new PiHost(join(root, 'profile'), '', {
    get: () => settings, model: () => { throw Error('Unexpected model invocation'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  t.after(async () => { coordinator.close(); await host.close(); rmSync(root, { recursive: true, force: true }); });
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  owner.delegationRoot = folder;
  host.catalog.save(owner);
  manager.setProjectAccess({ candidates: () => [], permitted: (id, path) => id === owner.id && path === folder });
  host.waitWorker = id => host.catalog.get(id).kind === 'task' ? 257 : undefined;
  let request: string | undefined;
  let text = '';
  host.currentRequestId = id => id === owner.id ? request : undefined;
  host.currentInput = id => id === owner.id ? text : undefined;
  host.currentUserEntryId = id => id === owner.id && request ? 'entry-' + request : undefined;
  host.send = (a, _context, internal) => {
    const id = a.requestId ?? randomUUID();
    const s = host.catalog.get(a.id);
    host.catalog.admit(s, { id, text: a.text, attachments: [], mode: 'steer', status: 'queued' }, internal);
    host.catalog.mark(id, s.id, 'consumed');
    if (s.kind === 'task') {
      s.status = 'running';
      host.catalog.save(s);
    }
    return id;
  };
  const send = (message: string, matterId?: string) => {
    text = message;
    request = randomUUID();
    manager.input({ type: 'send', id: owner.id, requestId: request, text, personalChat: true, matterId });
  };
  const call = (name: string, args: Record<string, unknown>) =>
    manager.call(owner, name, args, new AbortController().signal);
  const visible = () => desktopSnapshot(coordinator.snapshot(), (tid, sid) => manager.desktopAssignmentReadable(tid, sid));
  const project = () => personalPauseSnapshot(visible(), manager);
  send('请核对放映清单');
  await call('task_create', { topic: '放映事项', title: '核对数量', goal: text, noTerminal: true });
  const task = project().tasks[0];
  assert.ok(task?.pauseTicket && task.currentRunId, 'A running authenticated assignment must have one usable grant');
  const action = { type: 'pauseMatter', id: owner.id, ticket: task.pauseTicket, matterId: task.matterId } as const;
  return { manager, host, owner, task, action, call, send, project, visible, folder };
}

test('manager stops only the selected running turn, waits for acknowledgement, then continues the original session', async t => {
  const { manager, host, task, action, call, send, project, visible } = await setup(t);
  assert.equal(project().tasks[0].pauseTicket, action.ticket);
  pausePersonalMatter(action, visible(), manager);
  const pending = project().tasks[0];
  assert.equal(pending.status, 'stopped');
  assert.equal(pending.pausePending, true);
  assert.equal(pending.pausedByOwner, undefined);
  assert.throws(() => pausePersonalMatter(action, visible(), manager));
  const s = host.catalog.get(task.sessionId);
  s.status = 'interrupted'; // simulated transport acknowledgement; no manual task-state mutation
  host.catalog.save(s);
  const paused = project().tasks[0];
  assert.equal(paused.pausedByOwner, true);
  assert.equal(paused.pauseTicket, undefined);
  assert.equal(paused.runs[0].status, 'stopped');
  send('继续核对刚才的清单', task.matterId);
  await call('task_inspect', { taskId: task.id });
  await call('task_continue', { taskId: task.id, text: '核对原清单。', noTerminal: true });
  const next = project().tasks[0];
  assert.equal(next.sessionId, task.sessionId);
  assert.equal(next.id, task.id);
  assert.equal(next.matterId, task.matterId);
  assert.notEqual(next.currentRunId, task.currentRunId);
  assert.ok(next.pauseTicket && next.pauseTicket !== action.ticket);
  assert.equal(next.runs.length, 2);
  assert.equal(next.pausedByOwner, undefined);
  assert.throws(() => pausePersonalMatter(action, visible(), manager));
  assert.equal(project().tasks[0].status, 'running');
});

test('changing the original default project invalidates the outstanding grant even if the path comes back', async t => {
  const { manager, owner, action, visible, folder, project } = await setup(t);
  manager.revokeProjectSelection(owner.id, folder, 'default');
  const revoked = project();
  assert.equal(revoked.tasks.some(task => !!task.pauseTicket), false);
  assert.throws(() => pausePersonalMatter(action, visible(), manager));
});

test('foreign manager, missing run, duplicate active run, partial withdrawal and busy owner all reject old grants', async t => {
  const { manager, action, visible } = await setup(t);
  const rejections: ((s: Snapshot) => void)[] = [
    s => { s.assistantId = 'other'; },
    s => { s.tasks[0].currentRunId = undefined; },
    s => { s.tasks[0].runs = [...s.tasks[0].runs, { ...s.tasks[0].runs[0], id: 'another' }]; },
    s => { s.tasks[0].runs = [{ ...s.tasks[0].runs[0], sessionId: 'unrelated' }]; },
    s => { s.unavailableMatterIds = [action.matterId]; },
    s => { s.sessions.find(row => row.id === action.id)!.status = 'running'; },
    s => { s.tasks[0].takeover = true; },
  ];
  for (const change of rejections) {
    const fresh = personalPauseSnapshot(visible(), manager).tasks[0].pauseTicket;
    assert.ok(fresh);
    const changed = structuredClone(visible());
    change(changed);
    assert.throws(() => pausePersonalMatter({ ...action, ticket: fresh }, changed, manager));
    assert.equal(visible().tasks[0].status, 'running');
  }
});

test('tickets cannot cross a process lifetime or produce a false success after refusal or a failed worker', async t => {
  const { action, visible } = await setup(t);
  const manager = {
    id: action.id, workProjectReadable: () => true, personalPauseKey: () => 'current',
    control: (_a: Extract<Action, { type: 'task' }>) => { throw Error('refused'); },
  };
  const issued = personalPauseSnapshot(visible(), manager).tasks[0].pauseTicket!;
  assert.throws(() => pausePersonalMatter({ ...action, ticket: issued }, visible(), { ...manager }), /已变化/);
  assert.throws(() => pausePersonalMatter({ ...action, ticket: issued }, visible(), manager), /refused/);
  const fresh = personalPauseSnapshot(visible(), manager).tasks[0];
  assert.ok(fresh.pauseTicket && fresh.pauseTicket !== issued);
  assert.equal(fresh.pausedByOwner, undefined);
  const state = structuredClone(visible());
  state.tasks[0].pauseTicket = 'untrusted';
  state.tasks[0].pausedByOwner = true;
  state.sessions.find(s => s.id === fresh.sessionId)!.status = 'failed';
  const failed = personalPauseSnapshot(state, manager).tasks[0];
  assert.equal(failed.pauseTicket, undefined);
  assert.equal(failed.pausedByOwner, undefined);
});

test('U01 preserves stop while running and never guesses a matter when a reference is stale', async t => {
  const { owner, task, project } = await setup(t);
  const groups = personalMatterGroups(groupTasksByMatter(project().tasks));
  const subject = groups[0];
  assert.ok(subject);
  assert.equal(personalPauseTarget([...groups, ...groups]), undefined);
  assert.equal(personalPauseTarget(groups, { id: 'matter:gone', matter: true }), undefined);
  assert.equal(personalPauseTarget(groups, { id: 'delivery:old', file: true }), undefined);
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  function render(status: 'idle' | 'running', draft: string, paths: string[], reference?: string, unavailable = false) {
    const view: View = {
      session: { ...owner, status }, messages: [], delta: '', pending: [], tools: [], queue: [],
    };
    const noop = () => {};
    const html = renderToStaticMarkup(createElement(Composer, {
      view, settings, groups, draft, attachments: paths, act: async () => ({}), personalMain: true,
      taskReference: reference ? { id: reference, matter: true, title: '放映事项', following: true } : undefined,
      unavailableMatterIds: unavailable ? [task.matterId] : undefined,
      focusVersion: 0, setDraft: noop, setAttachments: noop, onSettings: noop, onQuoteChange: noop, onSend: async () => {},
    }));
    const filled = !!draft.trim() || paths.length > 0;
    const pausable = status === 'idle' && !filled && !unavailable && (!reference || reference === subject.key);
    const stop = status === 'running' || pausable;
    assert.equal(html.match(/class="pi-stop-button"/g)?.length ?? 0, Number(stop));
    assert.equal(html.match(/class="pi-send-button"/g)?.length ?? 0, Number(!stop || filled));
    return html;
  }
  for (const ref of [undefined, subject.key]) {
    assert.match(render('idle', '　 ', [], ref), /aria-label="暂停事项「放映事项」"/);
    assert.match(render('running', '', [], ref), /aria-label="停止本轮回复"/);
    for (const status of ['running', 'idle'] as const) {
      assert.match(render(status, '只问一句', [], ref), /class="pi-send-button"/);
      assert.match(render(status, '', ['file.csv'], ref), /class="pi-send-button"/);
    }
  }
  assert.doesNotMatch(render('idle', '', [], 'matter:gone'), /pi-stop-button/);
  assert.doesNotMatch(render('idle', '', [], subject.key, true), /pi-stop-button/);
});


test('a worker crash or abort timeout cannot be reported as an acknowledged pause', async t => {
  const { host, manager, task, action, visible, project } = await setup(t);
  pausePersonalMatter(action, visible(), manager);
  const worker = host.catalog.get(task.sessionId);
  worker.status = 'interrupted';
  host.catalog.save(worker);
  host.waitWorker = () => undefined;
  const failed = project().tasks[0];
  assert.equal(failed.status, 'stopped');
  assert.equal(failed.pausedByOwner, undefined);
  assert.equal(failed.pausePending, undefined);
  assert.equal(failed.pauseTicket, undefined);
});
