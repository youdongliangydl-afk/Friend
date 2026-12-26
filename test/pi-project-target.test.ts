import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import type { MatterMaterial } from '../src/pi/matter-store';
import { authoredProjectTarget, type ProjectDecisionRegistration } from '../src/pi/project-target';
import type { Action, Settings } from '../src/pi/shared';

type Send = Extract<Action, { type: 'send' }>;

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-project-target-')));
  const path = (name: string) => {
    const directory = join(base, name);
    mkdirSync(directory, { recursive: true });
    return directory;
  };
  const data = path('app');
  const first = path('one/报表助手'), second = path('two/报表助手'), fallback = path('默认项目');
  const collaborative = new Set([first]);
  const permitted = new Set([first, fallback]);
  const sends: { input: Send; context?: string; materials?: readonly MatterMaterial[] }[] = [];
  const cards = new Map<string, ProjectDecisionRegistration>();
  let host: PiHost, coordinator: Coordinator, currentId: string | undefined, currentInput: string | undefined;
  const settings: Settings = {
    profiles: [{ id: 'fixture', model: 'fixture', baseUrl: '', active: true, locked: false }],
    permission: 'ask',
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: false,
  };
  function open() {
    host = new PiHost(data, '', {
      get: () => settings,
      model: () => { throw Error('Unexpected model operation'); },
      web: () => ({ provider: 'duckduckgo' }),
    }, () => {});
    coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
    const owner = host.catalog.get(coordinator.manager.ensure());
    owner.delegationRoot = fallback;
    host.catalog.save(owner);
    coordinator.manager.setProjectAccess({
      candidates: (id) => id === owner.id ? [...collaborative] : [],
      permitted: (id, dir) => id === owner.id && permitted.has(dir),
    });
    coordinator.manager.setProjectDecisionService({ publish: (entry) => cards.set(entry.key, entry) });
    host.currentRequestId = (id) => id === owner.id ? currentId : undefined;
    host.currentInput = (id) => id === owner.id ? currentInput : undefined;
    host.send = (input, context, internal, _reference, materials) => {
      const session = host.catalog.get(input.id);
      const id = input.requestId ?? randomUUID();
      if (host.catalog.has(id, session.id)) return id;
      host.catalog.admit(session, {
        id,
        text: input.text,
        attachments: input.attachments ?? [],
        mode: input.mode ?? 'steer',
        status: 'queued',
      }, internal);
      sends.push({ input: { ...input, requestId: id }, context, materials });
      return id;
    };
  }
  open();
  t.after(async () => {
    coordinator.close();
    await host.close();
    rmSync(base, { recursive: true, force: true });
  });
  return {
    first, second, fallback, path, collaborative, permitted, sends, cards,
    get host() { return host; },
    get manager() { return coordinator.manager; },
    get owner() { return host.catalog.get(coordinator.manager.ensure()); },
    input(text: string, options: Partial<Send> = {}): Send {
      const input: Send = { type: 'send', id: this.owner.id, text, requestId: randomUUID(), ...options };
      this.manager.input(input);
      return input;
    },
    consume(input: Send) {
      const item = host.catalog.queueItem(input.requestId!, input.id);
      assert.ok(item);
      currentId = item.id;
      currentInput = item.text;
      host.catalog.mark(item.id, input.id, 'consumed');
    },
    create(args: Record<string, unknown> = {}) {
      return this.manager.call(this.owner, 'task_create', { title: '报表导出开发', goal: '验收 PDF', ...args }, new AbortController().signal) as
        Promise<{ taskId?: string; sessionId?: string; status?: string }>;
    },
    async restart() {
      coordinator.close();
      await host.close();
      cards.clear();
      currentId = currentInput = undefined;
      open();
    },
  };
}

const exportRequest = '给报表助手加 PDF 和 Excel 导出，做好告诉我';
const choose = async (decision: ProjectDecisionRegistration, path: string) => {
  const target = decision.choices.find(({ detail }) => detail === path);
  assert.ok(target);
  return decision.resolve({ kind: 'choice', choiceId: target.id });
};

test('a Personal assignment selects only the uniquely authorized exact project and binds the worker', async (t) => {
  const f = fixture(t);
  f.host.create({ workspace: f.second, title: '另一个同名 Work 项目（仅观察）' });
  const input = f.input(exportRequest);
  assert.equal(f.cards.size, 0);
  assert.match(f.sends[0].context ?? '', /"selectedProject":/);
  assert.ok(!f.sends[0].context?.includes(f.second));
  f.consume(input);
  const task = await f.create();
  assert.equal(f.host.catalog.get(task.sessionId!).workspace, f.first);
  assert.equal(f.manager.list()[0].delegationId, input.requestId);
  assert.deepEqual(await f.create(), task);
  assert.equal(f.sends.filter(({ input }) => input.id === task.sessionId).length, 1);
  assert.deepEqual(readdirSync(f.second), []);
  assert.deepEqual(readdirSync(f.fallback), []);
});

test('ambiguous projects produce one durable choice before admission and restore the original attachment once', async (t) => {
  const f = fixture(t);
  f.collaborative.add(f.second);
  f.permitted.add(f.second);
  const attachment = join(f.first, '说明.txt');
  writeFileSync(attachment, '交办时的内容');
  const input = f.input(exportRequest, { attachments: [attachment] });
  f.manager.input(input);
  assert.equal(f.cards.size, 1);
  assert.equal(f.sends.length, 0);
  const key = [...f.cards.keys()][0];
  writeFileSync(attachment, '后来被替换的内容');
  await f.restart();
  const decision = f.cards.get(key)!;
  assert.equal(decision.current(), true);
  assert.deepEqual(decision.choices.map(({ detail }) => detail), [f.first, f.second]);
  await choose(decision, f.second);
  await assert.rejects(choose(decision, f.second), /失效/);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].input.requestId, input.requestId);
  assert.equal(f.sends[0].input.text, input.text);
  const saved = f.sends[0].materials?.[0].material;
  assert.ok(saved && saved.kind !== 'image');
  assert.equal(saved.text, '交办时的内容');
  f.consume(input);
  assert.equal(f.host.catalog.get((await f.create()).sessionId!).workspace, f.second);
  await f.restart();
  assert.equal(f.cards.size, 0);
  assert.equal(f.sends.length, 2);
});

test('revocation and directory replacement invalidate any old choice, including after a new grant', async (t) => {
  const f = fixture(t);
  f.collaborative.add(f.second);
  f.permitted.add(f.second);
  f.input(exportRequest);
  const first = [...f.cards.values()].at(-1)!;
  f.collaborative.delete(f.second);
  f.manager.revokeProjectSelection(f.owner.id, f.second);
  f.collaborative.add(f.second);
  assert.equal(first.current(), false);
  await assert.rejects(choose(first, f.second), /失效/);
  f.input(exportRequest);
  const second = [...f.cards.values()].at(-1)!;
  renameSync(f.second, f.second + '-old');
  symlinkSync(f.first, f.second);
  assert.equal(second.current(), false);
  await assert.rejects(choose(second, f.second), /失效/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.manager.list().length, 0);
});

test('unknown named projects and prefix collisions enter the panel instead of default or temporary work', async (t) => {
  const f = fixture(t);
  const input = f.input('给报表助手加速器加 PDF 导出');
  assert.equal(f.sends.length, 0);
  const decision = [...f.cards.values()][0];
  assert.equal(decision.current(), true);
  await decision.resolve({ kind: 'reject' });
  f.manager.input(input);
  assert.equal(f.sends.length, 0);
  assert.equal(decision.current(), false);
  assert.equal(authoredProjectTarget('> 给报表助手加 PDF 导出\n请总结上面的例子', [{ path: f.first }]), undefined);
  assert.equal(authoredProjectTarget('如果以后给报表助手加 PDF，本周先查进展', [{ path: f.first }]), undefined);
  assert.equal(authoredProjectTarget('请在报告里加总结', [{ path: f.first }]), undefined);
});

test('a selected matter keeps its ordered approved project indices and rejects a conflicting override', async (t) => {
  const f = fixture(t);
  f.permitted.add(f.second);
  const matterId = f.manager.createMatter({
    type: 'createMatter', id: f.owner.id, requestId: randomUUID(), title: '导出事项', goal: '',
    projects: [f.fallback, f.first, f.second], files: [], dispatch: false,
  });
  const input = f.input('按现有目标分别开发和测试', { matterId });
  f.consume(input);
  assert.equal(f.host.catalog.get((await f.create({ projectIndex: 3 })).sessionId!).workspace, f.second);
  const precise = f.input(`请在「${f.second}」里加 PDF 导出`, { matterId });
  f.consume(precise);
  await assert.rejects(f.create({ projectIndex: 2 }), /选定/);
  assert.equal(f.host.catalog.get((await f.create({ projectIndex: 3 })).sessionId!).workspace, f.second);
});

test('tool-side project ambiguity uses the original user turn and rejects fabricated or repeated decisions', async (t) => {
  const f = fixture(t);
  f.collaborative.add(f.second);
  f.permitted.add(f.second);
  const input = f.input('这周希望 PDF 导出可用，报表助手');
  f.consume(input);
  await assert.rejects(f.create({ projectQuote: '默认项目' }), /逐字/);
  const waiting = await f.create({ projectQuote: '报表助手' });
  assert.equal(waiting.status, 'waitingForProject');
  assert.equal((await f.create({ projectQuote: '报表助手' })).status, 'waitingForProject');
  assert.equal(f.cards.size, 1);
  const decision = [...f.cards.values()][0];
  await choose(decision, f.first);
  await assert.rejects(choose(decision, f.second), /失效/);
  assert.equal(f.manager.list().length, 1);
  assert.equal(f.manager.list()[0].workspace, f.first);
  assert.equal(f.manager.list()[0].delegationId, input.requestId);
  assert.equal(f.sends.length, 2);
});

test('a same-name inode replacement after a unique selection cannot start a worker', async (t) => {
  const f = fixture(t);
  const input = f.input(exportRequest);
  f.consume(input);
  renameSync(f.first, f.first + '-old');
  mkdirSync(f.first);
  await assert.rejects(f.create(), /目录或授权已变化/);
  assert.equal(f.manager.list().length, 0);
  assert.equal(f.sends.length, 1);
});
