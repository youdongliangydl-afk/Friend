import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { StoredSession } from '../src/pi/catalog';
import { handleProjectSkill, projectSkillResources } from '../src/pi/project-skills';
import { createPiTools } from '../src/pi/tools';
import type { ProjectSkillAction } from '../src/pi/work-skill';

const first = '.agents/skills/check-list';
const second = '.claude/skills/check-list';
const makeDoc = (body: string) => '---\nname: check-list\ndescription: 统计人数\n---\n' + body;
function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-project-skills-')));
  const workspace = join(root, 'BookClub');
  const other = join(root, 'Other');
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  for (const dir of [workspace, other]) {
    mkdirSync(join(dir, first, 'templates'), { recursive: true });
    mkdirSync(join(dir, first, 'scripts'));
    writeFileSync(join(dir, first, 'SKILL.md'), makeDoc('使用 [报名表](templates/list.csv) 和 `scripts/check.ts`'));
    writeFileSync(join(dir, first, 'scripts/check.ts'), 'throw Error("never run this");');
    writeFileSync(join(dir, first, 'templates/list.csv'), 'name,age\n');
    mkdirSync(join(dir, second), { recursive: true });
    writeFileSync(join(dir, second, 'SKILL.md'), makeDoc('第二个来源'));
    writeFileSync(join(dir, '.mcp.json'), '{"secret":"MCP-SHOULD-NOT-BE-READ"}');
  }
  const session: StoredSession = {
    id: 'work', workspace, kind: 'chat', status: 'idle', model: 'mock', title: 'test', permission: 'ask',
    archived: false, pinned: false, created: 1, updated: 1, agentMode: 'ptc',
  };
  let releases = 0;
  const access = {
    db,
    session: (_id: string) => session,
    installed: () => ['check-list'],
    prepareChange: () => async () => { releases++; },
  };
  const request = (op: ProjectSkillAction) => handleProjectSkill({ op: 'project', id: 'work', workspace, ...op }, access);
  const inspect = async (path = first) => {
    const result = await request({ action: 'inspect', path });
    assert.equal(result.status, 'projectDetail');
    return result.item;
  };
  const enable = async (path = first) => {
    const item = await inspect(path);
    assert.equal(item.issue, undefined);
    const result = await request({ action: 'enable', path, revision: item.revision });
    assert.equal(result.status, 'projectDetail');
    return result.item;
  };
  return { db, workspace, other, session, request, inspect, enable, changes: () => releases, access };
}

test('manual project discovery leaves scripts and MCP untouched, binds the chosen source, and enables Pi reads', async t => {
  const { db, session, workspace, request, enable, inspect, changes } = fixture(t);
  const mcp = join(workspace, '.mcp.json');
  const config = readFileSync(mcp, 'utf8');
  const list = await request({ action: 'list' });
  assert.deepEqual(list, { status: 'projectList', items: [], issues: [] });
  assert.deepEqual(projectSkillResources(db, session, {}), {});
  const found = await request({ action: 'find' });
  assert.equal(found.status, 'projectList');
  assert.deepEqual(found.items.map(row => row.path), [first, second]);
  assert.ok(!JSON.stringify(found).includes('MCP-SHOULD-NOT-BE-READ'));
  const detail = await inspect();
  assert.deepEqual(detail.files, ['SKILL.md', 'scripts/check.ts', 'templates/list.csv']);
  for (const file of detail.files) {
    const preview = await request({ action: 'preview', file, path: first, revision: detail.revision });
    assert.equal(preview.status, 'projectPreview');
    assert.equal(preview.content, readFileSync(join(workspace, first, file), 'utf8'));
  }
  assert.equal(changes(), 0);
  assert.deepEqual(projectSkillResources(db, session, {}), {});
  const enabled = await enable();
  assert.equal(changes(), 1);
  const base = { mcpServers: [], skills: [{ name: 'check-list', enabled: true, scope: 'global' as const,
    instructions: '全局技能', description: '已安装', sha256: 'a'.repeat(64) }] };
  const resources = projectSkillResources(db, { ...session, id: 'another-chat' }, base);
  assert.equal(resources.mcpServers, base.mcpServers);
  assert.equal(resources.skills?.length, 2);
  const selected = resources.skills![1];
  assert.equal(selected.scope, 'project');
  assert.notEqual(selected.name, 'check-list');
  const draft = await request({ action: 'draft', path: first, revision: enabled.revision });
  assert.equal(draft.status, 'projectDraft');
  assert.ok(draft.text.includes(selected.name) && draft.text.includes(first));
  const tools = createPiTools({ workspace, skills: {
    catalog: resources.skills!, read: ref => resources.skills!.find(item => item.name === ref.name)?.instructions,
  } });
  async function invoke(name: string, args: Record<string, unknown>) {
    const result = await tools.find(tool => tool.name === name)!.execute('mock-' + name, args, undefined, undefined, undefined as never);
    assert.equal(result.content[0].type, 'text');
    return result.content[0].text;
  }
  assert.ok((await invoke('list_skills', {})).includes(selected.name));
  const instructions = await invoke('read_skill', { skillName: selected.name });
  assert.ok(instructions.includes(first + '/') && instructions.includes('scripts/check.ts'));
  assert.equal(JSON.parse(await invoke('read', { path: first + '/templates/list.csv' })).content, 'name,age\n');
  await enable(second);
  const available = projectSkillResources(db, session, {});
  assert.equal(new Set(available.skills?.map(skill => skill.name)).size, 2);
  await request({ action: 'disable', path: first, revision: enabled.revision });
  assert.equal(projectSkillResources(db, session, {}).skills?.length, 1);
  assert.ok(existsSync(join(workspace, first, 'SKILL.md')));
  assert.equal(readFileSync(mcp, 'utf8'), config);
  await assert.rejects(request({ action: 'draft', path: first, revision: enabled.revision }), /变化/);
});

test('project skills never cross a workspace, replaced directory, temporary, restricted, or managed session', async t => {
  const { db, workspace, other, session, enable, request } = fixture(t);
  await enable();
  for (const patch of [{ workspace: other }, { kind: 'assistant' as const }, { temporary: true }, { managed: true },
    { readFiles: ['allowed.md'] }, { isChild: true }, { sideChat: true as const }, { taskId: 'assigned' },
    { archived: true }, { disabledTools: ['read_skill'] }]) {
    assert.deepEqual(projectSkillResources(db, { ...session, ...patch }, {}), {});
  }
  session.workspace = other;
  await assert.rejects(request({ action: 'find' }), /变化/);
  session.workspace = workspace;
  renameSync(workspace, workspace + '-previous');
  renameSync(other, workspace);
  assert.deepEqual(projectSkillResources(db, session, {}), {});
  assert.deepEqual(await request({ action: 'list' }), { status: 'projectList', items: [], issues: [] });
});

test('only reviewed sources and files are usable, missing, escaping or changed dependencies block use', async t => {
  const { db, workspace, session, inspect, request, enable } = fixture(t);
  for (const path of ['../../outside', '.agents/skills/../x', '.claude/commands/check-list', '.mcp.json'])
    await assert.rejects(inspect(path), /项目内的技能/);
  const snapshot = await inspect();
  await assert.rejects(request({ action: 'preview', path: first, file: '../../../.mcp.json', revision: snapshot.revision }), /列出的文件/);
  const file = join(workspace, first, 'templates/list.csv');
  writeFileSync(file, 'changed');
  await assert.rejects(request({ action: 'enable', path: first, revision: snapshot.revision }), /变化/);
  const enabled = await enable();
  writeFileSync(file, 'changed-after-enable');
  assert.deepEqual(projectSkillResources(db, session, {}), {});
  await assert.rejects(request({ action: 'draft', path: first, revision: enabled.revision }), /变化/);
  const changed = await inspect();
  assert.match(changed.issue!, /变化/);
  await request({ action: 'disable', path: first, revision: changed.revision });
  rmSync(file);
  const missing = await inspect();
  assert.match(missing.issue!, /缺少配套文件/);
  await assert.rejects(request({ action: 'enable', path: first, revision: missing.revision }), /缺少/);
  symlinkSync(join(workspace, '.mcp.json'), file);
  assert.match((await inspect()).issue!, /链接/);
  writeFileSync(join(workspace, first, 'SKILL.md'), makeDoc('[越界](../../outside.txt)'));
  assert.match((await inspect()).issue!, /越界/);
  assert.deepEqual(projectSkillResources(db, session, {}), {});
});

test('the existing library exposes an opt-in project search only in ordinary Work dialogs', async () => {
  const css = registerHooks({ load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  } });
  const { SkillLibrary } = await import('../src/pi/renderer/SkillLibrary');
  const { projectResourceLabel } = await import('../src/pi/renderer/ProjectSkills');
  css.deregister();
  assert.deepEqual(['SKILL.md', 'scripts/check.ts', 'verify.py', 'templates/list.csv', 'data.csv'].map(projectResourceLabel),
    ['技能说明', '配套脚本', '配套脚本', '输出模板', '配套文件']);
  const project: StoredSession = {
    id: 'work', workspace: '/BookClub', kind: 'chat', status: 'idle', model: 'mock', title: 'test', permission: 'ask',
    archived: false, pinned: false, created: 1, updated: 1, agentMode: 'standard',
  };
  const props = { installed: [], project, onDraft: async () => {}, act: async () => ({}) };
  assert.doesNotMatch(render(h(SkillLibrary, props)), /查找项目技能/);
  const panel = render(h(SkillLibrary, { ...props, onClose() {} }));
  assert.match(panel, /本项目 · BookClub/);
  assert.match(panel, /查找项目技能/);
  assert.doesNotMatch(panel, /MCP|运行脚本/);
  assert.doesNotMatch(render(h(SkillLibrary, { ...props, project: { ...project, managed: true }, onClose() {} })), /查找项目技能/);
});

test('an in-flight scan or change cannot carry the previous project or survive a revocation', async t => {
  const { request, db, session, other, workspace, inspect, changes } = fixture(t);
  mkdirSync(join(workspace, '.agents/skills/not-a-skill'));
  const found = await request({ action: 'find' });
  assert.equal(found.status, 'projectList');
  assert.ok(!found.items.some(item => item.name === 'not-a-skill'));
  const scan = request({ action: 'find' });
  session.workspace = other;
  await assert.rejects(scan, /变化/);
  session.workspace = workspace;
  const before = await inspect();
  const pending = request({ action: 'enable', path: first, revision: before.revision });
  session.managed = true;
  await assert.rejects(pending, /变化/);
  session.managed = false;
  assert.equal(changes(), 0);
  assert.deepEqual(projectSkillResources(db, session, {}), {});
});

test('a missing or moved folder can be disabled and an out-of-scope path never becomes a dependency', async t => {
  const { workspace, enable, inspect, request, db, session } = fixture(t);
  await enable();
  renameSync(join(workspace, first), join(workspace, first + '-moved'));
  const unavailable = await inspect();
  assert.match(unavailable.issue!, /移动|无法读取/);
  await request({ action: 'disable', path: first, revision: unavailable.revision });
  assert.deepEqual(await request({ action: 'list' }), { status: 'projectList', items: [], issues: [] });
  assert.deepEqual(projectSkillResources(db, session, {}), {});
  writeFileSync(join(workspace, second, 'SKILL.md'), makeDoc('执行 `../outside.py`'));
  assert.match((await inspect(second)).issue!, /越界/);
  writeFileSync(join(workspace, second, 'SKILL.md'), makeDoc('执行 `scripts/missing.py`'));
  assert.match((await inspect(second)).issue!, /缺少配套文件/);
});

test('project IPC refuses busy changes, releases only idle project chats and drafts without sending', async t => {
  const { WorkSkillService } = await import('../src/pi/work-skill-service');
  const { db, session, workspace, other } = fixture(t);
  const sessions = new Map([session, { ...session, id: 'peer' }, { ...session, id: 'other', workspace: other },
    { ...session, id: 'managed', managed: true }].map(row => [row.id, row]));
  let busy = true;
  const released: string[] = [];
  const host = {
    catalog: { db, sessions, queue: () => [], unresolved: () => [] },
    config: { get: () => ({}) }, extension: {}, jobs: { active: () => false },
    pluginBusy: (id: string) => busy && id === 'peer',
    release: async (id: string) => { released.push(id); }, notify: () => {},
  } as unknown as import('../src/pi/host').PiHost;
  const service = new WorkSkillService(host, {} as never, () => {}, async () => assert.fail('unexpected send'), id => sessions.get(id)!);
  const context = { op: 'project' as const, id: session.id, workspace, path: first };
  const result = await service.handle({ ...context, action: 'inspect' });
  assert.equal(result.status, 'projectDetail');
  const change = { ...context, action: 'enable' as const, revision: result.item.revision };
  await assert.rejects(service.handle(change), /正在执行/);
  assert.deepEqual(released, []);
  busy = false;
  const enabled = await service.handle(change);
  assert.equal(enabled.status, 'projectDetail');
  assert.deepEqual(released, ['work', 'peer']);
  assert.equal((await service.handle({ ...context, action: 'draft', revision: enabled.item.revision })).status, 'projectDraft');
  await assert.rejects(service.handle(change), /变化/);
  assert.deepEqual(released, ['work', 'peer']);
});
