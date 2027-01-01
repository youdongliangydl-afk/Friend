import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StoredSession } from '../src/pi/catalog';
import { dataKinds, type DataCommand } from '../src/pi/companion-contract';
import { CompanionDataService, type CompanionDataOptions } from '../src/pi/companion-data';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { CompanionGoals } from '../src/pi/companion-goals';
import { Preparations } from '../src/pi/companion-preparations';
import { PiHost } from '../src/pi/host';
import { Manager, type Assignment } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

const settings: Settings = {
  profiles: [], defaultMode: 'steer', permission: 'ask',
  webProvider: 'duckduckgo', webConfigured: true,
};
const sampleKey = 'fixture-credential-to-be-redacted';
const baseAt = Date.parse('2026-06-12T12:00:00Z');
const all = () => [...dataKinds];

function fixture(t: TestContext, name: string, legacy = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-companion-data-')));
  const root = join(base, 'app');
  const host = new PiHost(root, '', {
    get: () => settings, model: () => { throw Error('No model should run'); },
    web: () => ({provider: 'duckduckgo', apiKey: sampleKey}),
  }, () => {});
  const db = host.catalog.db;
  const owner = host.catalog.get(host.create({kind:'assistant'}).id);
  const workspace = join(base, name);
  mkdirSync(workspace);
  const original = join(workspace, 'original.txt');
  writeFileSync(original, 'Original Work file');
  const taskId = randomUUID();
  const matterId = randomUUID();
  const work = host.catalog.get(host.create({workspace, ...(legacy && {kind:'task', taskId})}).id);
  if (legacy) {
    db.exec('CREATE TABLE assignments(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
    const record: Assignment = {
      id: taskId, sessionId: work.id, matterId, delegationId: randomUUID(), topic: '旧事项',
      title: '旧分工', goal: '旧目标', workspace, status: 'done', summary: '已交付内容',
      created: baseAt, updated: baseAt + 2, takeover: false, files: [],
      revisions: 0, authority: 0,
      runs: [{id: randomUUID(), at: baseAt + 1, status: 'done', summary: '历史执行', sessionId: work.id}],
    };
    db.prepare('INSERT INTO assignments VALUES(?,?)').run(taskId, JSON.stringify(record));
  }
  const manager = new Manager(host, new PiSchedule(db));
  const goals = new CompanionGoals(db, () => baseAt + 20);
  const preparations = new Preparations(db, () => baseAt + 20);
  let fileToOpen: string | undefined;
  let fileToSave = join(base, name + '.json');
  let clears = 0;
  const policy = new CompanionPolicy(db);
  const options: CompanionDataOptions = {
    policy,
    now: () => baseAt + 1_000,
    goals, preparations, afterClear: () => { clears++; },
    files: {open: async () => fileToOpen, save: async () => fileToSave},
    legacy: {
      read: id => manager.companionLegacyMatters(id),
      inventory: id => manager.companionLegacyMatterInventory(id),
      blocked: (id, ids, full) => manager.companionDataBlocked(id, ids, full),
      remove: (id, ids, full) => manager.removeCompanionData(id, ids, full),
    },
  };
  const data = new CompanionDataService(host, options);
  t.after(async () => {
    manager.close();
    await host.close();
    rmSync(base, {recursive:true, force:true});
  });
  return {
    host, root, base, manager, db, policy, owner, original, matterId, work, goals, preparations, data,
    clears: () => clears,
    open: (path: string) => { fileToOpen = path; },
    save: (path: string) => { fileToSave = path; },
    path: () => fileToSave,
    run: (cmd: Omit<DataCommand, 'op'>) => data.run(owner.id, {op:'data', ...cmd}),
  };
}

function transcript(host: PiHost, session: StoredSession, texts: {id:string; at:number; role:'user'|'assistant'; text:string}[]) {
  const dir = host.catalog.dir(session.id);
  mkdirSync(dir, {recursive:true});
  session.piSessionId = randomUUID();
  session.file = join(dir, 'fixture_' + session.piSessionId + '.jsonl');
  const header = {type:'session', version:3, id:session.piSessionId, timestamp:new Date(baseAt).toISOString(), cwd: session.workspace};
  const entries = texts.map((item, index) => ({
    id: item.id, parentId: texts[index - 1]?.id ?? null, timestamp: new Date(item.at).toISOString(),
    type: 'message', message: {role:item.role, timestamp:item.at, content:[{type:'text', text:item.text}]},
  }));
  writeFileSync(session.file, [header, ...entries].map(item => JSON.stringify(item)).join('\n') + '\n');
  host.catalog.save(session);
  return session.file;
}

function note(host: PiHost, input: {id:string; topic:string; text:string; scopeId?:string}) {
  const {id, topic, text, scopeId} = input;
  return host.textMemory.apply({
    id, topic, text, scope: scopeId ? 'session' : 'global', scopeId: scopeId ?? '*',
    kind: 'preference', state: 'accepted', sourceAt: baseAt, evidence: [],
  });
}

test('selective deletion is scoped to whole Personal turns and rechecks confirmation', async t => {
  const f = fixture(t, 'selective');
  const old = transcript(f.host, f.owner, [
    {id:'a1', at:baseAt, role:'user', text:'original request'},
    {id:'a2', at:baseAt + 1, role:'assistant', text:'answer to delete'},
    {id:'b1', at:baseAt + 2, role:'user', text:'later request'},
    {id:'b2', at:baseAt + 3, role:'assistant', text:'later answer'},
  ]);
  const workHistory = transcript(f.host, f.work, [{id:'w1', at:baseAt, role:'user', text:'Work conversation'}]);
  const range = {kinds:['conversation'] as const, since:baseAt + 1, until:baseAt + 1};
  const select = {...range, kinds:[...range.kinds]};
  const preview = await f.run({action:'preview', ...select});
  assert.equal(preview.dataPreview?.counts.conversation, 2);
  assert.equal(existsSync(old), true);
  assert.match(readFileSync(old, 'utf8'), /answer to delete/);
  const ticket = preview.dataPreview?.ticket;
  await assert.rejects(f.run({action:'delete', kinds:['memories'], ticket}), /确认信息已失效/);
  await f.run({action:'delete', ...select, ticket});
  assert.equal(existsSync(old), false);
  const next = f.host.catalog.get(f.owner.id).file!;
  assert.doesNotMatch(readFileSync(next, 'utf8'), /answer to delete|original request/);
  assert.deepEqual(f.host.view(f.owner.id).messages.map(m => m.text), ['later request','later answer']);
  assert.match(readFileSync(workHistory,'utf8'), /Work conversation/);
  assert.equal(readFileSync(f.original, 'utf8'), 'Original Work file');
  await assert.rejects(f.run({action:'delete', ...select, ticket}), /确认信息已失效/);

  const memory = note(f.host, {id:'memory', topic:'旅行住宿偏好', text:'靠近公共交通'});
  const stale = await f.run({action:'preview', kinds:['memories']});
  f.host.textMemory.apply({...memory, text:'更靠近公共交通'});
  await assert.rejects(f.run({action:'delete', kinds:['memories'], ticket:stale.dataPreview?.ticket}), /已有变化/);
  assert.equal(f.host.textMemory.get(memory.id)?.text, '更靠近公共交通');
});

test('backup restores safe matter history, conversation and paused goals without overwriting Work', async t => {
  const source = fixture(t, 'source', true);
  assert.equal(source.manager.listMatters().length, 0);
  assert.equal(source.manager.list().length, 1);
  const goal = source.goals.act(source.owner.id, {op:'goalCreate', title:'长期学习', cadenceDays:7, stages:['读文档']});
  source.goals.act(source.owner.id, {op:'goalUpdate', action:'progress', id:goal.id, version:goal.version, progress:'已经完成一节'});
  transcript(source.host, source.owner, [{id:'first', at:baseAt, role:'user', text:'移交这段历史 ' + sampleKey}]);
  note(source.host, {id:'seat', topic:'座位偏好', text:'靠窗'});
  note(source.host, {id:'weekend', topic:'周末饮食', text:'周日吃面'});
  note(source.host, {id:'work-memory', topic:'Work 私有主题', text:'Work 私有内容', scopeId:source.work.id});
  await source.run({action:'backup', kinds:all()});
  const raw = readFileSync(source.path(), 'utf8');
  assert.ok(!raw.includes(sampleKey));
  assert.ok(!raw.includes('Work 私有内容'));
  assert.ok(!raw.includes(source.work.workspace));
  assert.match(raw, /历史执行/);
  assert.equal(readFileSync(source.original, 'utf8'), 'Original Work file');

  const target = fixture(t, 'target');
  target.host.textMemory.forbid('周末饮食');
  note(target.host, {id:'local', topic:'本机偏好', text:'本机记录'});
  target.open(source.path());
  const pending = await target.run({action:'restore', kinds:all()});
  assert.deepEqual(pending.dataPreview?.counts, {memories:1, conversation:1, matters:2});
  assert.match(pending.dataPreview!.details[0], /预计新增 4 条，跳过 1 条/);
  assert.deepEqual(target.data.restoredMatters(target.owner.id), []);
  await target.run({action:'restore', kinds:all(), ticket:pending.dataPreview?.ticket});
  const history = target.data.restoredMatters(target.owner.id);
  assert.equal(history[0].id, source.matterId);
  assert.equal(history[0].tasks[0].summary, '已交付内容');
  assert.equal(history[0].tasks[0].runs[0].summary, '历史执行');
  assert.equal(target.goals.get(target.owner.id, goal.id)?.state, 'paused');
  assert.equal(target.goals.get(target.owner.id, goal.id)?.progress, '已经完成一节');
  assert.equal(target.goals.get(target.owner.id, goal.id)?.progressLog?.[0].text, '已经完成一节');
  assert.equal(target.host.textMemory.get('local')?.text, '本机记录');
  assert.equal(target.host.textMemory.get('seat')?.text, '靠窗');
  assert.equal(target.host.textMemory.get('weekend'), undefined);
  assert.match(target.host.view(target.owner.id).messages[0].text, /已脱敏/);
  assert.equal(target.manager.list().length, 0);
  assert.equal(readFileSync(target.original, 'utf8'), 'Original Work file');
  const repeat = await target.run({action:'restore', kinds:all()});
  assert.deepEqual(repeat.dataPreview?.counts, {memories:0, conversation:0, matters:0});
});

test('full clear retains Work and restrictions and blocks replay from an older backup', async t => {
  const f = fixture(t, 'clear', true);
  const old = transcript(f.host, f.owner, [{id:'erase', at:baseAt, role:'user', text:'旧主对话'}]);
  const workHistory = transcript(f.host, f.work, [{id:'work', at:baseAt, role:'user', text:'保留原 Work 记录'}]);
  note(f.host, {id:'forget', topic:'接送时间', text:'下午三点'});
  f.host.textMemory.forbid('付款记录');
  f.goals.act(f.owner.id, {op:'goalCreate', title:'复习手账', cadenceDays:7});
  await f.run({action:'backup', kinds:all()});
  const preview = await f.run({action:'preview', previewFor:'clear', kinds:all()});
  assert.deepEqual(preview.dataPreview?.counts, {memories:1, conversation:1, matters:2});
  await f.run({action:'clear', kinds:all(), ticket:preview.dataPreview?.ticket});
  assert.equal(f.clears(), 1);
  assert.equal(f.manager.id, f.owner.id);
  assert.equal(f.host.textMemory.get('forget'), undefined);
  assert.equal(f.host.textMemory.blocked('付款记录'), true);
  assert.deepEqual(f.goals.list(f.owner.id), []);
  assert.deepEqual(f.manager.list(), []);
  assert.equal(f.host.catalog.get(f.work.id).kind, 'chat');
  assert.equal(existsSync(old), false);
  assert.match(readFileSync(workHistory, 'utf8'), /保留原 Work 记录/);
  assert.equal(readFileSync(f.original, 'utf8'), 'Original Work file');

  f.open(f.path());
  const restore = await f.run({action:'restore', kinds:all()});
  assert.deepEqual(restore.dataPreview?.counts, {memories:0, conversation:0, matters:0});
  await f.run({action:'restore', kinds:all(), ticket:restore.dataPreview?.ticket});
  assert.deepEqual(f.host.view(f.owner.id).messages, []);
  assert.deepEqual(f.data.restoredMatters(f.owner.id), []);
});

test('clear refuses unknown external effects and export refuses to overwrite a selected file', async t => {
  const f = fixture(t, 'safe');
  const notePath = f.path();
  writeFileSync(notePath, 'user content');
  await assert.rejects(f.run({action:'export', kinds:['memories']}), /文件已存在/);
  assert.equal(readFileSync(notePath, 'utf8'), 'user content');
  f.save(join(f.root, 'unsafe.json'));
  await assert.rejects(f.run({action:'backup', kinds:all()}), /资料目录以外/);
  const current = transcript(f.host, f.owner, [{id:'live', at:baseAt, role:'user', text:'待核对'}]);
  const runId = randomUUID();
  f.db.prepare('INSERT INTO external_calls VALUES(?,?,?,?,?)')
    .run(runId, f.owner.id, randomUUID(), 'fixture.external', baseAt);
  const preview = await f.run({action:'preview', previewFor:'clear', kinds:all()});
  assert.match(preview.dataPreview?.blocked ?? '', /待核实/);
  await assert.rejects(f.run({action:'clear', kinds:all(), ticket:preview.dataPreview?.ticket}), /已失效/);
  assert.equal(f.clears(), 0);
  assert.ok(existsSync(current));
  assert.equal(f.db.prepare('SELECT id FROM external_calls WHERE id=?').get(runId)?.id, runId);
});

test('time-scoped matter deletion follows the goal and its derived preparations', async t => {
  const f = fixture(t, 'goal-range');
  const goal = f.goals.act(f.owner.id, {op:'goalCreate', title:'本周复习', cadenceDays:7});
  const otherGoals = new CompanionGoals(f.db, () => baseAt + 1);
  const other = otherGoals.act(f.owner.id, {op:'goalCreate', title:'之前建立的目标', cadenceDays:7});
  const result = (goalId: string, at: number) => ({
    id: randomUUID(), sessionId: randomUUID(), goalId, title:'准备成果', body:'历史记录', reason:'例行准备',
    source:'长期目标', state:'ready' as const, priority:'normal' as const, created:at, published:at,
    expires: at + 60_000, version:1,
  });
  const derived = result(goal.id, baseAt + 60);
  const protectedResult = result(other.id, goal.created!);
  assert.equal(f.preparations.restoreData(f.owner.id, [derived, protectedResult]), 2);
  const range = {kinds:['matters'] as ['matters'], since:goal.created!, until:goal.created!};
  const preview = await f.run({action:'preview', ...range});
  assert.equal(preview.dataPreview?.counts.matters, 1);
  await f.run({action:'delete', ...range, ticket:preview.dataPreview?.ticket});
  assert.equal(f.goals.get(f.owner.id, goal.id), undefined);
  assert.ok(f.goals.get(f.owner.id, other.id));
  assert.deepEqual(f.preparations.exportData(f.owner.id).map(item => item.id), [protectedResult.id]);
});

test('阅读副本按范围输出脱敏文本与关注规则，副本不能作为备份导入', async t => {
  const f = fixture(t, 'copy');
  const {host, owner, work, policy} = f;
  const path = join(f.base, 'records.txt');
  f.save(path);
  transcript(host, owner, [{id:'request', at:baseAt, role:'user', text:'请留存本条 ' + sampleKey}]);
  transcript(host, work, [{id:'work', at:baseAt, role:'user', text:'Work 私有内容'}]);
  note(host, {id:'personal', topic:'交通', text:'选择高铁'});
  note(host, {id:'workonly', topic:'内部信息', text:'不应导出', scopeId:work.id});
  policy.update(owner.id, {name:'小林', focus:['读书会',sampleKey], exclude:['足球'], modelId:'not-shared'});
  f.goals.act(owner.id, {op:'goalCreate', title:'学习计划', cadenceDays:7});
  await f.run({action:'export', kinds:all(), readable:true, includeProfile:true});
  const text = readFileSync(path, 'utf8');
  for (const expected of ['请留存本条', '高铁', '重点关注 · 读书会', '不再推荐 · 足球', '称呼 · 小林', '学习计划', '[已脱敏]'])
    assert.ok(text.includes(expected), expected);
  for (const excluded of [sampleKey, 'Work 私有内容', '不应导出', 'not-shared'])
    assert.equal(text.includes(excluded), false);
  f.open(path);
  await assert.rejects(f.run({action:'restore', kinds:all()}), /备份/);
  await assert.rejects(f.run({action:'backup', kinds:all(), readable:true}), /不能用作备份/);
  await assert.rejects(f.run({action:'export', kinds:['memories'], since:baseAt, includeProfile:true}), /全部时间/);
  f.save(join(f.base,'selected.json'));
  await f.run({action:'export', kinds:['conversation']});
  const selected = JSON.parse(readFileSync(f.path(), 'utf8'));
  assert.equal(selected.format, 'friend-personal-export');
  assert.equal(selected.profile, undefined);
  assert.equal(selected.memories.length, 0);
  assert.equal(selected.conversation.length, 1);
  f.open(f.path());
  await assert.rejects(f.run({action:'restore', kinds:all()}), /备份/);
});

test('个人清除只处理记忆、个人资料及规则。预览不写入，范围和规则有变化时必须重核', async t => {
  const f = fixture(t, 'narrow');
  const {host, policy, owner, work} = f;
  const history = transcript(host, owner, [{id:'m1', at:baseAt, role:'user', text:'保留的主对话'}]);
  const other = transcript(host, work, [{id:'w1', at:baseAt, role:'user', text:'保留的工作记录'}]);
  note(host, {id:'short', topic:'上班习惯', text:'骑车'});
  note(host, {id:'project', topic:'资料位置', text:'本地', scopeId:work.id});
  host.textMemory.forbid('报销单');
  policy.update(owner.id, {name:'小林', role:'设计师', focus:['新产品','读书会'], exclude:['资讯'], urgent:false});
  const goal = f.goals.act(owner.id, {op:'goalCreate', title:'保留目标', cadenceDays:7});
  const scope = {kinds:['memories'] as ['memories'], includeProfile:true as const};
  const preview = await f.run({action:'preview', ...scope});
  assert.deepEqual(preview.dataPreview?.counts, {memories:1, conversation:0, matters:0});
  assert.deepEqual(preview.dataPreview?.profileCounts, {fields:2, rules:3});
  assert.equal(preview.dataPreview?.removesExclusions, true);
  assert.equal(policy.get(owner.id).name, '小林');
  assert.equal(host.textMemory.get('short')?.text, '骑车');
  await assert.rejects(f.run({action:'delete', kinds:['memories'], ticket:preview.dataPreview!.ticket}), /确认信息已失效/);
  policy.update(owner.id, {exclude:['最新规则']});
  await assert.rejects(f.run({action:'delete', ...scope, ticket:preview.dataPreview!.ticket}), /已有变化/);
  assert.equal(host.textMemory.get('short')?.text, '骑车');
  assert.deepEqual(policy.get(owner.id).exclude, ['最新规则']);
  const next = await f.run({action:'preview', ...scope});
  await f.run({action:'delete', ...scope, ticket:next.dataPreview!.ticket});
  await assert.rejects(f.run({action:'delete', ...scope, ticket:next.dataPreview!.ticket}), /已失效/);
  const prefs = policy.get(owner.id);
  assert.equal(prefs.name, '');
  assert.equal(prefs.role, '');
  assert.equal(prefs.urgent, false);
  assert.deepEqual(prefs.focus, []);
  assert.deepEqual(prefs.exclude, []);
  assert.equal(f.clears(), 0);
  assert.equal(host.textMemory.get('short'), undefined);
  assert.equal(host.textMemory.get('project')?.text, '本地');
  assert.equal(host.textMemory.blocked('报销单'), true);
  assert.equal(f.goals.get(owner.id, goal.id)?.title, '保留目标');
  assert.match(readFileSync(history,'utf8'), /保留的主对话/);
  assert.match(readFileSync(other,'utf8'), /保留的工作记录/);
  assert.equal(readFileSync(f.original, 'utf8'), 'Original Work file');
});

test('旧偏好缺少不推荐规则时，预览按实际范围区分关注和排除，保留来源授权', async t => {
  const {db, policy, owner, run} = fixture(t, 'legacy-rules');
  db.prepare('INSERT OR REPLACE INTO pi_companion_prefs(owner,data,revision) VALUES(?,?,9)').run(owner.id,JSON.stringify({
    name:'小林', focus:['活动'], dailyLimit:120000,
    grants:{files:{enabled:true,scope:'/tmp/companion-review',updatedAt:42}},
  }));
  const restored=policy.get(owner.id);
  assert.deepEqual(restored.exclude,[]);
  assert.deepEqual(restored.focus,['活动']);
  assert.equal(restored.monthlyLimit,120000);
  assert.equal(restored.grants.files.enabled,true);
  assert.equal(restored.grants.mail.enabled,false);
  const profile={action:'preview' as const,kinds:['memories' as const],includeProfile:true as const};
  const first=(await run(profile)).dataPreview!;
  assert.deepEqual(first.profileCounts,{fields:1,rules:1});
  assert.equal(first.removesExclusions,false);
  assert.equal(policy.revision(owner.id),9);
  policy.update(owner.id,{focus:[],exclude:['购物']});
  const next=(await run(profile)).dataPreview!;
  assert.deepEqual(next.profileCounts,first.profileCounts);
  assert.equal(next.removesExclusions,true);
  const targeted=await run({action:'preview',kinds:['memories']});
  assert.equal(targeted.dataPreview?.profileCounts,undefined);
  assert.equal(targeted.dataPreview?.removesExclusions,undefined);
  const full=await run({action:'preview',previewFor:'clear',kinds:all()});
  assert.equal(full.dataPreview?.removesExclusions,true);
  assert.deepEqual(policy.get(owner.id).grants,restored.grants);
});
