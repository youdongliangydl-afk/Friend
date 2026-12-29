import assert from 'node:assert/strict';
import test from 'node:test';
import type { Profile, Settings, Task } from '../src/pi/shared';
import { draftDelivery, type MatterGroup } from '../src/pi/renderer/assistant-desk';
import { attachmentProject, mergeDraftPaths, mentionAtCaret, mentionOptions, type MentionOption } from '../src/pi/renderer/mention-options';

function makeProfile(id: string, patch: Partial<Profile> = {}): Profile {
  return { id, model: 'model-' + id, baseUrl: 'http://localhost', locked: false, active: false, ...patch };
}

function makeSettings(patch: Partial<Settings> = {}): Settings {
  return {
    profiles: [makeProfile('active', { active: true, model: 'model-active' })],
    defaultMode: 'steer',
    permission: 'ask',
    webProvider: 'none',
    webConfigured: false,
    ...patch,
  };
}

function makeTask(patch: Partial<Task> = {}): Task {
  return {
    id: 't1',
    matterId: 'm1',
    delegationId: 'd1',
    topic: '',
    title: '任务',
    goal: '',
    sessionId: 's1',
    workspace: '/workspace',
    status: 'done',
    summary: '',
    created: 1,
    updated: 10,
    takeover: false,
    pending: [],
    files: [],
    runs: [],
    ...patch,
  };
}

function makeGroup(key: string, title: string, tasks: Task[], patch: Partial<MatterGroup> = {}): MatterGroup {
  return { key, id: patch.id ?? key.slice(key.indexOf(':') + 1), title, tasks, updated: 10, ...patch };
}

function byKind(options: MentionOption[], kind: MentionOption['kind']) {
  return options.filter((option) => option.kind === kind);
}

test('默认项目文件优先：精确名在前、最多 8 条，末尾是添加本地文件', () => {
  const paths = ['src/a.ts.copy', 'a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts', 'h.ts', 'i.ts'];
  const exact = mentionOptions({
    query: 'a.ts',
    paths,
    settings: makeSettings(),
    skills: [],
    delegate: false,
  });
  const matched = byKind(exact, 'file');
  assert.deepEqual(
    matched.map((option) => option.label),
    ['a.ts', 'src/a.ts.copy'],
  );
  assert.deepEqual(
    matched.map((option) => option.value),
    ['a.ts', 'src/a.ts.copy'],
  );
  assert.ok(matched.every((option) => option.group === '项目文件' && option.kind === 'file'));

  const all = mentionOptions({
    query: '',
    paths,
    settings: makeSettings(),
    skills: [],
    delegate: false,
  });
  assert.equal(byKind(all, 'file').length, 8);
  assert.equal(all.at(-1)?.group, '添加文件');
  assert.equal(all.at(-1)?.label, '添加本地文件');
  assert.equal(all.at(-1)?.kind, 'local');
  assert.deepEqual(
    [...new Set(all.map((option) => option.key))],
    all.map((option) => option.key),
  );

  const again = mentionOptions({
    query: '',
    paths,
    settings: makeSettings(),
    skills: [],
    delegate: false,
  });
  assert.deepEqual(
    again.map((option) => option.key),
    all.map((option) => option.key),
  );
});

test('有 groups 时按事项、任务、交付文件、项目文件、技能、添加文件排序', () => {
  const file = {
    path: 'out/report.md',
    sessionId: 's1',
    at: 10,
    version: 'v1',
    snapshotAvailable: true,
  };
  const task = makeTask({ id: 't1', title: '写报告', matterId: 'm1', files: [file] });
  const matter = makeGroup('matter:m1', '项目 A', [task], { hint: '客户甲' });
  const options = mentionOptions({
    query: '',
    paths: ['README.md'],
    settings: makeSettings(),
    skills: ['python'],
    delegate: false,
    groups: [matter],
  });

  assert.deepEqual(
    [...new Set(options.map((option) => option.group))],
    ['事项', '任务', '交付文件', '项目文件', '技能', '添加文件'],
  );

  const matterOption = byKind(options, 'matter')[0];
  assert.equal(matterOption.label, '项目 A · 客户甲');
  assert.equal(matterOption.key, 'matter:m1');
  assert.equal(matterOption.value, 'matter:m1');

  const taskOption = byKind(options, 'task')[0];
  assert.equal(taskOption.key, 'task:t1');
  assert.equal(taskOption.label, '写报告');
  assert.equal(taskOption.value, 't1');
  assert.equal(taskOption.detail, '项目 A · 客户甲');

  const deliveryOption = byKind(options, 'delivery')[0];
  const reference = draftDelivery('t1', file);
  assert.equal(deliveryOption.key, reference);
  assert.equal(deliveryOption.value, reference);
  assert.equal(deliveryOption.group, '交付文件');
  assert.ok(deliveryOption.detail?.includes('写报告'));
  assert.ok(deliveryOption.detail?.includes('项目 A · 客户甲'));

  assert.deepEqual(
    byKind(options, 'file').map((option) => option.label),
    ['README.md'],
  );
  assert.deepEqual(
    byKind(options, 'skill').map((option) => option.label),
    ['python'],
  );
  assert.equal(options.at(-1)?.kind, 'local');
  assert.equal(new Set(options.map((option) => option.key)).size, options.length);
});

test('同名事项和同名任务用标题、副标题区分，并支持按副标题搜索', () => {
  const emptyA = makeGroup('matter:a', '同名事项', [], { hint: '客户甲' });
  const emptyB = makeGroup('matter:b', '同名事项', [], { hint: '客户乙' });
  const both = mentionOptions({
    query: '',
    paths: [],
    settings: makeSettings(),
    skills: [],
    delegate: false,
    groups: [emptyA, emptyB],
  });
  assert.deepEqual(
    byKind(both, 'matter').map((option) => option.label),
    ['同名事项 · 客户甲', '同名事项 · 客户乙'],
  );

  const filtered = mentionOptions({
    query: '客户乙',
    paths: [],
    settings: makeSettings(),
    skills: [],
    delegate: false,
    groups: [emptyA, emptyB],
  });
  assert.deepEqual(
    byKind(filtered, 'matter').map((option) => option.label),
    ['同名事项 · 客户乙'],
  );

  const taskA = makeTask({ id: 'ta', title: '整理资料', matterId: 'a' });
  const taskB = makeTask({ id: 'tb', title: '整理资料', matterId: 'b' });
  const groupA = makeGroup('matter:a', '甲事项', [taskA], { hint: '客户甲' });
  const groupB = makeGroup('matter:b', '乙事项', [taskB], { hint: '客户乙' });
  const tasks = mentionOptions({
    query: '整理资料',
    paths: [],
    settings: makeSettings(),
    skills: [],
    delegate: false,
    groups: [groupA, groupB],
  });
  const taskOptions = byKind(tasks, 'task');
  assert.equal(taskOptions.length, 2);
  assert.deepEqual(
    taskOptions.map((option) => option.detail),
    ['甲事项 · 客户甲', '乙事项 · 客户乙'],
  );
  assert.deepEqual(
    taskOptions.map((option) => option.value),
    ['ta', 'tb'],
  );
});

test('旧任务仍可引用但不冒充事项，空任务事项也可引用', () => {
  const legacyFile = {
    path: 'out/old.md',
    sessionId: 's1',
    at: 5,
    version: 'v1',
    snapshotAvailable: true,
  };
  const noVersionFile = {
    path: 'out/unsaved.md',
    sessionId: 's1',
    at: 6,
  };
  const legacyTask = makeTask({
    id: 'legacy',
    matterId: '',
    title: '旧任务',
    topic: '旧任务',
    files: [legacyFile, noVersionFile],
  });
  const legacy = makeGroup('task:legacy', '旧任务', [legacyTask]);
  const empty = makeGroup('matter:empty', '空事项', []);
  const options = mentionOptions({
    query: '',
    paths: [],
    settings: makeSettings(),
    skills: [],
    delegate: false,
    groups: [legacy, empty],
  });

  assert.deepEqual(
    byKind(options, 'matter').map((option) => option.label),
    ['空事项'],
  );
  assert.deepEqual(
    byKind(options, 'task').map((option) => option.value),
    ['legacy'],
  );
  assert.deepEqual(
    byKind(options, 'delivery').map((option) => option.key),
    [draftDelivery('legacy', legacyFile)],
  );
  const searched = mentionOptions({
    query: '空事项',
    paths: [],
    settings: makeSettings(),
    skills: [],
    delegate: false,
    groups: [legacy, empty],
  });
  assert.deepEqual(
    byKind(searched, 'matter').map((option) => option.value),
    ['matter:empty'],
  );
});

test('交付文件同任务同路径只取最新版本，最新快照不可用时不回退旧版', () => {
  const files = [
    { path: 'out/a.md', sessionId: 's1', at: 10, version: 'a1', snapshotAvailable: true },
    { path: 'out/a.md', sessionId: 's1', at: 20, version: 'a2', snapshotAvailable: true },
    { path: 'out/b.md', sessionId: 's1', at: 10, version: 'b1', snapshotAvailable: true },
    { path: 'out/b.md', sessionId: 's1', at: 20, version: 'b2', snapshotAvailable: false },
    { path: 'out/c.md', sessionId: 's1', at: 10, version: 'c1', snapshotAvailable: true },
    { path: 'out/c.md', sessionId: 's1', at: 20, snapshotAvailable: true },
  ];
  const task = makeTask({ id: 't1', title: '生成报告', files });
  const group = makeGroup('matter:m1', '报告事项', [task]);
  const options = mentionOptions({
    query: '',
    paths: [],
    settings: makeSettings(),
    skills: [],
    delegate: false,
    groups: [group],
  });
  const deliveries = byKind(options, 'delivery');
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].label, 'out/a.md');
  assert.equal(deliveries[0].key, draftDelivery('t1', files[1]));
  assert.ok(!deliveries.some((option) => option.key === draftDelivery('t1', files[0])));
  assert.ok(!deliveries.some((option) => option.key === draftDelivery('t1', files[4])));
});

test('delegate=true 过滤锁定或缺失模型的 Agent，置顶优先且不暴露 prompt', () => {
  const profileActive = makeProfile('p-active', { active: true, model: 'model-active' });
  const profileLocked = makeProfile('p-locked', { active: false, locked: true, model: 'model-locked' });
  const profilePassed = makeProfile('p-passed', { active: false, status: 'passed', model: 'model-passed' });
  const settings = makeSettings({
    profiles: [profileActive, profileLocked, profilePassed],
    agents: [
      {
        id: 'follow',
        name: '跟随者',
        prompt: 'SECRET PROMPT follow',
        pinned: false,
      },
      {
        id: 'locked-agent',
        name: '锁定的',
        prompt: 'SECRET PROMPT locked',
        pinned: false,
        profileId: 'p-locked',
      },
      {
        id: 'passed-agent',
        name: '通过者',
        prompt: 'SECRET PROMPT passed',
        pinned: false,
        profileId: 'p-passed',
      },
      {
        id: 'missing-agent',
        name: '缺失模型',
        prompt: 'SECRET PROMPT missing',
        pinned: false,
        profileId: 'p-missing',
      },
      {
        id: 'pinned-agent',
        name: '置顶者',
        prompt: 'SECRET PROMPT pinned',
        pinned: true,
        profileId: 'p-passed',
      },
    ],
  });
  const options = mentionOptions({
    query: '',
    paths: [],
    settings,
    skills: [],
    delegate: true,
  });
  const agents = byKind(options, 'agent');
  assert.deepEqual(
    agents.map((option) => option.label),
    ['置顶者', '跟随者', '通过者'],
  );
  assert.deepEqual(
    agents.map((option) => option.value),
    ['pinned-agent', 'follow', 'passed-agent'],
  );
  assert.equal(agents[0].detail, 'model-passed');
  assert.equal(agents[1].detail, '跟随当前模型');
  assert.equal(agents[2].detail, 'model-passed');
  assert.ok(agents.every((option) => option.group === '子 Agent'));
  assert.ok(!JSON.stringify(options).includes('SECRET PROMPT'));

  const byId = mentionOptions({
    query: 'passed-agent',
    paths: [],
    settings,
    skills: [],
    delegate: true,
  });
  assert.deepEqual(
    byKind(byId, 'agent').map((option) => option.label),
    ['通过者'],
  );
  const byName = mentionOptions({
    query: '置顶',
    paths: [],
    settings,
    skills: [],
    delegate: true,
  });
  assert.deepEqual(
    byKind(byName, 'agent').map((option) => option.label),
    ['置顶者'],
  );

  const lockedCurrent = mentionOptions({
    query: '',
    paths: [],
    settings,
    skills: [],
    delegate: true,
    profileId: 'p-locked',
  });
  assert.deepEqual(
    byKind(lockedCurrent, 'agent').map((option) => option.label),
    ['置顶者', '通过者'],
  );

  const noDelegate = mentionOptions({
    query: '',
    paths: [],
    settings,
    skills: [],
    delegate: false,
  });
  assert.equal(byKind(noDelegate, 'agent').length, 0);
});

test('技能组 label 与 value 都是技能名，按名称大小写不敏感搜索并限制条数', () => {
  const options = mentionOptions({
    query: 'PY',
    paths: [],
    settings: makeSettings(),
    skills: ['python', 'Postgres', 'py-helper'],
    delegate: false,
  });
  const skills = byKind(options, 'skill');
  assert.deepEqual(
    skills.map((option) => option.label),
    ['python', 'py-helper'],
  );
  assert.deepEqual(
    skills.map((option) => option.value),
    ['python', 'py-helper'],
  );
  assert.ok(skills.every((option) => option.group === '技能' && option.key === 'skill:' + option.label));

  const exact = mentionOptions({
    query: 'py',
    paths: [],
    settings: makeSettings(),
    skills: ['python', 'py'],
    delegate: false,
  });
  assert.deepEqual(
    byKind(exact, 'skill').map((option) => option.label),
    ['py', 'python'],
  );

  const many = mentionOptions({
    query: '',
    paths: [],
    settings: makeSettings(),
    skills: Array.from({ length: 9 }, (_, index) => 'skill-' + index),
    delegate: false,
  });
  const limited = byKind(many, 'skill');
  assert.equal(limited.length, 5);
  assert.ok(limited.length >= 4 && limited.length <= 6);
});

test('各组先过滤后限制，前面的不匹配不会挤掉后面的匹配项', () => {
  const groups = Array.from({ length: 8 }, (_, index) =>
    makeGroup('matter:m' + index, index === 7 ? '目标事项' : '无关事项 ' + index, []),
  );
  const options = mentionOptions({
    query: '目标',
    paths: [],
    settings: makeSettings(),
    skills: [],
    delegate: false,
    groups,
  });
  assert.deepEqual(
    byKind(options, 'matter').map((option) => option.value),
    ['matter:m7'],
  );
});

test('filesOnly 或 query 带 / 时只返回项目文件/目录，并支持文件夹导航', () => {
  const paths = ['src/a.ts', 'src/lib/', 'src/lib/b.ts', 'README.md'];
  const onlyFiles = mentionOptions({
    query: 'read',
    paths,
    settings: makeSettings(),
    skills: ['python'],
    delegate: true,
    groups: [makeGroup('matter:m1', '事项', [])],
    filesOnly: true,
  });
  assert.deepEqual(
    onlyFiles.map((option) => option.label),
    ['README.md'],
  );
  assert.ok(onlyFiles.every((option) => option.kind === 'file' && option.group === '项目文件'));
  assert.ok(onlyFiles.every((option) => option.value === option.label));

  const navigated = mentionOptions({
    query: 'src/',
    paths,
    settings: makeSettings(),
    skills: ['python'],
    delegate: true,
    groups: [makeGroup('matter:m1', '事项', [])],
  });
  assert.deepEqual(
    navigated.map((option) => option.label),
    ['src/a.ts', 'src/lib/'],
  );
  assert.ok(navigated.every((option) => option.kind === 'file' && option.group === '项目文件'));
  assert.ok(navigated.every((option) => option.value === option.label));

  const deeper = mentionOptions({
    query: 'src/lib/',
    paths,
    settings: makeSettings(),
    skills: [],
    delegate: false,
  });
  assert.deepEqual(
    deeper.map((option) => option.label),
    ['src/lib/b.ts'],
  );

  const derived = mentionOptions({
    query: 'src/pi/',
    paths: ['src/pi/worker.ts'],
    settings: makeSettings(),
    skills: [],
    delegate: false,
  });
  assert.deepEqual(
    derived.map((option) => option.label),
    ['src/pi/worker.ts'],
  );

  const rootFolder = mentionOptions({
    query: 'src/',
    paths: ['src/pi/worker.ts', 'src/other.ts'],
    settings: makeSettings(),
    skills: [],
    delegate: false,
  });
  assert.deepEqual(
    rootFolder.map((option) => option.label),
    ['src/pi/', 'src/other.ts'],
  );
});

test('draft merges native selection and @ reference only for the literal project path', () => {
  const work = attachmentProject({kind:'chat', workspace:'/x/A', delegationRoot:'/x/B'});
  const personal = attachmentProject({kind:'assistant', workspace:'/x/A', delegationRoot:'/x/B'});
  assert.equal(work,'/x/A');
  assert.equal(personal,'/x/B');
  const file = 'src/方案.md', first = '/x/A/' + file, second = '/x/B/' + file;
  assert.deepEqual(mergeDraftPaths(work,[file,first,second]), [first,second]);
  assert.deepEqual(mergeDraftPaths(work,[first,second,file]), [first,second]);
  assert.deepEqual(mergeDraftPaths(personal,[file,first,second]), [second,first]);
  assert.deepEqual(mergeDraftPaths(work,[file,file]),[file]);
  assert.deepEqual(mergeDraftPaths('/',[file,'/' + file]),['/' + file]);
  const literals = ['src/plan.md','src/Plan.md','src/../plan.md','./plan.md','plan.md','/x/A/src/../plan.md'];
  assert.deepEqual(mergeDraftPaths(work,literals),literals);
});

test('Chinese delimiters open @ references without replacing punctuation or matching mailbox names', () => {
  for (const before of ['', '引用：', '核对。', '引用，', '核对', '引用： ', '、', '；', '（', '？', '「', '𠀀', '组合\n']) {
    assert.deepEqual(mentionAtCaret(before + '@'), { start: before.length, search: '' });
    assert.deepEqual(mentionAtCaret(before + '@本周/表格'), { start: before.length, search: '本周/表格' });
  }
  for (const literal of ['a@', 'a+list@host', 'a.b@host', '@@', '核对@会话 ', '目录/@']) {
    assert.equal(mentionAtCaret(literal), null);
  }
});
