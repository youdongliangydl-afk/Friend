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
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import type { FollowupAction, ProjectFollowupCase } from '../src/pi/project-followup-contract';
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
  t.after(() => { service.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const sessions = new Map<string, StoredSession>();
  const messages = new Map<string, Message[]>();
  const excluded = new Set<string>();
  const opened: string[] = [];
  const launched: string[] = [];
  const stopped: string[] = [];
  const decisions = new Map<string, FollowupDecision>();
  let owner = 'owner';
  const board = new PersonalDecisionService((id) => id === owner);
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
    decide: (decision) => { decisions.set(decision.key, decision); board.publish(decision); },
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
    workspace, path, files, old, create, grant, receipt, trigger, triggerWithPolicy, finish, board, messages, sessions,
    act: (item: ProjectFollowupCase, action: FollowupAction) => service.handle({
      op: 'case', ownerId: owner, caseId: item.id, token: item.controls?.token, action,
    }),
    legacyEvidence(id: string) {
      db.prepare("UPDATE pi_project_followup_case SET data=json_remove(data,'$.verificationContext') WHERE id=?").run(id);
    },
    loseWriteReceipt(id: string) {
      // Restore the durable point between persisting the write intent and confirming the result.
      db.prepare(`UPDATE pi_project_followup_case SET data=json_set(json_remove(data,'$.repair'),'$.status','applying')
        WHERE id=?`).run(id);
    },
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

test('相同构建持续失败只更新同一记录，另一命令或目录的构建独立跟进', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work', { status: 'running' });
  for (let i = 1; i <= 5; i++) h.trigger(source, h.receipt('repeat-' + i));
  h.trigger(source, h.receipt('check', { command: 'npm run check' }));
  h.trigger(source, h.receipt('subdir', { cwd: 'sub' }));
  await h.service.advance();
  await h.service.advance();
  assert.equal(h.launched.length, 3);
  const first = h.view().cases.find((row) => row.failureId === 'repeat-1')!;
  assert.deepEqual(first.latestFailure, { id: 'repeat-5', exitCode: 2, count: 5 });
  assert.equal('lastFailure' in first, false);
  h.trigger(source, h.receipt('fixed', { exitCode: 0, outcome: 'ok', error: false }));
  assert.equal(h.view().cases.find((row) => row.id === first.id)?.status, 'recovered');
  assert.equal(h.view().cases.filter((row) => row.status === 'diagnosing').length, 2);
  assert.equal(source.status, 'running');
  assert.deepEqual(h.stopped, []);
});

test('等待时只核对文件，停止只影响本次跟进，重复或伪造操作全部失效', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work', { status: 'running' });
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  const waiting = h.view().cases[0]!;
  assert.equal(waiting.status, 'waiting');
  assert.throws(() => h.act(waiting, 'retry'));
  assert.throws(() => h.service.handle({ op: 'case', caseId: waiting.id, token: waiting.controls!.token,
    ownerId: 'owner', action: 'check', path: '../other' }));
  const checked = h.act(waiting, 'check');
  assert.deepEqual(checked.targets, []);
  assert.equal(checked.cases[0]?.checked?.matches, 'before');
  assert.throws(() => h.act(waiting, 'stop'));
  h.act(checked.cases[0]!, 'stop');
  assert.throws(() => h.act(checked.cases[0]!, 'stop'));
  assert.equal(source.status, 'running');
  source.status = 'idle';
  h.service.settled(source);
  await h.service.advance();
  assert.equal(h.view().cases[0]?.status, 'declined');
  assert.match(h.text(), /"3"/);
  assert.deepEqual(h.stopped, []);
  assert.equal(h.board.count('owner'), 0);
});

test('重启后不重放诊断，面板显式继续只排查一次，修订经统一待办核对', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  h.trigger(source, h.receipt());
  await h.service.advance();
  h.restart();
  await h.service.advance();
  const interrupted = h.view().cases[0]!;
  assert.equal(h.launched.length, 1);
  assert.ok(interrupted.controls?.actions.includes('retry'));
  h.restart();
  assert.throws(() => h.act(interrupted, 'retry'));
  const current = h.view().cases[0]!;
  h.act(current, 'retry');
  assert.throws(() => h.act(current, 'retry'));
  await h.service.advance();
  assert.equal(h.launched.length, 2);
  assert.equal(h.view().cases.length, 1);
  await h.finish();
  await h.service.advance();
  assert.equal(h.board.count('owner'), 1);
  assert.match(h.text(), /"3"/);
  const decision = h.board.pending('owner')[0]!;
  const submit = () => h.board.resolve('owner', decision.id, decision.token, { kind: 'choice', choiceId: 'apply' });
  const settled = await Promise.allSettled([submit(), submit()]);
  assert.equal(settled.filter((entry) => entry.status === 'fulfilled').length, 1);
  assert.equal(h.board.count('owner'), 0);
  assert.equal(h.view().cases[0]?.repair?.mode, 'approved');
  assert.equal(h.text(), 'const attempts: number = 3;\n');
});

test('重启前只读排查已留下最终答复，从该会话恢复建议，不重发或自行写入', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  h.trigger(source, h.receipt());
  await h.service.advance();
  h.messages.set(h.opened[0]!, [
    { id: 'read', at: 1, role: 'tool', tool: 'read', file: h.path, hash: h.files.readText(h.path).hash, text: '' },
    { id: 'reply', at: 2, role: 'assistant', finalAnswer: true, text: JSON.stringify({
      reason: '类型不匹配', patch: { path: h.path, oldText: '"3"', newText: '3' },
    }) },
  ]);
  h.restart();
  await h.service.advance();
  await h.service.advance();
  assert.equal(h.view().cases[0]?.diagnosticReplyId, 'reply');
  assert.equal(h.board.count('owner'), 1);
  assert.match(h.text(), /"3"/);
  assert.equal(h.launched.length, 1);
});

for (const disk of ['after', 'before', 'other'] as const) {
  test('重启核对写入意图，磁盘版本 ' + disk + ' 不得重写或伪造成功', async (t) => {
    const h = setup(t);
    h.grant();
    const source = h.create('work');
    const original = h.text();
    h.trigger(source, h.receipt());
    await h.service.advance();
    await h.finish();
    const applied = h.view().cases[0]!;
    h.loseWriteReceipt(applied.id);
    if (disk === 'before') h.write(original);
    if (disk === 'other') h.write('用户保留的版本\n');
    const saved = h.text();
    h.restart();
    await h.service.advance();
    await h.service.advance();
    const item = h.view().cases[0]!;
    assert.equal(item.checked?.matches, disk);
    assert.equal(item.status, disk === 'after' ? 'applied' : disk === 'before' ? 'approval' : 'conflict');
    assert.equal(item.repair?.observedOnly, disk === 'after' ? true : undefined);
    assert.equal(item.verificationId, undefined);
    assert.equal(h.board.count('owner'), disk === 'after' ? 0 : 1);
    assert.equal(h.launched.length, 1);
    assert.equal(h.text(), saved);
    assert.throws(() => h.act(applied, 'check'));
  });
}

test('原权限仅允许排查，核对不提权，原会话后来允许编辑也不能自行补写', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('restricted', { disabledTools: ['edit'] });
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  const item = h.view().cases[0]!;
  assert.match(item.note!, /仅允许排查/);
  h.act(item, 'check');
  assert.equal(h.board.count('owner'), 0);
  assert.deepEqual(source.disabledTools, ['edit']);
  delete source.disabledTools;
  await h.service.advance();
  assert.equal(h.board.count('owner'), 0);
  h.act(h.view().cases[0]!, 'check');
  await h.service.advance();
  assert.equal(h.board.count('owner'), 1);
  assert.match(h.text(), /"3"/);
  h.grant(false);
  assert.equal(h.board.count('owner'), 0);
  assert.deepEqual(h.view().cases, []);
});

test('复验连续失败不派工，手动重新排查保留此前修订，撤权使旧面板按钮失效', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  for (let i = 1; i <= 3; i++) h.trigger(source, h.receipt('failed-' + i));
  await h.service.advance();
  const failed = h.view().cases[0]!;
  assert.equal(failed.status, 'verification-failed');
  assert.equal(failed.latestFailure?.count, 4);
  assert.equal(h.launched.length, 1);
  h.service.pause(source.id);
  h.service.handle({ op: 'pause', ownerId: 'owner', sessionId: source.id, workspace: h.workspace, paused: false });
  assert.throws(() => h.act(failed, 'retry'));
  h.act(h.view().cases[0]!, 'retry');
  await h.service.advance();
  assert.equal(h.launched.length, 2);
  const prior = h.view().cases[0]?.previousRepairs?.[0];
  assert.equal(prior?.afterHash, failed.repair?.afterHash);
  assert.equal(prior?.verificationId, 'failed-3');
  const diagnosing = h.view().cases[0]!;
  h.grant(false);
  h.grant();
  assert.throws(() => h.act(diagnosing, 'stop'));
  assert.deepEqual(h.view().cases, []);
});

test('原会话修复了另一版本，成功回执标为已恢复，不能冒认旧修复通过', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  h.write('const attempts: number = 42;\n');
  const success = h.receipt('success', { error: false, outcome: 'ok', exitCode: 0 });
  h.trigger(source, success);
  assert.equal(h.view().cases[0]?.status, 'recovered');
  assert.equal(h.view().cases[0]?.verificationId, success.id);
  assert.equal(h.text(), 'const attempts: number = 42;\n');
  h.trigger(source, h.receipt('another-failure'));
  await h.service.advance();
  assert.equal(h.launched.length, 2);
});

test('构建期间配置改变拒收成功，面板重新排查后旧决定失效且不覆盖原改动', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  writeFileSync(join(h.workspace, 'package.json'), '{}');
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  const success = h.receipt('stale', { error: false, outcome: 'ok', exitCode: 0 });
  h.service.message(source, { ...success, running: true }, 'turn');
  writeFileSync(join(h.workspace, 'package.json'), '{"name":"changed"}');
  h.service.message(source, success, 'turn');
  await h.service.advance();
  assert.equal(h.view().cases[0]?.status, 'conflict');
  assert.equal(h.view().cases[0]?.verificationId, undefined);
  assert.equal(h.board.count('owner'), 1);
  const choice = h.board.pending('owner')[0]!;
  const retry = () => h.board.resolve('owner', choice.id, choice.token, { kind: 'choice', choiceId: 'retry' });
  await retry();
  await assert.rejects(retry);
  await h.service.advance();
  assert.equal(h.board.count('owner'), 0);
  assert.equal(h.launched.length, 2);
  assert.equal(h.text(), 'const attempts: number = 3;\n');
});

test('写入前项目重新忙碌，仍等空闲，不将忙碌当成文件冲突或重复排查', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  h.trigger(source, h.receipt());
  await h.service.advance();
  const finishing = h.finish();
  h.setBusy(true);
  await finishing;
  assert.equal(h.view().cases[0]?.status, 'waiting');
  assert.match(h.text(), /"3"/);
  assert.equal(h.board.count('owner'), 0);
  h.setBusy(false);
  await h.service.advance();
  assert.equal(h.view().cases[0]?.status, 'applied');
  assert.equal(h.launched.length, 1);
  assert.equal(h.text(), 'const attempts: number = 3;\n');
});

test('审批前相关配置变化，旧决定不能提交，版本冲突只出现一次并可停止', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work', { permission: 'ask' });
  writeFileSync(join(h.workspace, 'package.json'), '{}');
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  const approval = h.board.pending('owner')[0]!;
  writeFileSync(join(h.workspace, 'package.json'), '{"name":"updated"}');
  await assert.rejects(h.board.resolve('owner', approval.id, approval.token, { kind: 'choice', choiceId: 'apply' }));
  await h.service.advance();
  await h.service.advance();
  assert.equal(h.board.count('owner'), 1);
  const conflict = h.board.pending('owner')[0]!;
  assert.notEqual(conflict.id, approval.id);
  await h.board.resolve('owner', conflict.id, conflict.token, { kind: 'choice', choiceId: 'keep' });
  assert.equal(h.view().cases[0]?.status, 'declined');
  assert.match(h.text(), /"3"/);
  assert.equal(h.board.count('owner'), 0);
});

for (const changed of ['before', 'during', 'legacy'] as const) {
  const timing = { before: '复验前', during: '复验中', legacy: '旧版升级后' }[changed];
  test('后续失败指出另一文件，用户在' + timing + '的修改不能记作原修复通过', async (t) => {
    const h = setup(t);
    h.grant();
    const source = h.create('work');
    const other = join(h.workspace, 'src/menu.ts');
    writeFileSync(other, 'const count: number = "4";\n');
    h.trigger(source, h.receipt());
    await h.service.advance();
    await h.finish();
    const later = h.receipt('later', { text: JSON.stringify({ output: 'src/menu.ts(1,7): error TS2322: invalid type' }) });
    h.trigger(source, later);
    assert.equal(h.view().cases[0]?.status, 'verification-failed');
    if (changed === 'legacy') h.legacyEvidence(h.view().cases[0]!.id);
    h.restart();
    const fixed = 'const count: number = 4;\n';
    const success = h.receipt('success', { error: false, outcome: 'ok', exitCode: 0 });
    if (changed !== 'during') writeFileSync(other, fixed);
    h.service.message(source, { ...success, running: true }, 'rebuild');
    if (changed === 'during') writeFileSync(other, fixed);
    h.service.message(source, success, 'rebuild');
    await h.service.advance();
    const item = h.view().cases[0]!;
    assert.equal(item.status, changed === 'during' ? 'conflict' : 'recovered');
    assert.equal(item.verificationId, changed === 'during' ? later.id : success.id);
    assert.equal(h.board.count('owner'), changed === 'during' ? 1 : 0);
    assert.equal('verificationContext' in item, false);
    assert.equal(h.launched.length, 1);
    assert.deepEqual(h.stopped, []);
    assert.equal(readFileSync(other, 'utf8'), fixed);
  });
}

for (const stage of ['diagnosing', 'waiting', 'approval'] as const) {
  test('新编译回执不再指向旧位置，不得继续按过时诊断修改 · ' + stage, async (t) => {
    const h = setup(t);
    h.grant();
    const source = h.create('work', { permission: stage === 'approval' ? 'ask' : 'auto' });
    writeFileSync(join(h.workspace, 'src/menu.ts'), 'const count: number = "4";\n');
    h.trigger(source, h.receipt());
    await h.service.advance();
    if (stage === 'waiting') h.setBusy(true);
    if (stage !== 'diagnosing') await h.finish();
    assert.equal(h.view().cases[0]?.status, stage);
    const decision = h.board.pending('owner')[0];
    h.trigger(source, h.receipt('new-cause', {
      text: JSON.stringify({ output: 'src/menu.ts(1,7): error TS2322: invalid type' }),
    }));
    if (stage === 'diagnosing') await h.finish();
    h.setBusy(false);
    await h.service.advance();
    assert.equal(h.text(), 'const attempts: number = "3";\n');
    const item = h.view().cases[0]!;
    assert.equal(item.status, 'diagnosed');
    assert.ok(item.controls?.actions.includes('retry'));
    assert.equal(h.board.count('owner'), 0);
    if (decision) await assert.rejects(h.board.resolve('owner', decision.id, decision.token, { kind: 'choice', choiceId: 'apply' }));
    assert.equal(h.launched.length, 1);
    assert.equal(h.view().cases.length, 1);
    assert.deepEqual(h.stopped, []);
  });
}

test('首次排查排队时错误位置已换，唯一的排查会话按最新构建定位', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  writeFileSync(join(h.workspace, 'src/menu.ts'), 'const count: number = "4";\n');
  h.trigger(source, h.receipt('original'));
  h.trigger(source, h.receipt('later', { text: JSON.stringify({ output: 'src/menu.ts(1,7): error TS2322: invalid type' }) }));
  await h.service.advance();
  const item = h.view().cases[0]!;
  assert.equal(item.failureId, 'original');
  assert.equal(item.latestFailure?.id, 'later');
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.sessions.get(item.diagnosticId!)?.readFiles, ['src/menu.ts']);
});

test('同一位置仍报原错误时待执行建议继续，修复后重复失败不会重开排查', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  h.setBusy(true);
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  h.trigger(source, h.receipt('again'));
  h.setBusy(false);
  await h.service.advance();
  assert.equal(h.view().cases[0]?.status, 'applied');
  h.trigger(source, h.receipt('failed-again'));
  h.trigger(source, h.receipt('succeeded', { error: false, outcome: 'ok', exitCode: 0 }));
  assert.equal(h.view().cases[0]?.status, 'verified');
  assert.equal(h.view().cases[0]?.latestFailure?.count, 3);
  assert.equal(h.launched.length, 1);
  assert.equal(h.board.count('owner'), 0);
});

test('后续构建的新增位置也受原会话可读文件限制，旧操作不能越过收窄后的权限', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  writeFileSync(join(h.workspace, 'src/menu.ts'), 'const count: number = "4";\n');
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  h.trigger(source, h.receipt('later', { text: JSON.stringify({ output: 'src/menu.ts(1,7): error TS2322: invalid type' }) }));
  const item = h.view().cases[0]!;
  source.readFiles = [h.path];
  h.service.invalidate();
  assert.equal(h.view().cases.length, 0);
  assert.throws(() => h.act(item, 'retry'));
  delete source.readFiles;
  assert.throws(() => h.act(item, 'retry'));
  assert.equal(h.launched.length, 1);
});

test('用户改过后续报错文件后再次失败，不得把该文件的新内容当作原修复基线', async (t) => {
  const h = setup(t);
  h.grant();
  const source = h.create('work');
  const other = join(h.workspace, 'src/menu.ts');
  writeFileSync(other, 'const count: number = "4";\n');
  h.trigger(source, h.receipt());
  await h.service.advance();
  await h.finish();
  const text = JSON.stringify({ output: 'src/menu.ts(1,7): error TS2322: invalid type' });
  h.trigger(source, h.receipt('later', { text }));
  h.trigger(source, h.receipt('repeat', { text }));
  assert.equal(h.view().cases[0]?.status, 'verification-failed');
  writeFileSync(other, 'const count: number = 8;\n');
  h.trigger(source, h.receipt('after-user-edit', { text }));
  await h.service.advance();
  assert.equal(h.board.count('owner'), 1);
  h.trigger(source, h.receipt('succeeded', { error: false, outcome: 'ok', exitCode: 0 }));
  assert.equal(h.view().cases[0]?.status, 'recovered');
  assert.equal(h.board.count('owner'), 0);
  assert.equal(h.launched.length, 1);
});
