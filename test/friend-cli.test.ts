import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { spawnPty } from '../src/pi/pty-loader.cjs';
import { databaseFile } from '../src/pi/profile-location';
import { cliFixture as fixture, entry } from './work-cli-fixture';

test('CLI reads stdin, uses the selected directory, then resumes remembered input by ID', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  fx.actions.push({ tool: 'read', args: { path: 'memo.txt' } }, 'LOCAL-READ-EVIDENCE', 'continued');
  const result = await fx.run(['exec', '--json', '--cwd', fx.workspace], '读取 memo.txt\n返回内容');
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  const first = JSON.parse(result.stdout);
  assert.equal(first.version, 1);
  assert.equal(first.status, 'completed');
  assert.equal(first.text, 'LOCAL-READ-EVIDENCE');
  assert.match(first.sessionId, /^[a-f0-9-]{36}$/);
  assert.match(JSON.stringify(fx.requests[1].messages), /LOCAL-READ-EVIDENCE/);
  const resumed = await fx.run(['exec', '--session', first.sessionId, '--', 'continue']);
  assert.equal(resumed.code, 0, `${resumed.stdout}\n${resumed.stderr}`);
  assert.equal(resumed.stdout, 'continued\n');
  assert.match(JSON.stringify(fx.requests[2].messages), /返回内容/);
  const wrongScope = await fx.run(['exec', '--json', '--session', first.sessionId, '--no-tools', 'continue']);
  assert.equal(wrongScope.code, 1);
  assert.match(JSON.parse(wrongScope.stdout).error, /permission scope/);
});

test('new CLI Work executes routine file writes and still distinguishes a provider failure', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  fx.actions.push({ tool: 'write', args: { path: 'result.txt', content: 'LOCAL-WRITE-EVIDENCE' } }, 'saved');
  const result = await fx.run(['exec', '-p', '--json', '--', 'write result.txt']);
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(JSON.parse(result.stdout).status, 'completed');
  assert.equal(readFileSync(join(fx.workspace, 'result.txt'), 'utf8'), 'LOCAL-WRITE-EVIDENCE');
  assert.equal(fx.requests.length, 2);
  fx.actions.push({ status: 403 });
  const failed = await fx.run(['--print', '--json', '--', 'test provider failure']);
  assert.equal(failed.code, 1, `${failed.stdout}\n${failed.stderr}`);
  assert.equal(JSON.parse(failed.stdout).status, 'failed');
  assert.doesNotMatch(failed.stdout + failed.stderr, /fixture-key/);
});

test('CLI honors a stored strict session and blocks noninteractive writes on resume', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  fx.actions.push('legacy session');
  const first = await fx.run(['exec', '--json', '--', 'start session']);
  assert.equal(first.code, 0, first.stderr);
  const { sessionId } = JSON.parse(first.stdout);
  const db = new DatabaseSync(databaseFile(join(fx.env.FRIEND_DATA_DIR, 'work-cli', sessionId)));
  try {
    db.exec("UPDATE sessions SET data=json_set(data, '$.permission', 'ask')");
  } finally {
    db.close();
  }
  fx.actions.push({ tool: 'write', args: { path: 'blocked.txt', content: 'unsafe if unapproved' } });
  const result = await fx.run(['exec', '-p', '--json', '--session', sessionId, '--', 'write blocked.txt']);
  assert.equal(result.code, 3, `${result.stdout}\n${result.stderr}`);
  const outcome = JSON.parse(result.stdout);
  assert.equal(outcome.status, 'blocked');
  assert.match(outcome.error, /Approval required/);
  assert.equal(existsSync(join(fx.workspace, 'blocked.txt')), false);
  assert.equal(fx.requests.length, 2);
});

test('restricted sessions expose only their declared scope and no project instructions', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  fx.actions.push('read-only', 'manual scope');
  const read = await fx.run(['exec', '--json', '--read-only', 'review file']);
  assert.equal(read.code, 0, `${read.stdout}\n${read.stderr}`);
  const tools = fx.requests[0].tools?.map(tool => tool.function.name).sort();
  assert.deepEqual(tools, ['grep', 'list', 'read', 'verify_deliverable']);
  const noTools = await fx.run(['exec', '--json', '--no-tools'], 'review provided context');
  assert.equal(noTools.code, 0, `${noTools.stdout}\n${noTools.stderr}`);
  assert.equal(fx.requests[1].tools?.length ?? 0, 0);
  assert.doesNotMatch(JSON.stringify(fx.requests.map(request => request.messages)), /PRIVATE-PROJECT-INSTRUCTIONS/);
});

test('SIGINT aborts a live turn and releases the persisted session lock', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  fx.actions.push({ hold: ready });
  const running = fx.start(['exec', '--json', '--no-tools', 'wait for interrupt']);
  await started;
  running.child.kill('SIGINT');
  const stopped = await running.result;
  assert.equal(stopped.code, 130, `${stopped.stdout}\n${stopped.stderr}`);
  const result = JSON.parse(stopped.stdout);
  assert.equal(result.status, 'interrupted');
  assert.ok(result.sessionId);
  fx.actions.push('recovered');
  const resumed = await fx.run(['exec', '--no-tools', '--session', result.sessionId, 'continue']);
  assert.equal(resumed.code, 0, `${resumed.stdout}\n${resumed.stderr}`);
  assert.equal(resumed.stdout, 'recovered\n');
});

test('interactive Work prints a reusable ID, holds the lock, asks once and exits via /exit',
  { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
    const fx = await fixture(t);
    fx.actions.push({ tool: 'ask_user', args: { question: 'Which size?', options: ['small', 'large'] } }, 'saved-choice', 'continued');
    const terminal = spawnPty(entry, [], { cwd: fx.workspace, env: fx.env, cols: 120, rows: 32 });
    let stopped = false;
    const closed = new Promise<number>(resolve => terminal.onExit(event => {
      stopped = true;
      resolve(event.exitCode);
    }));
    t.after(() => { if (!stopped) terminal.kill('SIGKILL'); });
    let screen = '';
    terminal.onData(chunk => { screen += chunk; });
    const waitFor = async (text: string) => {
      const until = Date.now() + 10_000;
      while (!screen.includes(text) && !stopped && Date.now() < until)
        await new Promise(resolve => setTimeout(resolve, 30));
      assert.ok(screen.includes(text), screen);
    };
    await waitFor('friend> ');
    const sessionId = /Friend Work · ([a-f0-9-]{36})/.exec(screen)?.[1];
    assert.ok(sessionId, screen);
    const busy = await fx.run(['exec', '--json', '--session', sessionId, '--', 'duplicate']);
    assert.equal(busy.code, 1, busy.stdout);
    assert.match(JSON.parse(busy.stdout).error, /already open/);
    assert.equal(fx.requests.length, 0);
    terminal.write('pick a size\n');
    await waitFor('blank cancels');
    terminal.write('2\n');
    await waitFor('saved-choice');
    terminal.write('/exit\n');
    const code = await closed;
    assert.equal(code, 0, screen);
    assert.equal(fx.requests.length, 2);
    const resumed = await fx.run(['exec', '--session', sessionId, '--', 'follow up']);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(resumed.stdout, 'continued\n');
    assert.match(JSON.stringify(fx.requests[2]?.messages), /saved-choice/);
  });

test('resume refuses a different endpoint, model, or project before sending any history', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  fx.actions.push('private reply');
  const first = await fx.run(['exec', '--json', '--no-tools', 'private question']);
  const { sessionId } = JSON.parse(first.stdout);
  assert.equal(first.code, 0, first.stdout);
  const args = ['exec', '--json', '--no-tools', '--session', sessionId, 'follow up'];
  for (const change of [{ FRIEND_BASE_URL: fx.env.FRIEND_BASE_URL + '/other' }, { FRIEND_MODEL: 'different' }]) {
    const denied = await fx.start(args, '', change).result;
    assert.equal(denied.code, 1, denied.stdout);
    assert.match(JSON.parse(denied.stdout).error, /original session model/);
  }
  const other = await fx.run([...args, '--cwd', fx.env.HOME]);
  assert.equal(other.code, 1);
  assert.match(JSON.parse(other.stdout).error, /same working directory/);
  assert.equal(fx.requests.length, 1);
});

test('hooks, text selection and tool restrictions are enforced at the CLI boundary', { timeout: 30_000 }, async t => {
  const fx = await fixture(t);
  const dir = join(fx.workspace, '.agents', 'skills', 'layout');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: layout\ndescription: Check mobile spacing\n---\nInspect $1 exactly.');
  writeFileSync(join(fx.workspace, 'rules.json'), JSON.stringify({
    name: 'team', version: 1, projectRoot: fx.workspace,
    hooks: [
      { name: 'hold', event: 'beforeRun', action: 'deny', inputContains: '发布', text: '请先完成手机端检查。' },
      { name: 'scope', event: 'beforeRun', action: 'addContext', text: 'Only mobile spacing.' },
      { name: 'note', event: 'afterRun', action: 'notice', status: 'success', text: 'Local only.' },
    ],
  }));
  const options = ['exec', '--read-only', '--plugin', './rules.json'];
  const denied = await fx.run([...options, '--', '发布报名页']);
  assert.equal(denied.code, 1);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /friend: \[Work hook team\/hold\] 已阻止运行。 请先完成手机端检查。/);
  assert.doesNotMatch(denied.stderr, /Local only/);
  const empty = await fx.run([...options, '--json']);
  assert.equal(empty.code, 1);
  assert.match(JSON.parse(empty.stdout).error, /nonempty prompt/);
  assert.equal(fx.requests.length, 0);
  fx.actions.push('done', 'plain input');
  const chosen = await fx.run([...options, '--json', '--extension', 'work/agents/skill/layout', '--', 'site.css']);
  assert.equal(chosen.code, 0, chosen.stdout + chosen.stderr);
  assert.equal(JSON.parse(chosen.stdout).text, 'done');
  assert.doesNotMatch(chosen.stdout, /Local only/);
  assert.match(chosen.stderr, /\[Work hook team\/note\] Local only\./);
  assert.match(JSON.stringify(fx.requests[0].messages), /Only mobile spacing\.[\s\S]*Inspect site\.css exactly\./);
  assert.deepEqual(fx.requests[0].tools?.map(tool => tool.function.name).sort(), ['grep', 'list', 'read', 'verify_deliverable']);
  const plain = await fx.run(['exec', '--read-only', '--', '发布报名页']);
  assert.equal(plain.code, 0, plain.stdout + plain.stderr);
  assert.equal(plain.stdout, 'plain input\n');
  assert.doesNotMatch(plain.stderr, /Work hook/);
  assert.doesNotMatch(JSON.stringify(fx.requests[1].messages), /Only mobile spacing|Inspect site/);
});

test('invalid UTF-8, conflicting flags, and noninteractive questions have distinct results', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  const invalid = await fx.start(['exec', '--json'], Buffer.from([0xfe])).result;
  assert.equal(invalid.code, 1);
  assert.match(JSON.parse(invalid.stdout).error, /UTF-8/);
  const conflict = await fx.run(['exec', '--no-tools', '--read-only', '--json', 'task']);
  assert.equal(conflict.code, 2);
  assert.equal(JSON.parse(conflict.stdout).sessionId, null);
  assert.equal(fx.requests.length, 0);
  fx.actions.push({ tool: 'ask_user', args: { question: 'Which report?' } }, 'picked');
  const blocked = await fx.run(['exec', '--json', 'ask first']);
  assert.equal(blocked.code, 3, blocked.stdout + blocked.stderr);
  const record = JSON.parse(blocked.stdout);
  assert.equal(record.status, 'blocked');
  assert.match(record.error, /User input required/);
  const continued = await fx.run(['exec', '--session', record.sessionId, 'use the summary']);
  assert.equal(continued.code, 0, continued.stderr);
  assert.equal(continued.stdout, 'picked\n');
  assert.match(JSON.stringify(fx.requests[1].messages), /ask first/);
});

test('exec selects a command or a role for one turn without loading unrelated project declarations', { timeout: 25_000 }, async t => {
  const fx = await fixture(t);
  mkdirSync(join(fx.workspace, '.claude/commands'), { recursive: true });
  mkdirSync(join(fx.workspace, '.codex/agents'), { recursive: true });
  writeFileSync(join(fx.workspace, '.claude/commands/check.md'), 'CHECK ONLY $1');
  writeFileSync(join(fx.workspace, '.codex/agents/audit.toml'), 'developer_instructions = "ROLE REVIEW"');
  writeFileSync(join(fx.workspace, '.claude/settings.json'), JSON.stringify({
    hooks: { PreToolUse: [{ command: 'touch unapproved-hook' }] },
  }));
  fx.actions.push('command done', 'role done');
  for (const id of ['work/claude/command/check', 'work/codex/role/audit']) {
    const selected = await fx.run(['exec', '--read-only', '--extension', id, '--', 'site.css']);
    assert.equal(selected.code, 0, selected.stderr);
  }
  const first = JSON.stringify(fx.requests[0].messages);
  const second = JSON.stringify(fx.requests[1].messages);
  assert.match(first, /CHECK ONLY site\.css/);
  assert.doesNotMatch(first, /ROLE REVIEW/);
  assert.match(second, /ROLE REVIEW[\s\S]*site\.css/);
  assert.doesNotMatch(second, /CHECK ONLY/);
  assert.doesNotMatch(first + second, /unapproved-hook/);
  assert.equal(existsSync(join(fx.workspace, 'unapproved-hook')), false);
});
