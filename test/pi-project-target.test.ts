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
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { explicitIndexedHandoff, orderedHandoff } from '../src/pi/project-dependencies';
import { authoredProjectTarget, authoredProjectTargets, type ProjectDecisionRegistration } from '../src/pi/project-target';
import type { Action, Settings } from '../src/pi/shared';

type Send = Extract<Action, { type: 'send' }>;

function fixture(t: TestContext, desktopHome = false) {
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
    if (!owner.personalHome) {
      owner.delegationRoot = fallback;
      host.catalog.save(owner);
    }
    if (desktopHome) {
      coordinator.manager.usePersonalHome();
      if (owner.personalHome) permitted.add(owner.personalHome.path);
    }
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

function matterChoices(f: ReturnType<typeof fixture>) {
  f.permitted.add(f.second);
  const owner = f.owner.id;
  const decisions = new PersonalDecisionService((id) => id === owner);
  f.manager.setProjectDecisionService(decisions);
  const matter = (title: string, projects = [f.first, f.second], dispatch = false) =>
    f.manager.createMatter({ type: 'createMatter', id: owner, requestId: randomUUID(), title,
      goal: exportRequest, projects, files: [], dispatch });
  const card = (id: string) => {
    const candidate = decisions.pending(owner).find((entry) => entry.matterId === id);
    assert.ok(candidate, 'the original matter must keep its own decision');
    return candidate;
  };
  const pick = (item: ReturnType<typeof card>, path: string) => {
    const choice = item.choices.find((entry) => entry.detail === path);
    assert.ok(choice);
    return decisions.resolve(owner, item.id, item.token, { kind:'choice', choiceId: choice.id });
  };
  return { owner, decisions, matter, card, pick };
}

test('two independent matters keep their project choices across restart and route each reply exactly once', async (t) => {
  const f = fixture(t);
  const { owner, decisions, matter, card } = matterChoices(f);
  const a = matter('一月报表', undefined, true);
  const first = card(a);
  const b = matter('二月报表', undefined, true);
  assert.equal(decisions.count(owner), 2);
  assert.equal(card(a).token, first.token);
  assert.equal(f.sends.length, 0);
  await f.restart();
  const resumed = matterChoices(f);
  assert.equal(resumed.decisions.count(owner), 2);
  const earlier = resumed.card(a);
  const later = resumed.card(b);
  assert.match(earlier.detail, /一月报表/);
  assert.match(later.detail, /二月报表/);
  await assert.rejects(resumed.pick(first, f.first), /失效/);
  await resumed.pick(later, f.second);
  assert.equal(resumed.decisions.count(owner), 1);
  await assert.rejects(resumed.pick(later, f.first), /失效/);
  assert.equal(resumed.card(a).token, earlier.token);
  await resumed.pick(earlier, f.first);
  assert.equal(resumed.decisions.count(owner), 0);
  assert.deepEqual(f.sends.map(({ input }) => input.matterId), [b, a]);
  for (const [input, workspace] of [[f.sends[0].input, f.second], [f.sends[1].input, f.first]] as const) {
    f.consume(input);
    const task = await f.create();
    assert.equal(f.host.catalog.get(task.sessionId!).workspace, workspace);
    assert.equal(f.manager.list().find((item) => item.id === task.taskId)?.matterId, input.matterId);
  }
});

test('selecting a waiting project cannot steer the running foreground work of another matter', async (t) => {
  const f = fixture(t);
  const { owner, decisions, matter, card, pick } = matterChoices(f);
  const a = matter('一月报表');
  const b = matter('二月报表', [f.fallback]);
  const pending = f.input(exportRequest, { matterId: a, mode: 'steer' });
  const held = card(a);
  const work = f.input('请汇总当月实际金额。', { matterId: b });
  f.consume(work);
  assert.equal(decisions.count(owner), 1);
  f.owner.status = 'running';
  await pick(held, f.first);
  assert.equal(f.host.currentRequestId(owner), work.requestId);
  assert.equal(f.sends[1].input.requestId, pending.requestId);
  assert.equal(f.sends[1].input.mode, 'followUp');
  assert.equal(decisions.count(owner), 0);
  assert.equal(f.owner.status, 'running');
  f.owner.status = 'idle';
});

test('revising one matter or withdrawing a project invalidates only its own pending choice', async (t) => {
  const f = fixture(t);
  const { owner, decisions, matter, card, pick } = matterChoices(f);
  const third = f.path('other/报表助手');
  f.permitted.add(third);
  const a = matter('待修改', [f.first, third], true);
  const b = matter('保持不变', undefined, true);
  const old = card(a);
  const peer = card(b);
  f.input('在报表助手项目中核对进度。', { matterId: a });
  await assert.rejects(pick(old, third), /失效/);
  assert.equal(decisions.count(owner), 2);
  const replacement = card(a);
  assert.notEqual(replacement.token, old.token);
  f.permitted.delete(third);
  f.manager.revokeProjectSelection(owner, third);
  f.permitted.add(third);
  await assert.rejects(pick(replacement, third), /失效/);
  assert.equal(decisions.count(owner), 1);
  assert.equal(card(b).token, peer.token);
  assert.equal(f.sends.length, 0);
  await pick(peer, f.second);
  assert.deepEqual(f.sends.map(({ input }) => input.matterId), [b]);
});

test('an unscoped replacement still retires an earlier unresolved project choice', async (t) => {
  const f = fixture(t);
  const { owner, decisions, matter, card, pick } = matterChoices(f);
  const a = matter('待替换', undefined, true);
  const first = card(a);
  f.input('先不用处理原来的委托。');
  await assert.rejects(pick(first, f.first), /失效/);
  assert.equal(decisions.count(owner), 0);
});

test('an input-side project choice disappears when a linked execution is withdrawn', async (t) => {
  const f = fixture(t);
  const { owner, decisions, matter, card, pick } = matterChoices(f);
  const a = matter('一月报表');
  const initial = f.input('按原有要求核对订单。', { matterId: a });
  f.consume(initial);
  const work = await f.create({ projectIndex:1 });
  assert.ok(work.sessionId);
  f.input(exportRequest, { matterId: a });
  const old = card(a);
  f.manager.revokeProjectParticipation(owner, { sessionId:work.sessionId });
  assert.equal(decisions.count(owner), 0);
  await assert.rejects(pick(old, f.first), /失效/);
  const peer = matter('二月报表', undefined, true);
  assert.equal(decisions.count(owner), 1);
  await f.restart();
  const restored = matterChoices(f);
  assert.equal(restored.decisions.count(owner), 1);
  assert.equal(restored.decisions.pending(owner)[0].matterId, peer);
});

for (const update of [false, true]) {
  test('a delayed tool-side choice uses only its original matter binding · changed scope=' + update, async (t) => {
    const f = fixture(t);
    const { owner, decisions, matter, card, pick } = matterChoices(f);
    const a = matter('待委派的报表');
    const b = matter('独立项目', [f.fallback]);
    const original = f.input('这周希望 PDF 导出可用，报表助手', { matterId: a });
    f.consume(original);
    assert.equal((await f.create({ projectQuote:'报表助手' })).status, 'waitingForProject');
    const held = card(a);
    const peer = f.input('核对打印机数量。', { matterId: b });
    f.consume(peer);
    assert.equal(decisions.count(owner), 1);
    if (update) {
      f.manager.updateMatter({ type:'updateMatter', id:owner, matterId:a, patch:{ goal:'取消导出，改为核对进度。' } });
      await assert.rejects(pick(held, f.second), /失效/);
      assert.equal(f.manager.list().length, 0);
    } else {
      assert.equal((await pick(held, f.second)).status, 'resolved');
      const [task] = f.manager.list();
      assert.equal(task.matterId, a);
      assert.equal(task.workspace, f.second);
      assert.equal(task.delegationId, original.requestId);
    }
    assert.equal(f.host.currentRequestId(owner), peer.requestId);
    assert.equal(decisions.count(owner), 0);
  });
}

test('a Personal assignment selects only the uniquely authorized exact project and binds the worker', async (t) => {
  // The returned task includes a wall clock. Both admissions must see the same instant.
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026,5,12,12).getTime() });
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

test('an authorized project in an object phrase needs no second choice or inferred project quote', async (t) => {
  const f = fixture(t);
  const input = f.input('请把报表助手项目里的 会议记录.txt 整理成 项目周报.md，做好给我结果。');
  assert.equal(f.cards.size, 0);
  assert.match(f.sends[0].context ?? '', /省略 projectQuote 和 projectIndex/u);
  f.consume(input);
  await assert.rejects(f.create({ projectIndex: 1 }), /省略 projectIndex/u);
  await assert.rejects(f.create({ projectQuote: '报表助手项目里的 会议记录.txt' }), /省略 projectQuote/u);
  await assert.rejects(f.create({ projectQuote: '别的项目' }), /逐字/u);
  await assert.rejects(f.create({ projectQuote: '报表助手项目' }), /省略 projectQuote/u);
  assert.equal(f.manager.list().length, 0);
  assert.equal(f.cards.size, 0);
  const task = await f.create();
  assert.equal(f.host.catalog.get(task.sessionId!).workspace, f.first);
  assert.equal(f.cards.size, 0);
  assert.equal(f.manager.list().length, 1);
});

test('container grammar preserves uncertainty for duplicate or unknown projects and ignores quoted examples', async (t) => {
  const f = fixture(t);
  f.collaborative.add(f.second);
  f.permitted.add(f.second);
  f.input('请将报表助手项目中的会议记录写入周报');
  assert.equal(f.sends.length, 0);
  assert.equal(f.cards.size, 1);
  assert.equal([...f.cards.values()][0].choices.length, 2);
  const names = [{ path: f.first }];
  assert.equal(authoredProjectTarget('将报表助手测试仓库内的会议记录写入周报', names), '报表助手测试');
  for (const input of ['把会议记录里的待办列一下', '把项目里的记录列一下',
    '如果把报表助手项目里的记录交给你，你怎么做', '> 把报表助手项目里的资料归档\n请复述']) {
    assert.equal(authoredProjectTarget(input, names), undefined, input);
  }
});

test('a quoted document is not another project and a named container is resolved before its file', () => {
  for (const directory of ['展会仓库','文档中心','共享代码库','软件目录','中文项目']) {
    assert.equal(authoredProjectTarget('请在'+directory+'项目里核对订单', [{path:'/project/'+directory}]),directory);
  }
  const candidates = [{path:'/project/星河'}];
  for (const input of ['请把《通知.md》里的时间改成周六', '在「表格.xlsx」里新增一列',
    '请将“计划.txt”中的旧名字改掉', '把《条款.pdf》里的联系人整理出来']) {
    assert.equal(authoredProjectTarget(input,candidates),undefined,input);
  }
  for(const input of ['请按同目录下维护安排.txt，更新星河项目的 公告.md。',
    '修改星河项目里的 公告.md', '请修改「星河」项目里的 公告.md', '星河里的流水有重复。请核对台账。']) {
    assert.equal(authoredProjectTarget(input,candidates),'星河',input);
  }
  assert.equal(authoredProjectTarget('请把《通知.md》项目里的时间改成周六',candidates),'通知.md');
  assert.equal(authoredProjectTarget('在「星河.md」里新增一列',[{path:'/project/星河.md'}]),'星河.md');
  assert.equal(authoredProjectTarget('给「未知项目」开发登录页',candidates),'未知项目');
  const note='把《家庭相册导出备忘》里「导出命名」那一行改好，直接存回原文件。其他行原样保留。';
  assert.equal(authoredProjectTarget(note,candidates),undefined);
  assert.equal(authoredProjectTarget('把《旧资料》里第三段删去并存回原稿',candidates),undefined);
  assert.equal(authoredProjectTarget('把《旧资料》项目里的第三段改好',candidates),'旧资料');
  assert.equal(authoredProjectTarget(note,[{path:'/project/家庭相册导出备忘'}]),'家庭相册导出备忘');
  assert.equal(authoredProjectTarget('在《新工具》里新增导出功能',candidates),'新工具');
});

test('a reference-only project cannot redirect an assignment to a different authorized directory', async (t) => {
  const f = fixture(t);
  const ledger = f.path('小账本');
  const archive = f.path('财务归档助手');
  for (const path of [ledger, archive]) {
    f.collaborative.add(path);
    f.permitted.add(path);
  }
  const input = f.input('在小账本项目里核对订单，把财务归档助手项目里的 历史订单.csv 只作为参考，将核对结果写到 核对.md。');
  assert.equal(f.cards.size, 0);
  f.consume(input);
  assert.equal(f.host.catalog.get((await f.create()).sessionId!).workspace, ledger);

  const candidates = [{ path: archive }, { path: ledger }];
  assert.deepEqual(authoredProjectTargets('只参考财务归档助手项目里的 历史订单.csv，在小账本项目里核对订单。', candidates), ['小账本']);
  assert.deepEqual(authoredProjectTargets('把财务归档助手项目里的 历史订单.csv 仅供参考。在「小账本」里核对订单。', candidates), ['小账本']);
  assert.deepEqual(authoredProjectTargets('把财务归档助手项目里的历史订单.csv作为参考，在小账本项目里核对订单。', candidates), ['小账本']);
  assert.deepEqual(authoredProjectTargets('在小账本项目里把历史订单.csv只作为参考核对订单，再提交结果。', candidates), ['小账本']);
  assert.deepEqual(authoredProjectTargets('请参考“财务归档助手项目里的资料”后在小账本项目里核对订单。', candidates), ['小账本']);
});

test('distinct active project targets remain ambiguous across clauses and in English', () => {
  const candidates = ['小账本', '财务归档助手', 'Ledger', 'Financial Archive', 'Ledger.v2'].map((name) => ({ path: `/project/${name}` }));
  assert.deepEqual(authoredProjectTargets('在小账本项目里核对订单，在财务归档助手项目里更新周报。', candidates), ['小账本', '财务归档助手']);
  assert.deepEqual(authoredProjectTargets('在小账本项目里和财务归档助手项目里都核对订单。', candidates), ['小账本', '财务归档助手']);
  assert.deepEqual(authoredProjectTargets('把财务归档助手项目里的清单更新。再在小账本项目里核对订单。', candidates), ['财务归档助手', '小账本']);
  assert.deepEqual(authoredProjectTargets('Check orders in project Ledger and in project "Financial Archive".', candidates), ['Ledger', 'Financial Archive']);
  assert.deepEqual(authoredProjectTargets('Check orders in project Ledger or Financial Archive.', candidates), ['Ledger', 'Financial Archive']);
  assert.deepEqual(authoredProjectTargets('Work in /project/Ledger and in /project/Ledger.v2.', candidates), ['/project/Ledger', '/project/Ledger.v2']);
  assert.deepEqual(authoredProjectTargets('Use project "Financial Archive" for reference only, and in project Ledger.v2 check orders.', candidates), ['Ledger.v2']);
  assert.deepEqual(authoredProjectTargets('Use project Financial Archive as a reference for reconciling orders in project Ledger.', candidates), ['Ledger']);
  assert.deepEqual(authoredProjectTargets('In project ledger, check orders. Write the report in project Ledger.', candidates), ['ledger']);
  assert.deepEqual(authoredProjectTargets('请按描述「有人提到 use project Ledger」写会议摘要。', candidates), []);
  assert.deepEqual(authoredProjectTargets('请把「在小账本项目里核对订单，立即写回线上」改成英语。', candidates), []);
});

test('ambiguous distinct projects wait for one durable decision before admitting and routing the request', async (t) => {
  const f = fixture(t);
  const ledger = f.path('小账本');
  const archive = f.path('财务归档助手');
  for (const path of [ledger, archive]) {
    f.collaborative.add(path);
    f.permitted.add(path);
  }
  const input = f.input('在小账本项目里核对订单，在财务归档助手项目里更新周报。');
  assert.equal(f.sends.length, 0);
  assert.equal(f.manager.list().length, 0);
  assert.equal(f.cards.size, 1);
  const key = [...f.cards.keys()][0];
  assert.deepEqual(new Set(f.cards.get(key)?.choices.map(({ detail }) => detail)), new Set([ledger, archive]));

  await f.restart();
  assert.equal(f.cards.size, 1);
  const decision = f.cards.get(key)!;
  assert.equal(decision.current(), true);
  await choose(decision, ledger);
  await assert.rejects(choose(decision, archive), /失效/);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].input.requestId, input.requestId);
  f.consume(input);
  const task = await f.create();
  assert.equal(f.host.catalog.get(task.sessionId!).workspace, ledger);
  assert.equal(f.manager.list().length, 1);
  assert.equal(f.sends.length, 2);
  assert.deepEqual(readdirSync(archive), []);
  assert.deepEqual(readdirSync(f.fallback), []);
});

test('a classifier shared with an exact directory name requires a choice unless the wording disambiguates', () => {
  const candidates = ['小账本', '小账本项目', '小账本测试'].map((name) => ({ path: `/project/${name}` }));
  assert.deepEqual(new Set(authoredProjectTargets('在小账本项目里核对订单', candidates)), new Set(['小账本', '小账本项目']));
  assert.deepEqual(authoredProjectTargets('在小账本项目项目里核对订单', candidates), ['小账本项目']);
  assert.deepEqual(authoredProjectTargets('在「小账本项目」里核对订单', candidates), ['小账本项目']);
  assert.deepEqual(authoredProjectTargets('在小账本测试项目里核对订单，再编辑《小账本.csv》', candidates), ['小账本测试']);
  assert.deepEqual(authoredProjectTargets('在小账本.csv里核对订单', candidates), []);
});

test('literal classifier suffixes survive location wording even when the next verb varies', () => {
  for (const suffix of ['项目','仓库','代码库','目录']) {
    const short = '远行', full = short+suffix;
    const a={path:'/a/'+short}, b={path:'/b/'+full};
    for (const position of ['里','中','内']) {
      const text='请在'+full+position+'委托一次复查。';
      assert.deepEqual(authoredProjectTargets(text,[b]),[full]);
      assert.deepEqual(authoredProjectTargets(text,[a]),[short]);
      assert.deepEqual(new Set(authoredProjectTargets(text,[a,b])),new Set([short,full]));
      assert.deepEqual(authoredProjectTargets('在「'+full+'」'+position+'委托一次复查。',[a,b]),[full]);
      assert.deepEqual(authoredProjectTargets('例如'+text,[a,b]),[]);
      assert.deepEqual(authoredProjectTargets('将「'+text+'」译为英文。',[a,b]),[]);
    }
  }
});

test('an internal classifier and location syllable cannot mask a longer exact directory',()=>{
  const candidates=['清点','清点项目','清点项目中心','清点项目中台'].map(name=>({path:'/demo/'+name}));
  assert.deepEqual(authoredProjectTargets('请在清点项目中心里核对数据',candidates),['清点项目中心']);
  assert.deepEqual(authoredProjectTargets('在清点项目中台中委托分工',candidates),['清点项目中台']);
  assert.deepEqual(authoredProjectTargets('在清点项目中台中委托分工，在未知项目里核对数据',candidates),['清点项目中台','未知']);
});

test('a single selected matter directory keeps its complete name before dispatch',async t=>{
  const f=fixture(t);
  const directory=f.path('文稿项目');
  f.permitted.add(directory);
  f.collaborative.add(directory);
  const matterId=f.manager.createMatter({ type:'createMatter',id:f.owner.id,requestId:randomUUID(),title:'核对稿件',
    goal:'检查稿件',projects:[directory],files:[],dispatch:false });
  const input=f.input('请在文稿项目中委托一个分工，核对文稿。',{matterId});
  assert.equal(f.cards.size,0);
  assert.equal(f.sends.length,1);
  f.consume(input);
  const worker=await f.create({projectIndex:1,matterId});
  assert.equal(f.host.catalog.get(worker.sessionId!).workspace,directory);
});

test('an exact classifier suffix can conflict with a shorter authorized name and never selects it by default',async t=>{
  const f=fixture(t);
  const directories=[f.path('星火'),f.path('星火项目')];
  for (const path of directories) {
    f.collaborative.add(path);
    f.permitted.add(path);
  }
  f.input('请在星火项目中委托一次复查。');
  assert.equal(f.sends.length,0);
  assert.equal(f.cards.size,1);
  const [card]=f.cards.values();
  assert.deepEqual(new Set(card.choices.map(item=>item.detail)),new Set(directories));
});

test('a whole statement or file name is not a new project choice and can be corrected without a user response',async(t)=>{
  const f=fixture(t);
  const clause='小组活动周五开始。请看《场地往来.md》，整理一份《周五安排.md》';
  const input=f.input(clause);
  f.consume(input);
  await assert.rejects(f.create({projectQuote:clause}),/文件名或整段/);
  await assert.rejects(f.create({projectQuote:'场地往来.md'}),/文件名或整段/);
  assert.equal(f.cards.size,0);
  const job=await f.create({goal:'从场地往来.md 整理出周五安排.md'});
  assert.equal(f.host.catalog.get(job.sessionId!).workspace,f.fallback);
});

test('an action clause without punctuation is not an unresolved project name',async(t)=>{
  const f=fixture(t);
  const clause='照已归档的材料做个 CSV 对账';
  f.consume(f.input('财务在等结果。'+clause+'，逐项列出金额。'));
  await assert.rejects(f.create({projectQuote:clause}),/文件名或整段/);
  assert.equal(f.cards.size,0);
  const task=await f.create({goal:'整理材料核对账目'});
  assert.equal(f.host.catalog.get(task.sessionId!).workspace,f.fallback);
});

test('a matching default quote for file work never crosses a selected directory or resolves homonyms',async(t)=>{
  const f=fixture(t);
  const input=f.input('默认项目的活动有变化。请把《活动通知.md》里的时间改为周五。');
  f.consume(input);
  const task=await f.create({projectQuote:'默认项目',goal:'更新活动通知.md'});
  assert.equal(f.host.catalog.get(task.sessionId!).workspace,f.fallback);
  assert.equal(f.cards.size,0);
  const other=f.path('two/默认项目');
  f.collaborative.add(other);f.permitted.add(other);
  const duplicate=f.input('默认项目的安排变更。请更新《活动通知.md》。');
  f.consume(duplicate);
  const blocked=await f.create({projectQuote:'默认项目',goal:'更新活动通知.md'});
  assert.equal(blocked.status,'waitingForProject');
  assert.equal(f.cards.size,1);
  assert.equal([...f.cards.values()][0].choices.length,2);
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

const indexedSingle = '请在第一个项目用 input.json 生成并验收 out/catalog.json，再由第二个项目根据该文件编写 summary.md。';
const indexedMultiple = '请在第一个项目分别生成并验收 out/catalog.json 和 rules.json，再用这两份资料在第二个项目输出 summary.md。';

test('explicit retargeting only recognizes ordered project and artifact clauses', () => {
  assert.deepEqual(explicitIndexedHandoff(indexedSingle), { source:['out/catalog.json'], destination:['summary.md'] });
  assert.deepEqual(explicitIndexedHandoff(indexedSingle.replace('根据该文件','按契约')),
    { source:['out/catalog.json'], destination:['summary.md'] });
  assert.deepEqual(explicitIndexedHandoff(indexedMultiple),
    { source:['out/catalog.json','rules.json'], destination:['summary.md'] });
  assert.equal(orderedHandoff(indexedSingle), undefined);
  assert.equal(orderedHandoff(indexedMultiple), undefined);
  for (const value of [
    '如果' + indexedSingle,
    indexedSingle.replace('第一个项目', '项目甲'),
    indexedSingle.replace('第二个项目', '第三个项目'),
    indexedSingle + '请在第三个项目另生成 extras.md。',
    indexedSingle.replace('根据该文件', '独立'),
    indexedSingle.replace('根据该文件', '根据现有文件'),
    indexedSingle.replace('根据该文件', '不根据该文件'),
    indexedSingle.replace('根据该文件', '根据 previous/out/catalog.json'),
    indexedSingle.replace('out/catalog.json', '../out/catalog.json'),
    indexedSingle.replace('再由', '不要再由'),
    indexedSingle.replace('再由', '不能再由'),
    indexedMultiple.replace('这两份', '这份'),
    indexedMultiple.replace('和 rules.json', '和 rules.exe'),
    '“' + indexedSingle + '”是旧要求，请复述。',
  ]) assert.equal(explicitIndexedHandoff(value), undefined, value);
});

function startIndexedMatter(t: TestContext, body: string, second = true) {
  const f = fixture(t);
  f.permitted.add(f.second);
  const matterId = f.manager.createMatter({
    type:'createMatter', id:f.owner.id, requestId:randomUUID(), title:'索引交接', goal:'',
    projects:second ? [f.first, f.second] : [f.first], files:[], dispatch:false,
  });
  writeFileSync(join(f.first,'input.json'),'{}');
  const input = f.input(body,{ matterId });
  if (f.sends.length) f.consume(input);
  const producer = (path = 'out/catalog.json') => f.create({
    title:'整理 ' + path, goal:'生成 ' + path, projectIndex:1, outputPaths:[path],
  });
  const consumer = (inputs?: { taskId:string; path:string }[]) => f.create({
    title:'综合资料', goal:'输出 summary.md', projectIndex:2, outputPaths:['summary.md'],
    ...(inputs && {dependsOn:inputs}),
  });
  return {f,matterId,producer,consumer};
}

for (const multiple of [false,true]) {
  test('numbered cross-project registration uses the original selected order and exact dependencies · multiple=' + multiple, async (t) => {
    const {f,matterId,producer,consumer} = startIndexedMatter(t,multiple ? indexedMultiple : indexedSingle);
    assert.equal(f.cards.size,0,'同名目录由用户明确的顺序定位');
    await assert.rejects(consumer(),/dependsOn/);
    await assert.rejects(producer('summary.md'),/本人明确指定/);
    const source = await producer();
    assert.equal(f.host.catalog.get(source.sessionId!).workspace,f.first);
    const deps = [{ taskId:source.taskId!, path:'out/catalog.json' }];
    if (multiple) {
      await assert.rejects(consumer(deps),/全部前置成果/);
      const rules = await producer('rules.json');
      assert.equal(f.host.catalog.get(rules.sessionId!).workspace,f.first);
      deps.push({ taskId:rules.taskId!, path:'rules.json' });
    }
    await assert.rejects(consumer([{ taskId:source.taskId!, path:'input.json' }]),/前置/);
    const target = await consumer(deps);
    assert.equal(f.host.catalog.get(target.sessionId!).workspace,f.second);
    const item = f.manager.list().find(task => task.id === target.taskId);
    assert.equal(item?.matterId,matterId);
    assert.equal(item?.dependencyState,'waiting');
    assert.deepEqual(item?.runs,[]);
    assert.equal(f.sends.filter(({ input }) => input.id === target.sessionId).length,0);
    assert.equal((await consumer(deps)).taskId,target.taskId);
    assert.equal(f.manager.list().length,multiple ? 3 : 2);
  });
}

for (const change of ['revoked','directory','scope'] as const) {
  test('an indexed downstream registration cannot refresh the original project authorization · ' + change, async (t) => {
    const {f,matterId,producer,consumer} = startIndexedMatter(t,indexedSingle);
    const source = await producer();
    if (change === 'revoked') {
      f.permitted.delete(f.second);
      f.manager.revokeProjectSelection(f.owner.id,f.second);
    } else if (change === 'directory') {
      renameSync(f.second,f.second + '-old');
      mkdirSync(f.second);
    } else {
      f.manager.updateMatter({type:'updateMatter',id:f.owner.id,matterId,patch:{projects:[f.second,f.first]}});
    }
    await assert.rejects(consumer([{taskId:source.taskId!,path:'out/catalog.json'}]),/目录或授权已变化|撤回/);
    assert.equal(f.manager.list().length,1);
  });
}

test('a single-project matter keeps its original project index limits for explicit transfer text', async (t) => {
  const {f,consumer} = startIndexedMatter(t,indexedSingle,false);
  if (f.cards.size) assert.equal(f.sends.length,0);
  else await assert.rejects(consumer([{taskId:randomUUID(),path:'out/catalog.json'}]),/编号/);
  assert.equal(f.manager.list().length,0);
});

test('a negated second project cannot inherit the first project grant', async (t) => {
  const {f,producer,consumer} = startIndexedMatter(t,indexedSingle.replace('再由','不要再由'));
  const source = await producer();
  await assert.rejects(consumer([{taskId:source.taskId!,path:'out/catalog.json'}]),/选定/);
  assert.equal(f.manager.list().length,1);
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

test('project choice binds held calls, refreshes old windows and only releases the listed steps once', async t => {
  const f = fixture(t);
  f.collaborative.add(f.second);
  f.permitted.add(f.second);
  const owner = f.owner.id;
  const decisions = new PersonalDecisionService(id => id === owner);
  f.manager.setProjectDecisionService(decisions);
  const request = f.input('报表助手 有件事');
  f.consume(request);
  assert.equal((await f.create({projectQuote:'报表助手'})).status,'waitingForProject');
  const [old] = decisions.pending(owner);
  assert.equal((await f.create({projectQuote:'报表助手',title:'复核资料'})).status,'waitingForProject');
  const resolve = (card:typeof old) => decisions.resolve(owner,card.id,card.token,
    {kind:'choice',choiceId:card.choices.find(c => c.detail===f.first)!.id});
  await assert.rejects(resolve(old), /失效|变化/);
  const [next] = decisions.pending(owner);
  assert.equal(next.kind,'project');
  assert.equal(next.blockedSteps?.length,2);
  assert.equal(decisions.count(owner),1);
  assert.equal(f.manager.list().length,0);
  await resolve(next);
  assert.equal(f.manager.list().length,2);
  await assert.rejects(resolve(next), /失效/);
  assert.equal(f.manager.list().length,2);
});

for (const admitted of [true,false]) {
  test('project dispatch after a delayed or lost receipt is checked without repeating work · admitted='+admitted, async t => {
    const f = fixture(t);
    f.collaborative.add(f.second);
    f.permitted.add(f.second);
    const owner = f.owner.id;
    const decisions = new PersonalDecisionService(id => id === owner);
    f.manager.setProjectDecisionService(decisions);
    f.consume(f.input('这周希望能导出文档，报表助手'));
    assert.equal((await f.create({projectQuote:'报表助手'})).status,'waitingForProject');
    const [first] = decisions.pending(owner);
    const response = {kind:'choice' as const,choiceId:first.choices.find(choice=>choice.detail===f.first)!.id};
    const call = f.manager.call.bind(f.manager);
    f.manager.call = async (...args) => {
      if (admitted) await call(...args);
      throw Error('lost response');
    };
    const submit = () => decisions.resolve(owner,first.id,first.token,response);
    assert.equal((await submit()).status,'uncertain');
    await assert.rejects(submit(), /核对/);
    assert.equal(f.manager.list().length,Number(admitted));
    await f.restart();
    const restored = new PersonalDecisionService(id => id === owner);
    f.manager.setProjectDecisionService(restored);
    const [card] = restored.pending(owner);
    assert.equal(card.state,'uncertain');
    assert.equal(card.choices.length,0);
    await assert.rejects(restored.resolve(owner,card.id,card.token,response), /核对/);
    assert.equal((await restored.check(owner,card.id,card.token)).status,admitted ? 'resolved' : 'uncertain');
    if (!admitted) await restored.stopChecking(owner,card.id,card.token);
    assert.equal(restored.count(owner),0);
    assert.equal(f.manager.list().length,Number(admitted));
    assert.equal(f.sends.length,1+Number(admitted));
    await f.restart();
    assert.equal(f.cards.size,0);
  });
}

test('current-project references are not project names and preserve explicit literal names', () => {
  const candidates = ['小账本','本项目中心','该项目','此岸','当前版本','这个月','本','本项目','当前项目']
    .map(name=>({path:'/project/'+name}));
  for (const ref of ['本项目','此项目','当前项目','这个项目']) {
    for (const text of ['读取'+ref+'的记录.txt','请在'+ref+'里核对数据','给'+ref+'新增功能'])
      assert.deepEqual(authoredProjectTargets(text,candidates),[],text);
  }
  for (const name of ['本','本项目','当前项目','小账本','此岸','当前版本','这个月'])
    assert.deepEqual(authoredProjectTargets('读取「'+name+'」项目的资料',candidates),[name]);
  assert.deepEqual(authoredProjectTargets('在本项目中心里核对数据',candidates),['本项目中心']);
  assert.deepEqual(authoredProjectTargets('读取小账本项目的流水.csv',candidates),['小账本']);
  assert.deepEqual(authoredProjectTargets('请在这个月项目里核对',candidates),['这个月']);
  assert.deepEqual(authoredProjectTargets('读取未知项目的记录.csv',candidates),['未知']);
  assert.deepEqual(authoredProjectTargets('在此项目管理平台里核对数据',[]),['此项目管理平台']);
  assert.deepEqual(authoredProjectTargets('在本项目中心里检查数据',[]),['本项目中心']);
});

for (const ref of ['本项目','此项目','当前项目','这个项目']) {
  test('current-project wording routes the original input and worker to the bound default · '+ref, async t => {
    const f = fixture(t);
    const duplicate = f.path('other/默认项目');
    f.collaborative.add(duplicate);
    f.permitted.add(duplicate);
    const text = '读取'+ref+'的片段.txt，把五行章节标题和时间原样作为最终交付正文。请只在对话中交付这五行，保留换行，不添加标题、说明、引号或代码框，不创建文件。 只用内置文件工具，不用终端、网络或外发。完成后一次告诉我。';
    const input = f.input(text);
    assert.equal(f.cards.size,0);
    assert.equal(f.sends.length,1);
    assert.equal(f.sends[0].input.text,text);
    f.consume(input);
    const worker = await f.create({goal:'读取片段.txt，保留原文。',noTerminal:true});
    assert.equal(f.host.catalog.get(worker.sessionId!).workspace,f.fallback);
    assert.equal(f.cards.size,0);
  });
}

test('current project binds to the sole matter directory, never to the assistant default', async t => {
  const f = fixture(t);
  const matterId = f.manager.createMatter({type:'createMatter',id:f.owner.id,requestId:randomUUID(),
    title:'项目核对',goal:'',projects:[f.first],files:[],dispatch:false});
  const input = f.input('请在此项目里整理资料。',{matterId});
  assert.equal(f.cards.size,0);
  f.consume(input);
  const worker = await f.create({matterId,projectIndex:1});
  assert.equal(f.host.catalog.get(worker.sessionId!).workspace,f.first);
});

for (const text of ['读取当前项目的说明.txt。','从本项目中读取说明.txt。','这个项目里有一份记录，请核对。']) {
  test('current project with no selected default cannot silently recruit a collaboration project · '+text, t => {
    const f = fixture(t);
    f.owner.delegationRoot = undefined;
    f.host.catalog.save(f.owner);
    f.input(text);
    assert.equal(f.sends.length,0);
    assert.equal(f.cards.size,1);
  });
}

test('current project in a multi-project matter asks once before any admission, even with homonyms', async t => {
  const f = fixture(t);
  const {decisions,owner,matter,card,pick} = matterChoices(f);
  const matterId = matter('项目核对');
  const request = f.input('请在这个项目里检查目录。',{matterId});
  assert.equal(f.sends.length,0);
  assert.equal(decisions.count(owner),1);
  const choice = card(matterId);
  assert.deepEqual(new Set(choice.choices.map(item=>item.detail)),new Set([f.first,f.second]));
  await pick(choice,f.second);
  f.consume(request);
  const worker = await f.create({matterId,projectIndex:2});
  assert.equal(f.host.catalog.get(worker.sessionId!).workspace,f.second);
});

test('a distinct literal project and a current-project reference remain separate targets', t => {
  const f = fixture(t);
  f.input('读取本项目的记录.txt，在报表助手项目里更新展示。');
  assert.equal(f.sends.length,0);
  assert.equal(f.cards.size,1);
  assert.deepEqual(new Set([...f.cards.values()][0].choices.map(item=>item.detail)),new Set([f.fallback,f.first]));
});

test('a literal homonym of a current-project reference does not silently redirect a request', t => {
  const f = fixture(t);
  const named = f.path('other/本');
  f.permitted.add(named);
  f.collaborative.add(named);
  f.input('读取本项目的记录.txt。');
  assert.equal(f.sends.length,0);
  assert.equal(f.cards.size,1);
  assert.deepEqual(new Set([...f.cards.values()][0].choices.map(item=>item.detail)),new Set([f.fallback,named]));
});


test('desktop delegates unrelated new work to one private project and preserves explicit project selection', async t => {
  const f = fixture(t, true);
  const home = join(f.host.root + ' Projects', f.owner.id, '个人助理');
  assert.equal(f.owner.delegationRoot, home);
  assert.equal(f.owner.personalHome?.previous?.path, f.fallback);
  const start = f.input('请整理报名材料，保存汇总文件。', { personalChat: true });
  assert.equal(f.cards.size, 0);
  assert.ok(f.sends[0].context?.includes(home));
  assert.ok(!f.sends[0].context?.includes(f.fallback));
  f.consume(start);
  const t1 = await f.create({title:'整理报名材料',goal:'整理报名材料，保存汇总文件'});
  assert.equal(f.host.catalog.get(t1.sessionId!).workspace, home);
  assert.equal(f.host.catalog.get(t1.sessionId!).temporary, false);
  const next = f.input(exportRequest);
  f.consume(next);
  const t2 = await f.create();
  assert.equal(f.host.catalog.get(t2.sessionId!).workspace, f.first);
  writeFileSync(join(home, '留存.txt'), '资料保留');
  await f.restart();
  assert.equal(f.owner.delegationRoot, home);
  const resumed = f.input('查看刚才保存的汇总。');
  f.consume(resumed);
  const t3 = await f.create({title:'核对报名材料',goal:'查看汇总'});
  assert.equal(f.host.catalog.get(t3.sessionId!).workspace, home);
  assert.deepEqual(readdirSync(home), ['留存.txt']);
  assert.deepEqual(readdirSync(f.fallback), []);
});

test('desktop refuses a substituted private project before sending a new request', async t => {
  const f = fixture(t, true);
  const home = f.owner.delegationRoot!;
  renameSync(home, home + '.moved');
  symlinkSync(f.first, home, 'dir');
  assert.throws(() => f.input('查看我的文件'), /个人助理项目不可用/);
  await f.restart();
  assert.throws(() => f.input('查看我的文件'), /个人助理项目不可用/);
  assert.equal(f.sends.length, 0);
  assert.deepEqual(readdirSync(f.first), []);
  assert.deepEqual(readdirSync(f.fallback), []);
});
