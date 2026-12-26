import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkspaceFiles } from '../src/tools/files';
import type { StoredSession } from '../src/pi/catalog';
import type { Message } from '../src/pi/shared';
import { ProjectFollowupService, type FollowupDecision } from '../src/pi/project-followup-service';
import { trackedFileIsClean } from '../src/pi/project-followup-git';
import { captureProjectVerification, verifyProjectBuild } from '../src/tools/project-integration';

type VerificationHooks = NonNullable<ConstructorParameters<typeof ProjectFollowupService>[1]['verification']>;
function setup(t: { after(fn: () => void): void }, verification?: VerificationHooks) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-followup-unit-')));
  const workspace = join(root, 'report');
  const database = join(root, 'test.sqlite');
  const path = 'src/login.ts';
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, path), 'const attempts: number = "3";\n');
  const files = new WorkspaceFiles(workspace);
  let db = new DatabaseSync(database);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const sessions = new Map<string, StoredSession>();
  const messages = new Map<string, Message[]>();
  const excluded = new Set<string>();
  const opened: string[] = [];
  const launched: string[] = [];
  const stopped: string[] = [];
  const decisions = new Map<string, FollowupDecision>();
  let owner = 'owner';
  let clean = true;
  let busy = false;
  let identity = '1:2';
  let clock = 0;
  const newSession = (id: string, patch: Partial<StoredSession> = {}) => {
    const session: StoredSession = {
      id, workspace, title: id, kind: 'chat', status: 'idle',
      created: ++clock, updated: clock, permission: 'auto', pinned: false, archived: false,
      agentMode: 'standard', model: 'fixture', profileId: 'fixture', ...patch,
    };
    sessions.set(id, session);
    return session;
  };
  const old = newSession('legacy');
  const make = () => new ProjectFollowupService(db, {
    owner: () => owner,
    session: (id) => sessions.get(id),
    sessions: () => sessions.values(),
    excluded: (_owner, id) => excluded.has(id),
    identity: () => identity,
    canEdit: (s) => !s.disabledTools?.includes('edit') && !s.readFiles,
    readyToEdit: () => !busy,
    clean: () => clean,
    open: (source, readFiles) => {
      const diagnosis = newSession('diagnosis-' + (opened.length + 1), {
        parentId: source.id, readFiles, projectDiagnosis: true, isChild: true, permission: 'ask',
      });
      opened.push(diagnosis.id);
      return diagnosis.id;
    },
    launch: (id) => { launched.push(id); },
    stop: (id) => { stopped.push(id); },
    messages: (id) => messages.get(id) ?? [],
    changed() {},
    decide: (decision) => { decisions.set(decision.key, decision); },
    verification,
  }, () => ++clock);
  let service = make();
  const grant = (enabled = true) =>
    service.handle({ op: 'project', ownerId: owner, sessionId: old.id, workspace, enabled });
  const create = (id: string, patch: Partial<StoredSession> = {}) => {
    const session = newSession(id, patch);
    service.enroll(session);
    return session;
  };
  const receipt = (id = 'build-1', patch: Partial<Message> = {}): Message => ({
    id, callId: id, role: 'tool', tool: 'run_shell', command: 'npm run build', cwd: '.',
    error: true, outcome: 'error', exitCode: 2, at: ++clock,
    text: JSON.stringify({ output: 'src/login.ts(1,7): error TS2322: invalid type' }), ...patch,
  });
  const trigger = (session: StoredSession, message: Message, requestId = 'user-turn') => {
    service.message(session, { ...message, running: true, error: undefined, outcome: undefined, exitCode: undefined }, requestId);
    service.message(session, message, requestId);
  };
  const triggerWithPolicy = (session: StoredSession, message: Message, approvedCommand = message.command!) => {
    const requestId = 'user-turn';
    service.message(session, { ...message, running: true, error: undefined, exitCode: undefined }, requestId);
    service.buildApproved(session, requestId, {
      id: 'policy-' + message.id, kind: 'approval', risk: 'execute', tool: 'run_shell',
      callId: message.callId, title: '构建', detail: approvedCommand, target: resolve(workspace, message.cwd ?? '.'),
    });
    service.message(session, message, requestId);
  };
  const finish = async (patch: Record<string, unknown> = {}) => {
    const id = opened.at(-1)!;
    const session = sessions.get(id)!;
    messages.set(id, [
      { id: 'read-1', at: ++clock, role: 'tool', tool: 'read', file: path, hash: files.readText(path).hash, text: '' },
      { id: 'answer-1', at: ++clock, role: 'assistant', finalAnswer: true, text: JSON.stringify({
        reason: 'TypeScript 将字符串赋给 number。',
        patch: { path, oldText: '"3"', newText: '3', ...patch },
      }) },
    ]);
    service.settled(session);
    await service.advance();
  };
  return {
    get service() { return service; }, restart() { service.close(); db.close(); db = new DatabaseSync(database); service = make(); },
    workspace, path, files, old, create, grant, receipt, trigger, triggerWithPolicy, finish,
    view: () => service.handle({ op: 'read', ownerId: owner }),
    text: () => readFileSync(join(workspace, path), 'utf8'),
    write: (text: string) => writeFileSync(join(workspace, path), text),
    switchOwner: () => { owner = 'other'; service.invalidate(); },
    replaceDirectory: () => { identity = '1:3'; service.invalidate(); },
    setClean: (value: boolean) => { clean = value; },
    setBusy: (value: boolean) => { busy = value; },
    excluded, opened, launched, stopped, decisions,
  };
}

test('只有本次项目授权后创建的普通 Work 会话可触发，且需要真实构建退出码', async (t) => {
  const h = setup(t);
  const readOnly = h.create('before-grant');
  h.trigger(readOnly, h.receipt());
  h.grant();
  assert.deepEqual(h.service.authorizedProjects('owner'), [h.workspace]);
  h.trigger(h.old, h.receipt());
  for (const s of [
    h.create('private', { temporary: true }), h.create('child', { parentId: 'legacy' }),
    h.create('plan', { workMode: 'plan' }), h.create('managed', { managed: true }),
    h.create('restricted', { disabledTools: ['read'] }),
  ]) h.trigger(s, h.receipt());
  const source = h.create('active', { status: 'running' });
  h.service.settled(source);
  h.trigger(source, h.receipt('text', { role: 'assistant' }));
  h.trigger(source, h.receipt('abort', { termination: 'abort' }));
  h.trigger(source, h.receipt('approval', { outcome: 'rejected' }));
  h.trigger(source, h.receipt('shell-chain', { command: 'npm run build && echo done' }));
  await h.service.advance();
  assert.deepEqual(h.launched, []);
  const failure = h.receipt('real');
  h.trigger(source, failure);
  h.service.message(source, failure, 'user-turn');
  h.trigger(source, h.receipt('repeat'));
  await h.service.advance();
  assert.deepEqual(h.launched, ['diagnosis-1']);
  assert.equal(source.status, 'running');
  assert.equal(source.permission, 'auto');
  assert.equal(h.view().cases[0]?.failureId, failure.id);
});

test('撤权、暂停、排除、重启和目录替换都会使旧的动作失效', async (t) => {
  const h = setup(t);
  h.grant();
  const revoked = h.create('revoked');
  h.trigger(revoked, h.receipt('revoked'));
  h.grant(false);
  h.grant();
  const paused = h.create('paused');
  h.trigger(paused, h.receipt('paused'));
  h.service.pause(paused.id);
  const excluded = h.create('excluded');
  h.trigger(excluded, h.receipt('excluded'));
  h.excluded.add(excluded.id);
  h.service.invalidate();
  h.excluded.delete(excluded.id);
  const interrupted = h.create('interrupted');
  const failure = h.receipt('restart');
  h.trigger(interrupted, failure);
  h.restart();
  h.service.message(interrupted, failure, 'user-turn');
  await h.service.advance();
  assert.deepEqual(h.launched, []);
  const source = h.create('identity');
  h.trigger(source, h.receipt('identity'));
  h.replaceDirectory();
  await h.service.advance();
  assert.deepEqual(h.service.authorizedProjects('owner'), []);
  assert.deepEqual(h.launched, []);
});

test('范围内干净文件自动修复，保存前后版本，验证需要构建开始与结束均绑定新版本', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work', { status: 'running' });
  h.trigger(source, h.receipt());
  await h.service.advance();
  h.setBusy(true);
  await h.finish();
  assert.equal(h.text(), 'const attempts: number = "3";\n');
  h.setBusy(false);
  source.status = 'idle';
  h.service.settled(source);
  await h.service.advance();
  assert.equal(h.text(), 'const attempts: number = 3;\n');
  assert.equal(h.decisions.size, 0);
  const applied = h.view().cases[0];
  assert.equal(applied?.status, 'applied');
  assert.equal(applied?.repair?.afterHash, h.files.readText(h.path).hash);
  h.service.message(source, h.receipt('old-success', { exitCode: 0, error: false, outcome: 'ok' }), 'user-turn');
  assert.equal(h.view().cases[0]?.status, 'applied');
  h.service.message(source, h.receipt('new-success', { running: true, exitCode: undefined, error: undefined, outcome: undefined }), 'user-turn');
  h.service.message(source, h.receipt('new-success-end', { callId: 'new-success', exitCode: 0, error: false, outcome: 'ok' }), 'user-turn');
  assert.equal(h.view().cases[0]?.status, 'verified');
  assert.equal(h.view().cases[0]?.verificationId, 'new-success-end');
});

test('逐次审批等待具体修改的本人决定，过期或重复决定无法执行', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work', { permission: 'ask' });
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  const decision = [...h.decisions.values()][0]!;
  assert.ok(decision.current());
  assert.match(decision.detail, /src\/login.ts/);
  assert.equal(h.text(), 'const attempts: number = "3";\n');
  await decision.resolve({ kind: 'choice', choiceId: 'apply' });
  assert.equal(h.view().cases[0]?.status, 'applied');
  assert.equal(decision.current(), false);
  await assert.rejects(Promise.resolve().then(() => decision.resolve({ kind: 'choice', choiceId: 'apply' })));
  h.switchOwner();
  assert.deepEqual(h.view().cases, []);
});

test('文件基线已变、无 edit 权限或排除后均不得用补丁绕开限制', async (t) => {
  const h = setup(t);
  h.grant();
  const restricted = h.create('restricted', { disabledTools: ['edit'] });
  h.trigger(restricted, h.receipt('controlled'));
  await h.service.advance();
  await h.finish();
  assert.equal(h.view().cases[0]?.status, 'diagnosed');
  assert.equal(h.decisions.size, 0);
  const source = h.create('work');
  h.setClean(false);
  h.trigger(source, h.receipt('repair'));
  await h.service.advance();
  await h.finish();
  const decision = [...h.decisions.values()][0]!;
  h.write('const attempts: number = "4";\n');
  await assert.rejects(Promise.resolve().then(() => decision.resolve({ kind: 'choice', choiceId: 'apply' })));
  assert.equal(h.text(), 'const attempts: number = "4";\n');
  h.excluded.add(source.id);
  h.service.invalidate();
  assert.equal(decision.current(), false);
  assert.ok(h.view().cases.every((item) => item.sourceId !== source.id));
});

test('旧构建回执在临时排除或切换本人输入之后不能成为新事故', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  const failure = h.receipt('old-build');
  h.service.message(source, { ...failure, running: true }, 'user-turn');
  h.excluded.add(source.id);
  h.service.invalidate();
  h.excluded.delete(source.id);
  h.service.message(source, failure, 'user-turn');
  const corrected = h.receipt('corrected-build');
  h.service.message(source, { ...corrected, running: true }, 'user-turn');
  h.service.message(source, corrected, 'next-user-turn');
  await h.service.advance();
  assert.deepEqual(h.launched, []);
  h.trigger(source, h.receipt('new-build'), 'next-user-turn');
  await h.service.advance();
  assert.deepEqual(h.launched, ['diagnosis-1']);
});

test('自动修复依赖相同的 Git HEAD、索引和磁盘内容，暂存和未暂存改动都进入确认', (t) => {
  const h = setup(t);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', h.workspace, ...args], {
    stdio: 'pipe',
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  assert.equal(trackedFileIsClean(h.workspace, h.path), false);
  git('init', '-q');
  git('add', '--', h.path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid.test', 'commit', '-q', '-m', 'Fixture baseline');
  assert.equal(trackedFileIsClean(h.workspace, h.path), true);
  h.write('const attempts: number = 3;\n');
  assert.equal(trackedFileIsClean(h.workspace, h.path), false);
  git('add', '--', h.path);
  assert.equal(trackedFileIsClean(h.workspace, h.path), false);
});

const realShellUnavailable = process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec');

test('npm 复验只接收已获持续权限且与原构建失败精确匹配的命令', async (t) => {
  const commands: string[] = [];
  const h = setup(t, {
    snapshot: captureProjectVerification,
    async run(options) {
      assert.equal(options.cwd, '.');
      assert.equal(options.timeoutMs, 4_000);
      assert.equal(options.current(), true);
      commands.push(options.command);
      return { status: 'unavailable' };
    },
  });
  writeFileSync(join(h.workspace, 'package.json'), JSON.stringify({ scripts: { build: 'node ./build.mjs' } }));
  writeFileSync(join(h.workspace, 'build.mjs'), 'console.log("fixture");\n');
  h.grant();
  const cases = [
    { permission: 'auto' as const, approved: 'npm run build' },
    { permission: 'allPermissions' as const },
    { permission: 'allPermissions' as const, approved: 'npm run check' },
    { permission: 'allPermissions' as const, approved: 'npm run build', expectedVerification: 'unavailable' },
  ];
  for (const [index, scenario] of cases.entries()) {
    h.write('const attempts: number = "3";\n');
    const source = h.create('npm-source-' + index, { permission: scenario.permission });
    const receipt = h.receipt('npm-build-' + index, { timeoutMs: 4_000 });
    if (scenario.approved) h.triggerWithPolicy(source, receipt, scenario.approved);
    else h.trigger(source, receipt);
    await h.service.advance();
    await h.finish();
    const result = h.view().cases.find((item) => item.sourceId === source.id);
    assert.equal(result?.status, 'applied');
    assert.equal(result?.isolatedVerification?.status, scenario.expectedVerification);
    assert.equal(result?.verificationId, undefined);
  }
  assert.deepEqual(commands, ['npm run build']);
});

test('原命令的持续执行权限和对应策略记录同时存在时才复验', { skip: realShellUnavailable }, async (t) => {
  let runs = 0;
  const h = setup(t, {
    snapshot: captureProjectVerification,
    run: (options) => {
      runs++;
      return verifyProjectBuild({ ...options, recoveryRoot: join(dirname(options.workspace), 'verify') });
    },
  });
  writeFileSync(join(h.workspace, 'Makefile'), '.PHONY: build\nbuild:\n\tgrep -q "= 3" src/login.ts\n\tprintf verified > proof.txt\n');
  h.grant();
  const cases = [
    { permission: 'auto' as const, recorded: true, expected: 'applied' },
    { permission: 'allPermissions' as const, recorded: false, expected: 'applied' },
    { permission: 'allPermissions' as const, recorded: true, differentCommand: true, expected: 'applied' },
    { permission: 'allPermissions' as const, recorded: true, expected: 'verified' },
  ];
  for (const [index, scenario] of cases.entries()) {
    h.write('const attempts: number = "3";\n');
    const source = h.create('source-' + index, { permission: scenario.permission });
    const receipt = h.receipt('real-build-' + index, { command: 'make build' });
    if (scenario.recorded) h.triggerWithPolicy(source, receipt, scenario.differentCommand ? 'make other' : receipt.command);
    else h.trigger(source, receipt);
    await h.service.advance();
    await h.finish();
    const result = h.view().cases.find((item) => item.sourceId === source.id);
    assert.equal(result?.status, scenario.expected);
    if (scenario.expected === 'verified') {
      assert.equal(result?.isolatedVerification?.exitCode, 0);
      assert.equal(result?.isolatedVerification?.id, result?.verificationId);
    }
  }
  assert.equal(runs, 1);
  assert.equal(existsSync(join(h.workspace, 'proof.txt')), false);
});

for (const change of ['pause', 'revoke', 'permission'] as const) {
  test('隔离构建进行中撤销运行资格 ' + change + '，原工作不被停止', { skip: realShellUnavailable }, async (t) => {
    let attempts = 0;
    const h = setup(t, {
      snapshot: captureProjectVerification,
      run: (options) => {
        attempts++;
        return verifyProjectBuild({ ...options, recoveryRoot: join(dirname(options.workspace), 'verify') });
      },
    });
    writeFileSync(join(h.workspace, 'Makefile'), '.PHONY: build\nbuild:\n\tprintf running > stage.txt\n\t/bin/sleep 4\n\tprintf passed > proof.txt\n');
    h.grant();
    const source = h.create('work', { permission: 'allPermissions' });
    h.triggerWithPolicy(source, h.receipt('real-build', { command: 'make build' }));
    await h.service.advance();
    const finished = h.finish();
    const recovery = join(dirname(h.workspace), 'verify');
    try {
      const deadline = Date.now() + 2500;
      let draft: string | undefined;
      while (Date.now() < deadline) {
        const name = existsSync(recovery) ? readdirSync(recovery)[0] : undefined;
        if (name && existsSync(join(recovery, name, 'draft', 'stage.txt'))) {
          draft = join(recovery, name, 'draft');
          break;
        }
        await delay(30);
      }
      assert.ok(draft);
      assert.equal(h.view().cases[0]?.status, 'verifying');
      if (change === 'pause') h.service.pause(source.id);
      else if (change === 'revoke') h.grant(false);
      else {
        source.permission = 'auto';
        h.service.invalidate();
      }
      await finished;
      assert.equal(existsSync(join(draft, 'proof.txt')), false);
      const after = h.view().cases[0];
      if (change === 'revoke') assert.equal(after, undefined);
      else assert.equal(after?.status, 'applied');
      assert.equal(after?.verificationId, undefined);
      assert.deepEqual(h.stopped, []);
      if (change === 'revoke') h.grant();
      if (change === 'pause') h.service.handle({
        op: 'pause', ownerId: 'owner', sessionId: source.id, workspace: h.workspace, paused: false,
      });
      source.permission = 'allPermissions';
      await h.service.advance();
      assert.equal(attempts, 1);
    } finally {
      await finished;
    }
  });
}

test('面板折叠摘要只显示获准案件，不返回项目候选或其他会话', async (t)=>{
  const f=setup(t);
  f.grant();
  const source=f.create('authorised-case');
  f.trigger(source,f.receipt());
  f.create('not-in-incident');
  await f.service.advance();
  const read=()=>f.service.handle({op:'recent',ownerId:'owner'});
  const recent=read();
  assert.deepEqual(recent.cases.map((row)=>row.sourceId),[source.id]);
  assert.deepEqual([recent.targets,recent.sources,recent.projects],[[],[],[]]);
  f.excluded.add(source.id);
  assert.deepEqual(read().cases,[]);
  f.excluded.clear();
  f.grant(false);
  assert.deepEqual(read().cases,[]);
  f.switchOwner();
  assert.throws(read);
});
