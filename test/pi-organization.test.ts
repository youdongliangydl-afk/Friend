import assert from 'node:assert/strict';
import test from 'node:test';
import {
  organizationKey,
  organize,
  projectName,
  readOrganization,
  sectionFor,
  type Organization,
  type OrganizationAction,
} from '../src/pi/renderer/sidebar-organization';

function base(): Organization {
  return readOrganization({
    sections: [
      { id: 'work', name: '工作' },
      { id: 'life', name: '生活' },
    ],
    projectSection: { '/repo/a': 'work', '/repo/b': 'life' },
    sessionSection: { 'sess-1': 'work' },
    projectNames: { '/repo/a': '甲项目' },
    pinned: ['/repo/b'],
  });
}

test('readOrganization 容错损坏数据和继承属性', () => {
  assert.equal(organizationKey, 'friend:sidebar-organization-v1');
  const empty = readOrganization(undefined);
  assert.deepEqual(empty, {
    sections: [],
    projectSection: {},
    sessionSection: {},
    projectNames: {},
    pinned: [],
  });
  for (const input of [
    undefined,
    null,
    'oops',
    3,
    [],
    { sections: 'broken', projectSection: [], pinned: {} },
  ])
    assert.deepEqual(readOrganization(input), empty);

  const raw = JSON.parse(
    '{"sections":[{"id":"s1","name":"工作"}],"projectSection":{"__proto__":"s1","constructor":"s1","/repo/a":"s1","/repo/b":"nope","__forest-temporary__":"s1"},"sessionSection":{"sess-1":"s1","__proto__":"s1"},"projectNames":{"__proto__":"polluted","constructor":"ctor","/repo/a":" 别名 ","/repo/b":""},"pinned":["/repo/a","/repo/a","__forest-temporary__",3,"/repo/b"]}',
  );
  const org = readOrganization(raw);
  assert.deepEqual(org.sections, [{ id: 's1', name: '工作' }]);
  assert.deepEqual(org.projectSection, { '/repo/a': 's1' });
  assert.deepEqual(org.sessionSection, { 'sess-1': 's1' });
  assert.deepEqual(org.projectNames, { '/repo/a': '别名' });
  assert.deepEqual(org.pinned, ['/repo/a', '/repo/b']);
  assert.equal(Object.getPrototypeOf(org.projectSection), Object.prototype);
  assert.equal(Object.hasOwn(org.projectSection, '__proto__'), false);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('readOrganization 分区名归一化、去重与长度限制', () => {
  const org = readOrganization({
    sections: [
      { id: ' a ', name: '  ＡＢＣ  ' },
      { id: 'a', name: 'other' },
      { id: 'b', name: 'abc' },
      { id: 'c', name: 'x'.repeat(50) },
      { id: 'd', name: 'x'.repeat(40) + 'tail' },
      { id: 'e', name: '   ' },
      { id: '', name: '无 ID' },
      { id: 'f', name: 123 },
    ],
  });
  assert.deepEqual(org.sections, [
    { id: 'a', name: 'ABC' },
    { id: 'c', name: 'x'.repeat(40) },
  ]);
});

test('readOrganization 清理悬空归属并保留别名置顶顺序', () => {
  const org = readOrganization({
    sections: [
      { id: 'work', name: '工作' },
      { id: 'home', name: '家庭' },
    ],
    projectSection: { '/repo/a': 'work', '/repo/b': 'ghost', '__forest-temporary__': 'work' },
    sessionSection: { 'sess-1': 'home', '__forest-temporary__': 'work' },
    projectNames: { '/repo/a': '甲', '/repo/b': '   ', '__forest-temporary__': '临时' },
    pinned: ['/repo/b', '/repo/a', '/repo/b', '__forest-temporary__'],
  });
  assert.deepEqual(org.projectSection, { '/repo/a': 'work' });
  assert.deepEqual(org.sessionSection, { 'sess-1': 'home', '__forest-temporary__': 'work' });
  assert.deepEqual(org.projectNames, { '/repo/a': '甲' });
  assert.deepEqual(org.pinned, ['/repo/b', '/repo/a']);
});

test('create 校验名称 ID，并同时移动目标', () => {
  const state = base();
  const snapshot = JSON.stringify(state);
  assert.throws(() => organize(state, { type: 'create', id: 'x', name: '   ' }), /不能为空/);
  assert.throws(() => organize(state, { type: 'create', id: 'work', name: '其它' }), /ID 已存在/);
  assert.throws(() => organize(state, { type: 'create', id: 'x', name: '  工作  ' }), /已存在/);
  assert.throws(
    () =>
      organize(state, { type: 'create', id: 't', name: '临时', target: { project: '__forest-temporary__' } }),
    /临时项目/,
  );

  const worked = organize(state, { type: 'create', id: 'en', name: 'Work' });
  assert.throws(() => organize(worked, { type: 'create', id: 'dup', name: '  ｗｏｒｋ ' }), /已存在/);

  const project = organize(state, {
    type: 'create',
    id: 'fav',
    name: '收藏',
    target: { project: '/repo/c' },
  });
  assert.deepEqual(project.sections[project.sections.length - 1], { id: 'fav', name: '收藏' });
  assert.equal(sectionFor(project, { project: '/repo/c' }), 'fav');
  assert.equal(sectionFor(project, { session: 'sess-1' }), 'work');

  const session = organize(state, { type: 'create', id: 'fav', name: '收藏', target: { session: 'sess-2' } });
  assert.equal(sectionFor(session, { session: 'sess-2' }), 'fav');
  assert.equal(sectionFor(session, { project: '/repo/a' }), 'work');

  const long = organize(readOrganization(undefined), { type: 'create', id: 'long', name: '名'.repeat(50) });
  assert.equal(long.sections[0].name.length, 40);
  assert.equal(JSON.stringify(state), snapshot);
});

test('rename 校验重名并生成新状态', () => {
  const state = base();
  const snapshot = JSON.stringify(state);
  const renamed = organize(state, { type: 'rename', id: 'work', name: '  ＷＯＲＫ  ' });
  assert.equal(renamed.sections.find((section) => section.id === 'work')?.name, 'WORK');
  assert.notEqual(renamed, state);
  assert.notEqual(renamed.sections, state.sections);
  assert.equal(JSON.stringify(state), snapshot);
  assert.equal(organize(state, { type: 'rename', id: 'work', name: ' 工作 ' }).sections[0].name, '工作');
  assert.throws(() => organize(state, { type: 'rename', id: 'work', name: '生活' }), /已存在/);
  assert.throws(() => organize(state, { type: 'rename', id: 'work', name: '   ' }), /不能为空/);
  assert.throws(() => organize(state, { type: 'rename', id: 'missing', name: '新' }), /不存在/);
});

test('remove 清理分区归属但保留其他数据', () => {
  const state = base();
  const snapshot = JSON.stringify(state);
  const removed = organize(state, { type: 'remove', id: 'work' });
  assert.deepEqual(
    removed.sections.map((section) => section.id),
    ['life'],
  );
  assert.deepEqual(removed.projectSection, { '/repo/b': 'life' });
  assert.deepEqual(removed.sessionSection, {});
  assert.deepEqual(removed.projectNames, state.projectNames);
  assert.deepEqual(removed.pinned, state.pinned);
  assert.equal(sectionFor(removed, { project: '/repo/a' }), undefined);
  assert.equal(JSON.stringify(state), snapshot);
  assert.throws(() => organize(state, { type: 'remove', id: 'nope' }), /不存在/);
});

test('move 隔离项目与会话归属，未传 id 回到默认分区', () => {
  const state = base();
  const snapshot = JSON.stringify(state);
  const moved = organize(state, { type: 'move', target: { project: '/repo/a' }, id: 'life' });
  assert.equal(sectionFor(moved, { project: '/repo/a' }), 'life');
  assert.equal(sectionFor(moved, { session: 'sess-1' }), 'work');
  assert.equal(sectionFor(state, { project: '/repo/a' }), 'work');

  const session = organize(state, { type: 'move', target: { session: 'sess-1' }, id: 'life' });
  assert.equal(sectionFor(session, { session: 'sess-1' }), 'life');
  assert.equal(sectionFor(session, { project: '/repo/a' }), 'work');

  const back = organize(moved, { type: 'move', target: { project: '/repo/a' } });
  assert.equal(sectionFor(back, { project: '/repo/a' }), undefined);
  assert.equal(Object.hasOwn(back.projectSection, '/repo/a'), false);
  assert.equal(sectionFor(back, { project: '/repo/b' }), 'life');

  const tempSession = organize(state, {
    type: 'move',
    target: { session: '__forest-temporary__' },
    id: 'life',
  });
  assert.equal(sectionFor(tempSession, { session: '__forest-temporary__' }), 'life');

  assert.throws(
    () => organize(state, { type: 'move', target: { project: '/repo/a' }, id: 'missing' }),
    /不存在/,
  );
  assert.throws(
    () => organize(state, { type: 'move', target: { project: '__forest-temporary__' }, id: 'life' }),
    /临时项目/,
  );
  assert.throws(
    () => organize(state, { type: 'move', target: { project: '__forest-temporary__' } }),
    /临时项目/,
  );
  assert.equal(JSON.stringify(state), snapshot);
});

test('sectionFor 区分归属且不读取继承属性', () => {
  const state = readOrganization({
    sections: [{ id: 'work', name: '工作' }],
    projectSection: { '/repo/a': 'work', '/repo/ghost': 'missing' },
    sessionSection: { 'sess-1': 'work' },
  });
  assert.equal(sectionFor(state, { project: '/repo/a' }), 'work');
  assert.equal(sectionFor(state, { session: 'sess-1' }), 'work');
  assert.equal(sectionFor(state, { project: '/repo/ghost' }), undefined);
  assert.equal(sectionFor(state, { project: 'toString' }), undefined);
  assert.equal(sectionFor(state, { session: 'constructor' }), undefined);
  assert.equal(sectionFor(state, { project: '__forest-temporary__' }), undefined);
  assert.equal(sectionFor(state, { session: '__forest-temporary__' }), undefined);
});

test('reorder 相邻重排，边界生成新状态，非法方向报错', () => {
  const state = readOrganization({
    sections: [
      { id: 'a', name: '一' },
      { id: 'b', name: '二' },
      { id: 'c', name: '三' },
    ],
  });
  const snapshot = JSON.stringify(state);
  assert.deepEqual(
    organize(state, { type: 'reorder', id: 'c', direction: -1 }).sections.map((section) => section.id),
    ['a', 'c', 'b'],
  );
  assert.deepEqual(
    organize(state, { type: 'reorder', id: 'a', direction: 1 }).sections.map((section) => section.id),
    ['b', 'a', 'c'],
  );
  const boundary = organize(state, { type: 'reorder', id: 'a', direction: -1 });
  assert.deepEqual(
    boundary.sections.map((section) => section.id),
    ['a', 'b', 'c'],
  );
  assert.notEqual(boundary, state);
  assert.throws(
    () =>
      organize(state, {
        type: 'reorder',
        id: 'a',
        direction: 0,
      } as unknown as OrganizationAction),
    /方向/,
  );
  assert.throws(() => organize(state, { type: 'reorder', id: 'z', direction: 1 }), /不存在/);
  assert.equal(JSON.stringify(state), snapshot);
});

test('projectName 回退目录名，别名可设置与恢复', () => {
  const state = base();
  const snapshot = JSON.stringify(state);
  assert.equal(projectName(state, '/repo/a'), '甲项目');
  assert.equal(projectName(state, '/repo/b'), 'b');
  assert.equal(projectName(state, '/Users/me/friend/'), 'friend');
  assert.equal(projectName(state, '/'), '/');

  const named = organize(state, { type: 'projectName', project: '/repo/b', name: '  乙项目  ' });
  assert.equal(projectName(named, '/repo/b'), '乙项目');
  assert.equal(projectName(named, '/repo/new'), 'new');
  const restored = organize(named, { type: 'projectName', project: '/repo/b', name: '   ' });
  assert.equal(projectName(restored, '/repo/b'), 'b');
  assert.equal(projectName(state, '/repo/b'), 'b');
  assert.equal(projectName(state, '/repo/a'), '甲项目');
  assert.equal(JSON.stringify(state), snapshot);

  assert.throws(
    () => organize(state, { type: 'projectName', project: '__forest-temporary__', name: '临时' }),
    /临时项目/,
  );
  assert.throws(() => organize(state, { type: 'projectName', project: '   ', name: 'x' }), /项目标识/);
});

test('pin 切换置顶，追加后移除，不修改入参和其他数据', () => {
  const state = base();
  const snapshot = JSON.stringify(state);
  const pinned = organize(state, { type: 'pin', project: '/repo/a' });
  assert.deepEqual(pinned.pinned, ['/repo/b', '/repo/a']);
  const again = organize(pinned, { type: 'pin', project: '/repo/a' });
  assert.deepEqual(again.pinned, ['/repo/b']);
  assert.notEqual(again, pinned);
  const unpinned = organize(pinned, { type: 'pin', project: '/repo/b' });
  assert.deepEqual(unpinned.pinned, ['/repo/a']);
  assert.deepEqual(pinned.pinned, ['/repo/b', '/repo/a']);
  assert.deepEqual(pinned.sections, state.sections);
  assert.deepEqual(pinned.projectNames, state.projectNames);
  assert.deepEqual(state.pinned, ['/repo/b']);
  assert.equal(JSON.stringify(state), snapshot);
  assert.throws(() => organize(state, { type: 'pin', project: '__forest-temporary__' }), /临时项目/);
});

test('项目标识仅接受非空绝对路径，损坏本机数据略过', () => {
  const org = readOrganization({
    sections: [{ id: 'work', name: '工作' }],
    projectSection: {
      '/repo/a': 'work',
      'repo/b': 'work',
      '/repo/bad\0x': 'work',
      '': 'work',
      '__forest-temporary__': 'work',
      'C:\\repo\\c': 'work',
    },
    projectNames: { 'repo/rel': '相对', '/repo/bad\0': '坏', '/repo/a': '甲' },
    pinned: ['/repo/a', 'repo/b', '/repo/nul\0', '', '__forest-temporary__', 'C:\\repo\\c'],
  });
  assert.deepEqual(org.projectSection, { '/repo/a': 'work', 'C:\\repo\\c': 'work' });
  assert.deepEqual(org.projectNames, { '/repo/a': '甲' });
  assert.deepEqual(org.pinned, ['/repo/a', 'C:\\repo\\c']);

  const state = base();
  const snapshot = JSON.stringify(state);
  for (const bad of ['repo/a', '/repo/\0a', '', '   ', '__forest-temporary__'])
    assert.throws(() => organize(state, { type: 'pin', project: bad }), /项目|临时/);
  assert.throws(() => organize(state, { type: 'projectName', project: 'repo/a', name: 'x' }), /项目标识/);
  assert.throws(() => organize(state, { type: 'projectName', project: '/repo/\0a', name: 'x' }), /项目标识/);
  assert.throws(() => organize(state, { type: 'move', target: { project: 'repo/a' } }), /无效的目标/);
  assert.throws(
    () => organize(state, { type: 'create', id: 'x', name: '新', target: { project: '/repo/\0a' } }),
    /无效的目标/,
  );
  assert.equal(sectionFor(state, { project: '/repo/\0a' }), undefined);
  assert.equal(sectionFor(state, { project: 'repo/a' }), undefined);
  assert.equal(JSON.stringify(state), snapshot);
});
