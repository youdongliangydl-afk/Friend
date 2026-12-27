import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { applyProjectCandidate, reviewProjectCandidate, type ProjectCandidateBinding } from '../src/tools/project-candidate';
import { ProjectCandidateService } from '../src/pi/project-candidate-service';
import type { PiHost } from '../src/pi/host';
import { executeProject, projectCandidateTextLimit } from '../src/tools/project-integration';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const path = 'data/notes.txt';

async function retained(t: TestContext, original: string | null, current: string | null, candidate: string) {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'friend-project-candidate-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'work');
  mkdirSync(join(workspace, 'data'), { recursive: true });
  const file = join(workspace, path);
  const execution = { recoveryRoot: join(directory, 'project-recovery', 'session-1') };
  if (original !== null) writeFileSync(file, original);
  const change = await executeProject(execution, workspace, new AbortController().signal, async ({ draft }) => {
    writeFileSync(join(draft, path), candidate);
    if (current !== null) writeFileSync(file, current);
    else if (original !== null) rmSync(file);
    return original !== current;
  }, (result) => result);
  assert.equal(change.change.status, original === current ? 'retained' : 'conflict');
  assert.ok(change.change.recovery);
  const binding: ProjectCandidateBinding = { execution, workspace, receipt: change.change, current: () => true };
  return { file, directory, workspace, binding, recovery: change.change.recovery };
}

test('previews independent line changes and applies only the confirmed version with exact current and retained history', async (t) => {
  const original = '左侧原值\r\n固定行\r\n右侧原值';
  const current = '左侧用户编辑\r\n固定行\r\n右侧原值';
  const candidate = '左侧原值\r\n固定行\r\n右侧候选';
  const merged = '左侧用户编辑\r\n固定行\r\n右侧候选';
  const f = await retained(t, original, current, candidate);
  const review = reviewProjectCandidate(f.binding, path);
  assert.deepEqual(review.original, { text: original, sha256: sha256(original) });
  assert.deepEqual(review.current, { text: current, sha256: sha256(current) });
  assert.deepEqual(review.candidate, { text: candidate, sha256: sha256(candidate) });
  assert.equal(review.state, 'mergeable');
  assert.ok(review.state === 'mergeable' && review.merged === merged);
  assert.equal(readFileSync(f.file, 'utf8'), current);
  const confirm = { path, revision: review.revision, action: 'merge' as const };
  assert.deepEqual(applyProjectCandidate(f.binding, confirm), { path, sha256: sha256(merged), action: 'merge' });
  assert.equal(readFileSync(f.file, 'utf8'), merged);
  const resolutions = readdirSync(f.recovery).filter((name) => name.startsWith('review-'));
  assert.equal(resolutions.length, 1);
  const folder = join(f.recovery, resolutions[0]);
  assert.equal(readFileSync(join(folder, 'current'), 'utf8'), current);
  assert.equal(JSON.parse(readFileSync(join(folder, 'journal.json'), 'utf8')).status, 'applied');
  assert.equal(readFileSync(join(f.recovery, 'base', path), 'utf8'), original);
  assert.equal(readFileSync(join(f.recovery, 'draft', path), 'utf8'), candidate);
  assert.throws(() => applyProjectCandidate(f.binding, confirm), /已变化/);
  assert.equal(reviewProjectCandidate(f.binding, path).state, 'unchanged');
});

test('removing a final newline conflicts with appending a line on either side, without gluing text', async (t) => {
  for (const eol of ['\n', '\r\n', '\r']) {
    const original = 'x' + eol;
    const appended = original + 'y' + eol;
    for (const [current, candidate] of [['x', appended], [appended, 'x']]) {
      const f = await retained(t, original, current, candidate);
      const review = reviewProjectCandidate(f.binding, path);
      assert.ok(review.state === 'conflict' && review.reason === 'overlap');
      assert.throws(() => applyProjectCandidate(f.binding, { path, revision: review.revision, action: 'merge' }), /无法无冲突/);
      assert.equal(readFileSync(f.file, 'utf8'), current);
      assert.equal(readFileSync(join(f.recovery, 'draft', path), 'utf8'), candidate);
    }
  }
});

test('adjacent edits require separate line boundaries but an independent append still merges', async (t) => {
  const joined = await retained(t, 'x\n', 'x\r', 'x\n\ny\n');
  const conflict = reviewProjectCandidate(joined.binding, path);
  assert.ok(conflict.state === 'conflict' && conflict.reason === 'overlap');
  const independent = await retained(t, 'x\r\n', 'user\r\n', 'x\r\ny');
  const review = reviewProjectCandidate(independent.binding, path);
  assert.ok(review.state === 'mergeable' && review.merged === 'user\r\ny');
  applyProjectCandidate(independent.binding, { path, revision: review.revision, action: 'merge' });
  assert.equal(readFileSync(independent.file, 'utf8'), 'user\r\ny');
});

test('conflicting same-place edits are read-only and only a new confirmed sibling can receive a copy', async (t) => {
  const f = await retained(t, '总额=40\n', '总额=43\n', '总额=42\n');
  const review = reviewProjectCandidate(f.binding, path);
  assert.equal(review.state, 'conflict');
  assert.ok(review.state === 'conflict' && review.reason === 'overlap');
  assert.throws(() => applyProjectCandidate(f.binding, { path, revision: review.revision, action: 'merge' }), /无法无冲突/);
  const occupied = join(f.workspace, 'data', 'existing.txt');
  writeFileSync(occupied, 'existing');
  const copy = (destination: string) =>
    applyProjectCandidate(f.binding, { path, revision: review.revision, action: 'save-copy', destination });
  assert.throws(() => copy('data/existing.txt'), /已存在/);
  assert.throws(() => copy('candidate.txt'), /同一目录/);
  assert.throws(() => copy('data/../outside.txt'));
  symlinkSync(occupied, join(f.workspace, 'data', 'linked.txt'));
  assert.throws(() => copy('data/linked.txt'), /已存在/);
  assert.deepEqual(copy('data/candidate.txt'), { path: 'data/candidate.txt', sha256: sha256('总额=42\n'), action: 'save-copy' });
  assert.equal(readFileSync(join(f.workspace, 'data', 'candidate.txt'), 'utf8'), '总额=42\n');
  assert.equal(readFileSync(f.file, 'utf8'), '总额=43\n');
  assert.equal(readFileSync(occupied, 'utf8'), 'existing');
  assert.throws(() => copy('data/candidate.txt'), /已存在/);
});

test('a newly produced text file can be applied without overwriting a file that later appeared', async (t) => {
  const f = await retained(t, null, null, 'new\n');
  const review = reviewProjectCandidate(f.binding, path);
  assert.equal(review.original, null);
  assert.equal(review.current, null);
  assert.equal(review.state, 'mergeable');
  const confirm = { path, revision: review.revision, action: 'merge' as const };
  writeFileSync(f.file, 'created by user');
  assert.throws(() => applyProjectCandidate(f.binding, confirm), /已变化/);
  assert.equal(readFileSync(f.file, 'utf8'), 'created by user');
  const next = reviewProjectCandidate(f.binding, path);
  assert.ok(next.state === 'conflict' && next.reason === 'different-new-file');
  rmSync(f.file);
  const refreshed = reviewProjectCandidate(f.binding, path);
  assert.equal(applyProjectCandidate(f.binding, { ...confirm, revision: refreshed.revision }).sha256, sha256('new\n'));
  assert.equal(readFileSync(f.file, 'utf8'), 'new\n');
});

test('requires the original workspace and session receipt and rejects replaced files, tampered candidates, and revoked access', async (t) => {
  const current = '保留我的编辑\n保留旧行\n';
  const f = await retained(t, '第一行\n保留旧行\n', current, '第一行\n新行\n');
  const review = reviewProjectCandidate(f.binding, path);
  const confirm = { path, revision: review.revision, action: 'merge' as const };
  assert.throws(() => reviewProjectCandidate({ ...f.binding, current: () => false }, path), /授权/);
  assert.throws(() => applyProjectCandidate({ ...f.binding, current: () => false }, confirm), /授权/);
  assert.throws(() => reviewProjectCandidate({ ...f.binding, execution: { recoveryRoot: join(f.directory, 'another-session') } }, path));
  assert.throws(() => reviewProjectCandidate(f.binding, 'data/unrelated.txt'), /本次真实/);
  renameSync(f.file, join(f.workspace, 'data', 'moved.txt'));
  writeFileSync(f.file, current);
  assert.throws(() => applyProjectCandidate(f.binding, confirm), /已变化/);
  writeFileSync(join(f.recovery, 'draft', path), '修改过的候选');
  assert.throws(() => reviewProjectCandidate(f.binding, path), /保留候选已发生变化/);
  assert.equal(readFileSync(f.file, 'utf8'), current);
});

function reviewDirectory(recovery: string) {
  const names = readdirSync(recovery).filter(name => name.startsWith('review-'));
  assert.equal(names.length, 1);
  return join(recovery, names[0]);
}

test('failed pre-publication checks release only this attempt so the same file version can be confirmed again', async (t) => {
  for (const cause of ['authorization', 'journal']) {
    const f = await retained(t, 'before\n', 'before\n', 'after\n');
    const { revision } = reviewProjectCandidate(f.binding, path);
    const confirm = { path, revision, action: 'merge' as const };
    let checks = 0;
    const binding = { ...f.binding, current() {
      // First check inside the target lock. No file has been moved or linked.
      if (++checks === 3) {
        if (cause === 'authorization') return false;
        writeFileSync(join(reviewDirectory(f.recovery), 'journal.next'), 'occupied', { flag: 'wx' });
      }
      return true;
    } };
    assert.throws(() => applyProjectCandidate(binding, confirm), /尚未写入项目/);
    assert.equal(checks, 3);
    assert.equal(readdirSync(f.recovery).some(name => name.startsWith('review-')), false);
    assert.equal(readFileSync(f.file, 'utf8'), 'before\n');
    assert.equal(reviewProjectCandidate(f.binding, path).revision, revision);
    assert.equal(applyProjectCandidate(f.binding, confirm).sha256, sha256('after\n'));
    assert.equal(readFileSync(f.file, 'utf8'), 'after\n');
  }
});

test('an interrupted publication or failed final journal blocks replay and reports the actual write state', async (t) => {
  for (const cause of ['interrupted', 'journal']) {
    const f = await retained(t, 'before\n', 'user\n', 'candidate\n');
    const { revision } = reviewProjectCandidate(f.binding, path);
    const destination = 'data/candidate.txt';
    const copy = join(f.workspace, destination);
    const confirm = { path, revision, action: 'save-copy' as const, destination };
    let checks = 0;
    const binding = { ...f.binding, current() {
      // The applying record already exists. Block the link or only the final journal.
      if (++checks === 4) {
        if (cause === 'interrupted') return false;
        writeFileSync(join(reviewDirectory(f.recovery), 'journal.next'), 'occupied', { flag: 'wx' });
      }
      return true;
    } };
    assert.throws(() => applyProjectCandidate(binding, confirm), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, cause === 'journal' ? /已写入并回读.*最终记录未保存/ : /写入结果未确认/);
      assert.match(error.message, /请核实项目文件，勿重复写入/);
      assert.equal(error.message.includes('/'), false);
      return true;
    });
    assert.equal(checks, 4);
    assert.equal(readFileSync(f.file, 'utf8'), 'user\n');
    if (cause === 'journal') {
      assert.equal(readFileSync(copy, 'utf8'), 'candidate\n');
      renameSync(copy, join(f.workspace, 'data', 'moved.txt'));
    }
    assert.equal(existsSync(copy), false);
    assert.equal(reviewProjectCandidate(f.binding, path).revision, revision);
    assert.throws(() => applyProjectCandidate(f.binding, confirm), /已使用或执行结果待核对/);
    assert.equal(existsSync(copy), false);
    const journal = join(reviewDirectory(f.recovery), 'journal.json');
    assert.equal(JSON.parse(readFileSync(journal, 'utf8')).status, 'applying');
  }
});

test('a late writer wins the destination and the displaced version remains recoverable', async (t) => {
  const current = '我的首行\n第二行\n';
  const f = await retained(t, '首行\n第二行\n', current, '首行\n候选末行\n');
  const review = reviewProjectCandidate(f.binding, path);
  let checks = 0;
  const binding = { ...f.binding, current() {
    if (++checks === 4) writeFileSync(f.file, '用户刚写的内容', { flag: 'wx' });
    return true;
  } };
  assert.throws(() => applyProjectCandidate(binding, { path, revision: review.revision, action: 'merge' }));
  assert.equal(readFileSync(f.file, 'utf8'), '用户刚写的内容');
  const resolution = readdirSync(f.recovery).find((name) => name.startsWith('review-'))!;
  assert.equal(readFileSync(join(f.recovery, resolution, 'before', path), 'utf8'), current);
  assert.equal(JSON.parse(readFileSync(join(f.recovery, resolution, 'journal.json'), 'utf8')).status, 'applying');
});

test('does not follow linked sources or review files above the text size limit', async (t) => {
  const first = await retained(t, 'original', 'current', 'candidate');
  const outside = join(first.directory, 'outside.txt');
  writeFileSync(outside, 'private data');
  rmSync(first.file);
  symlinkSync(outside, first.file);
  assert.throws(() => reviewProjectCandidate(first.binding, path), /符号链接/);
  assert.equal(readFileSync(outside, 'utf8'), 'private data');
  const oversized = await retained(t, null, null, 'X'.repeat(projectCandidateTextLimit + 1));
  assert.throws(() => reviewProjectCandidate(oversized.binding, path), /超过/);
  assert.equal(existsSync(oversized.file), false);
});

test('rejects a tampered recovery journal even when the original and candidate bytes still match', async (t) => {
  const f = await retained(t, 'original', 'current', 'candidate');
  const journal = join(f.recovery, 'journal.json');
  const record = JSON.parse(readFileSync(journal, 'utf8'));
  writeFileSync(journal, JSON.stringify({ ...record, reason: 'changed' }));
  assert.throws(() => reviewProjectCandidate(f.binding, path), /恢复日志与会话回执不同/);
  assert.equal(readFileSync(f.file, 'utf8'), 'current');
});

test('IPC rebinds the actual Work receipt and consumes each matching preview at most once', async t => {
  const f = await retained(t,'base\n','user\n','candidate\n');
  const s = { id: 'session-1', taskId: 'task-1', status: 'idle', temporary: false, kind: 'task', updated: 1 };
  const message = { id: 'entry-1', role: 'tool', tool: 'run_shell', projectChange: f.binding.receipt, priorWorkspace: false };
  let grant: string | undefined = 'initial';
  let changes = 0;
  const host = {
    root: f.directory,
    catalog: { sessions: new Map([[s.id,{...s, workspace:f.workspace}]]),queue: () => [] },
    pending: () => [], view: () => ({messages:[message]}),changed: () => ++changes,
  };
  const service = new ProjectCandidateService(host as unknown as PiHost,
    (_s,paths) => paths.includes('data/frozen.txt') ? undefined : grant);
  const target = {sessionId:s.id,messageId:message.id,path};
  const read = { ...target, op: 'review' };
  const current = host.catalog.sessions.get(s.id)!;
  for (const patch of [{path:'../bad'},{workspace:f.workspace},{messageId:'other'},{sessionId:'other'},{recovery:f.recovery}])
    assert.throws(() => service.handle({...read,...patch}));
  message.priorWorkspace = true;
  assert.throws(() => service.handle(read));
  message.priorWorkspace = false;
  current.status = 'running';
  assert.throws(() => service.handle(read));
  current.status = 'idle';
  const preview = service.handle(read);
  assert.ok('revision' in preview && preview.state === 'conflict');
  const apply = {...target,op:'apply',revision:preview.revision,action:'save-copy',destination:'data/other.txt'};
  assert.throws(() => service.handle({...apply,destination:'different/other.txt'}));
  assert.throws(() => service.handle({...apply,destination:'data/frozen.txt'}));
  grant = undefined;
  assert.throws(() => service.handle(apply));
  grant = 'new';
  assert.throws(() => service.handle(apply),/对照已失效/);
  assert.equal(changes,0);
  const copy = service.handle(read);
  assert.ok('revision' in copy);
  const confirmed = {...apply,revision:copy.revision};
  const result = service.handle(confirmed);
  assert.deepEqual(result,{action:'save-copy',path:'data/other.txt',sha256:sha256('candidate\n')});
  assert.throws(()=>service.handle({...confirmed,destination:'data/third.txt'}),/对照已失效/);
  assert.equal(changes,1);
  assert.equal(readFileSync(f.file,'utf8'),'user\n');
  assert.equal(readFileSync(join(f.workspace,'data/other.txt'),'utf8'),'candidate\n');
  assert.equal(existsSync(join(f.workspace,'data/third.txt')),false);
});

function inspection(f: Awaited<ReturnType<typeof retained>>) {
  const session = { id: 'session-1', taskId: 'task', status: 'idle', kind: 'task',
    workspace: f.workspace, temporary: false, updated: 1 };
  const messages: import('../src/pi/shared').Message[] = [
    { id: 'original', role: 'tool', tool: 'run_shell', text: '', at: 1, projectChange: f.binding.receipt },
  ];
  const host = {
    root: f.directory, catalog: { sessions: new Map([[session.id, session]]), queue: () => [] },
    pending: () => [], view: () => ({ messages }), changed: () => assert.fail('inspection must not publish'),
  };
  let grant: string | undefined = 'original';
  const request = { op: 'inspect', messageId: 'original', sessionId: session.id };
  const restart = () => new ProjectCandidateService(host as unknown as PiHost, () => grant);
  async function inspect() {
    const result = await restart().handle(request);
    assert.ok('files' in result);
    return result;
  }
  return { messages, inspect, restart, request, revoke() { grant = undefined; } };
}

test('restarting Work reconstructs copies and unresolved conflicts from the source receipt without granting write access', async t => {
  const f = await retained(t, 'old', 'mine', 'theirs');
  const h = inspection(f);
  const before = await h.inspect();
  assert.equal(before.kind, 'plain');
  assert.deepEqual(before.files, [{ path, state: 'conflict', resolutions: [] }]);
  assert.equal(before.testManifest, undefined);
  assert.equal(before.test, 'missing');
  const destination = 'data/other.txt';
  const { revision } = reviewProjectCandidate(f.binding, path);
  applyProjectCandidate(f.binding, { action: 'save-copy', path, revision, destination });
  const after = await h.inspect();
  assert.notEqual(after.version, before.version);
  assert.equal(after.files[0].state, 'conflict');
  assert.equal(after.files[0].resolutions[0].path, destination);
  assert.equal(after.files[0].resolutions[0].state, 'matches');
  assert.ok(!JSON.stringify(after).includes(f.recovery));
  assert.ok(!JSON.stringify(after).includes('theirs'));
  writeFileSync(join(f.workspace, destination), 'manual changes');
  assert.equal((await h.inspect()).files[0].resolutions[0].state, 'changed');
  const journal = join(reviewDirectory(f.recovery), 'journal.json');
  const row = JSON.parse(readFileSync(journal, 'utf8'));
  writeFileSync(journal, JSON.stringify({ ...row, status: 'applying' }));
  const interrupted = await h.inspect();
  assert.equal(interrupted.incomplete, true);
  assert.equal(interrupted.files[0].resolutions[0].state, 'uncertain');
  assert.equal(interrupted.test, 'unconfirmed');
  assert.equal(readFileSync(f.file, 'utf8'), 'mine');
  assert.equal(readFileSync(join(f.workspace, destination), 'utf8'), 'manual changes');
});

test('a mixed candidate distinguishes retained, subsequently edited and missing deletion targets without replaying a deletion', async t => {
  const f = await retained(t, 'base', 'base', 'previous');
  const kept = 'data/kept.txt', updated = 'data/updated.txt';
  for (const name of [kept, updated]) writeFileSync(join(f.workspace, name), 'before');
  const { change } = await executeProject(f.binding.execution, f.workspace, new AbortController().signal,
    async ({ draft }) => {
      for (const name of [kept, updated]) rmSync(join(draft, name));
      writeFileSync(join(draft, path), 'proposal');
      return true;
    }, ok => ok);
  assert.equal(change.status, 'conflict');
  f.binding.receipt = change;
  const h = inspection(f);
  writeFileSync(join(f.workspace, updated), 'new user edit');
  const progress = await h.inspect();
  const states = (p: typeof progress) => Object.fromEntries(p.files.map(file => [file.path, file.state]));
  assert.deepEqual(states(progress), { [kept]: 'delete-kept', [updated]: 'delete-changed', [path]: 'mergeable' });
  assert.doesNotMatch(JSON.stringify(progress), /new user edit|proposal|project-recovery/);
  for (const name of [kept, updated]) {
    assert.throws(() => h.restart().handle({ ...h.request, op: 'review', path: name }));
    assert.throws(() => h.restart().handle({ ...h.request, op: 'apply', action: 'merge', path: name, revision:'a'.repeat(64) }));
  }
  const { revision } = reviewProjectCandidate(f.binding, path);
  applyProjectCandidate(f.binding, { path, revision, action:'save-copy', destination:'data/proposal.txt' });
  assert.equal(readFileSync(join(f.workspace, 'data/proposal.txt'), 'utf8'), 'proposal');
  assert.equal(readFileSync(f.file, 'utf8'), 'base');
  assert.equal(readFileSync(join(f.workspace, kept), 'utf8'), 'before');
  assert.equal(readFileSync(join(f.workspace, updated), 'utf8'), 'new user edit');
  rmSync(join(f.workspace, updated));
  assert.deepEqual(states(await h.inspect()), { [kept]: 'delete-kept', [updated]: 'delete-missing', [path]: 'mergeable' });
});

test('an uncertain execution outcome invalidates a retained candidate in Work as well as in Personal', async t => {
  const f = await retained(t, 'base', 'base', 'change');
  const h = inspection(f);
  const service = h.restart();
  const review = { ...h.request, op:'review', path };
  const preview = service.handle(review);
  assert.ok('revision' in preview);
  h.messages[0].outcome = 'unknown';
  const progress = await h.inspect();
  assert.equal(progress.incomplete, true);
  assert.equal(progress.test, 'unconfirmed');
  assert.equal(progress.files[0].state, 'unavailable');
  assert.throws(() => service.handle(review), /已失效/);
  assert.throws(() => service.handle({ ...review, op:'apply', action:'merge', revision:preview.revision }), /已失效/);
  assert.equal(readFileSync(f.file, 'utf8'), 'base');
});

test('only a later unchanged run_tests receipt from this session matches the post-merge project version', async t => {
  const f = await retained(t, 'a\nb\nc\n', 'mine\nb\nc\n', 'a\nb\ntheirs\n');
  const manifest = JSON.stringify({ scripts: { test: 'printf hello > unexpected' } });
  writeFileSync(join(f.workspace, 'package.json'), manifest);
  const h = inspection(f);
  const before = await h.inspect();
  assert.equal(before.files[0].state, 'mergeable');
  assert.equal(before.testManifest, sha256(manifest));
  const recorded = (version: string, at: number) => ({
    id: String(at), role: 'tool' as const, tool: 'run_tests', text: '', at, outcome: 'ok', projectTestVersion: version,
    projectChange: { status: 'unchanged' as const, beforeVersion: version, integratedVersion: version, changes: [], totalChanges: 0 },
  });
  h.messages.push(recorded(before.version, 2));
  const { revision } = reviewProjectCandidate(f.binding, path);
  applyProjectCandidate(f.binding, { action: 'merge', path, revision });
  const after = await h.inspect();
  assert.equal(after.files[0].state, 'unchanged');
  assert.equal(after.files[0].resolutions[0].state, 'matches');
  assert.equal(after.test, 'stale');
  h.messages.push(recorded(after.version, 3));
  assert.equal((await h.inspect()).test, 'stale');
  const at = Date.now() + 1000;
  h.messages.push({ ...recorded(after.version, at), priorWorkspace: true });
  assert.equal((await h.inspect()).test, 'stale');
  h.messages.push(recorded(after.version, at + 1));
  assert.equal((await h.inspect()).test, 'passed');
  writeFileSync(join(f.workspace, 'elsewhere.txt'), 'another edit');
  assert.equal((await h.inspect()).test, 'stale');
  h.messages.push({ ...recorded(after.version, at + 2), outcome: 'error', error: true });
  assert.equal((await h.inspect()).test, 'unconfirmed');
  assert.equal(existsSync(join(f.workspace, 'unexpected')), false);
});

test('inspection rejects extra paths, revoked grants, another workspace and untrusted receipts', async t => {
  const f = await retained(t, 'first', 'second', 'third');
  const h = inspection(f);
  assert.throws(() => h.restart().handle({ ...h.request, path: 'other.txt' }));
  assert.throws(() => h.restart().handle({ ...h.request, command: 'test' }));
  h.messages[0].priorWorkspace = true;
  await assert.rejects(h.inspect());
  h.messages[0].priorWorkspace = false;
  const pending = h.inspect();
  h.revoke();
  await assert.rejects(pending, /授权/);
  const live = inspection(f);
  const old = f.binding.receipt.recoveryRecord;
  f.binding.receipt.recoveryRecord = '1'.repeat(64);
  await assert.rejects(live.inspect(), /恢复日志/);
  f.binding.receipt.recoveryRecord = old;
  const { revision } = reviewProjectCandidate(f.binding, path);
  mkdirSync(join(f.workspace, '.git'));
  await assert.rejects(live.inspect(), /工作树/);
  assert.throws(() => applyProjectCandidate(f.binding, { action: 'save-copy', path, revision,
    destination: 'data/copy.txt' }), /工作树/);
  assert.equal(existsSync(join(f.workspace, 'data/copy.txt')), false);
});

test('automatic publication offers read-only version tracking and never reopens an applied receipt for writing', async t => {
  const f = await retained(t, 'old', 'mine', 'candidate');
  const integrated = await executeProject(f.binding.execution, f.workspace, new AbortController().signal,
    async ({ draft }) => {
      writeFileSync(join(draft, 'result.txt'), 'result');
      return true;
    }, ok => ok);
  assert.equal(integrated.change.status, 'integrated');
  f.binding.receipt = integrated.change;
  const h = inspection(f);
  const first = await h.inspect();
  assert.equal(first.integratedVersion, integrated.change.integratedVersion);
  assert.equal(first.version, first.integratedVersion);
  assert.equal(first.files[0].state, 'published');
  assert.throws(() => h.restart().handle({ ...h.request, op: 'review', path: 'result.txt' }));
  assert.throws(() => reviewProjectCandidate(f.binding, 'result.txt'), /不可重写/);
  writeFileSync(join(f.workspace, 'result.txt'), 'new user edit');
  const next = await h.inspect();
  assert.notEqual(next.version, next.integratedVersion);
  assert.equal(next.files[0].state, 'changed');
  assert.equal(readFileSync(join(f.workspace, 'result.txt'), 'utf8'), 'new user edit');
});

test('Personal projects eight newest distinct retained journals only after the Work inspect gate', async t => {
  const f = await retained(t, 'base', 'base', 'SECRET');
  const s = { id:'session-1', taskId:'task', kind:'task', workspace:f.workspace, status:'idle', temporary:false };
  const session = { ...s };
  const messages: import('../src/pi/shared').Message[] = [];
  let allowed = true, pending = false, queued = false, restricted = false, views = 0;
  const host = {
    root:f.directory, catalog:{ sessions:new Map([[s.id,session]]), queue:() => queued ? [{}] : [] },
    pending:() => pending ? [{}] : [], view:() => { views++; return { messages }; },
    changed:() => assert.fail('detail must not publish'),
  };
  const service = new ProjectCandidateService(host as unknown as PiHost, (_session, paths) =>
    allowed && !(restricted && paths.includes(path)) ? 'current' : undefined);
  const link = { sessionId:s.id, taskId:s.taskId, ownerId:'owner', token:'live' };
  const read = (since = 1) => service.forExecution(link, entries => ({ since, messages:entries }));
  const append = (receipt: typeof f.binding.receipt) => {
    const id = 'record-' + messages.length;
    messages.push({ id, entryId:id, callId:id, at:Date.now() + messages.length, role:'tool', tool:'run_shell',
      outcome:'error', error:true, text:'SECRET', projectChange:receipt });
  };
  append(f.binding.receipt);
  allowed = false;
  assert.deepEqual(read(), []);
  allowed = true;
  pending = true;
  assert.deepEqual(read(), []);
  pending = false;
  queued = true;
  assert.deepEqual(read(), []);
  queued = false;
  for (const patch of [{ workMode:'plan' }, { readFiles:[path] }, { takeover:true }, { archived:true },
    { status:'running' }, { temporary:true }, { parentId:'other' }]) {
    Object.assign(session,patch);
    assert.deepEqual(read(), []);
    for (const key of Object.keys(patch)) Reflect.deleteProperty(session,key);
    Object.assign(session,{ status:'idle', temporary:false });
  }
  assert.equal(views,0);
  restricted = true;
  assert.deepEqual(read(), []);
  assert.throws(() => service.handle({ op:'inspect', sessionId:s.id, messageId:messages[0].id }));
  restricted = false;
  assert.deepEqual(read(), [{ messageId:'record-0', state:'retained', count:1, at:messages[0].at }]);
  for (let n=1; n<10; n++) {
    const result = await executeProject(f.binding.execution, f.workspace, new AbortController().signal, async ({ draft }) => {
      writeFileSync(join(draft, path), 'SECRET' + n);
      return false;
    }, () => false);
    append(result.change);
  }
  const newest = messages.at(-1)!;
  messages.reverse();
  const result = read();
  assert.deepEqual(result.map(item => item.messageId), messages.slice(0,8).map(message => message.id));
  assert.doesNotMatch(JSON.stringify(result), /SECRET|notes|project-recovery|journal/);
  messages.push({ ...newest, id:'repeated', entryId:'repeated', tool:'read_job', at:newest.at+1 });
  assert.deepEqual(read().map(row => row.messageId), ['repeated', ...messages.slice(1,8).map(row => row.id)]);
  assert.equal(service.forExecution(link, entries => ({ since:1, messages:entries.slice(-1) })).length, 0,
    'a read_job cannot reattribute an earlier execution to the current turn');
});

test('Personal hides stale and ambiguous Work receipts before any file comparison', async t => {
  const f = await retained(t, 'base', 'user', 'candidate');
  const status = inspection(f);
  const link = { sessionId:'session-1', taskId:'task', ownerId:'owner', token:'live' };
  const item = status.messages[0];
  item.at = Date.now() + 100;
  item.entryId = item.id;
  item.callId = 'shell';
  const service = status.restart();
  const read = (since = 1) => service.forExecution(link, messages => ({ since, messages }));
  assert.equal(read().length, 1);
  const journal = join(f.recovery,'journal.json');
  const saved = readFileSync(journal);
  const record = JSON.parse(saved.toString());
  assert.deepEqual(read(record.startedAt + 1), []);
  const original = { ...item };
  for (const patch of [{ entryId:undefined }, { callId:undefined }, { priorWorkspace:true }, { running:true },
    { outcome:'unknown' }, { at:record.startedAt - 1 }, { tool:'other' }, { role:'assistant' },
    { projectChange:{ ...item.projectChange, status:'unknown' } },
    { projectChange:{ ...item.projectChange, status:'integrated', integratedVersion:'old' } },
    { projectChange:{ ...item.projectChange, totalChanges:2 } },
    { projectChange:{ ...item.projectChange, recoveryRecord:'0'.repeat(64) } },
    { projectChange:{ ...item.projectChange, recovery:join(f.directory,'another-session','change-fake') } },
  ]) {
    Object.assign(item,patch);
    assert.deepEqual(read(), []);
    for (const key of Object.keys(patch)) Reflect.deleteProperty(item, key);
    Object.assign(item, original);
  }
  status.messages.push({ ...item });
  assert.deepEqual(read(), []);
  status.messages.pop();
  assert.equal(read().length, 1);
  writeFileSync(journal, JSON.stringify({ ...record, worktree:{ kind:'plain', marks:[[join(f.directory,'elsewhere'),null]] } }));
  assert.deepEqual(read(), []);
  writeFileSync(journal, saved);
  mkdirSync(join(f.workspace,'.git'));
  assert.deepEqual(read(), []);
  rmSync(join(f.workspace,'.git'), { recursive:true });
  renameSync(f.workspace, f.workspace + '-original');
  mkdirSync(f.workspace);
  assert.deepEqual(read(), []);
});

async function disputedFile(t: TestContext) {
  const f = await retained(t, '原文\n', '我的改动\n', '候选\n');
  const h = inspection(f);
  const item = h.messages[0];
  Object.assign(item, { at: Date.now() + 1, entryId:item.id, callId:'run-1', outcome:'conflict', error:true });
  const link = { sessionId:'session-1', taskId:'task', ownerId:'owner', token:'live' };
  const read = (refs?: import('../src/pi/project-conflict').ConflictReference[]) =>
    h.restart().conflictsForExecution(link, messages => ({ since:1, messages }), refs);
  const open = () => {
    const [entry] = read();
    assert.ok(entry && 'compare' in entry);
    return entry;
  };
  return { ...f, ...h, open, read };
}

test('conflict card binds the actual UTF-8 versions, denies stale copies and protects occupied names', async t => {
  const f = await disputedFile(t);
  const first = f.open();
  assert.equal(first.compare.current.text,'我的改动\n');
  assert.equal(first.compare.candidate.text,'候选\n');
  assert.equal(first.compare.reason,'overlap');
  assert.deepEqual(first.compare.choices.map(c => c.id),['keep','copy','stop']);
  assert.ok(!JSON.stringify(first.compare).includes(f.directory));
  writeFileSync(f.file,'新的改动');
  assert.throws(() => first.resolve('keep'),/已变化/);
  const second = f.open();
  const candidate = join(f.recovery, 'draft', path);
  renameSync(candidate, candidate + '.previous');
  writeFileSync(candidate, '候选\n');
  assert.throws(() => second.resolve('copy'),/已变化/);
  const third = f.open();
  const occupied = join(f.workspace, third.compare.destination!);
  writeFileSync(occupied,'现有同名文件');
  assert.throws(() => third.resolve('copy'));
  assert.equal(readFileSync(occupied,'utf8'),'现有同名文件');
  const fourth = f.open();
  assert.notEqual(fourth.compare.destination, third.compare.destination);
  f.revoke();
  assert.throws(() => fourth.resolve('copy'));
  assert.equal(existsSync(join(f.workspace, fourth.compare.destination!)),false);
  assert.equal(readFileSync(f.file,'utf8'),'新的改动');
  assert.deepEqual(f.read(),[]);
});

for (const action of ['keep','copy','stop'] as const) test('conflict card and Work share a single receipt across reload · ' + action, async t => {
  const f = await disputedFile(t);
  const first = f.open(), other = f.open();
  const target = {sessionId:'session-1',messageId:'original',path};
  const work = f.restart();
  const review = work.handle({...target,op:'review'});
  assert.ok('revision' in review);
  const decision = first.resolve(action);
  assert.ok(decision.state === 'resolved' && decision.action === action);
  assert.equal(decision.path,action === 'copy' ? first.compare.destination : path);
  assert.equal(readFileSync(f.file,'utf8'),'我的改动\n');
  assert.equal(readFileSync(join(f.recovery, 'draft', path),'utf8'),'候选\n');
  assert.throws(() => other.resolve(action === 'copy' ? 'keep' : 'copy'));
  assert.throws(() => work.handle({...target,op:'apply',action:'save-copy',destination:'data/duplicate.txt',revision:review.revision}),/已使用/);
  assert.equal(existsSync(join(f.workspace,'data/duplicate.txt')),false);
  const file = join(f.workspace,first.compare.destination!);
  if (action === 'copy') {
    assert.equal(readFileSync(file,'utf8'),'候选\n');
    renameSync(file, file + '.moved');
  }
  assert.deepEqual(f.read(),[]);
  assert.deepEqual(f.read([first.ref]),[{ref:first.ref,answer:decision}]);
  assert.equal(existsSync(file),false);
});

test('conflict card recovers an interrupted copy as check-only, never a fresh destination', async t => {
  const f = await disputedFile(t);
  const entry = f.open();
  assert.equal(entry.resolve('copy').state,'resolved');
  const journal = join(reviewDirectory(f.recovery),'journal.json');
  const receipt = JSON.parse(readFileSync(journal,'utf8'));
  writeFileSync(journal, JSON.stringify({ ...receipt, status:'applying', appliedAt:undefined }));
  const uncertain = f.open();
  assert.equal(uncertain.compare.state, 'uncertain');
  assert.deepEqual(uncertain.compare.choices, []);
  assert.throws(() => uncertain.resolve('copy'));
  assert.equal(readFileSync(join(f.workspace,entry.compare.destination!),'utf8'),'候选\n');
  assert.equal(readdirSync(join(f.workspace,'data')).length,2);
  assert.equal(readFileSync(f.file,'utf8'),'我的改动\n');
});

test('conflict card excludes unknown, superseded, duplicate or unrelated input receipts', async t => {
  const f = await disputedFile(t);
  const message = f.messages[0];
  message.outcome = 'unknown';
  assert.deepEqual(f.read(),[]);
  message.outcome = 'conflict';
  f.messages.push({...message});
  assert.deepEqual(f.read(),[]);
  f.messages.pop();
  f.messages.push({id:'new',at:Date.now()+2,role:'tool',text:'',tool:'edit',file:path,applied:true});
  assert.deepEqual(f.read(),[]);
  f.messages.pop();
  const ref = f.open().ref;
  assert.deepEqual(f.read([{...ref, record:'f'.repeat(64)}]),[]);
});

test('older conflict archives keep manual review without creating a new pending decision',async t=>{
  const f = await disputedFile(t);
  const journal = join(f.recovery,'journal.json');
  const archived = JSON.parse(readFileSync(journal,'utf8'));
  delete archived.choiceVersion;
  const content = JSON.stringify(archived);
  writeFileSync(journal,content);
  f.binding.receipt.recoveryRecord = sha256(content);
  assert.deepEqual(f.read(),[]);
  for (const destination of ['data/manual.txt','data/manual-two.txt']) {
    const { revision } = reviewProjectCandidate(f.binding,path);
    applyProjectCandidate(f.binding, { path, action:'save-copy', destination, revision });
    assert.equal(readFileSync(join(f.workspace,destination),'utf8'),'候选\n');
  }
  assert.equal(readFileSync(f.file,'utf8'),'我的改动\n');
});
