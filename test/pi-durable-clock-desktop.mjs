// C06. Hidden Electron + the unmodified app + loopback HTTP. No system schedule, clock or sleep controls.
// FRIEND_PI_TEST_OUTPUT="$(mktemp -d)" node test/pi-durable-clock-desktop.mjs [--binding ABSOLUTE_JSON | --candidate ABSOLUTE_EXE] [--case selective] [--observe]
// --observe retains unmet expectations as GAP. Setup, capture or instrumentation errors always fail.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { eventually, fixture, isolatedApp, model, repo, textOf, userTexts } from './pi-desktop-fixture.mjs';

const { values } = parseArgs({
  options: {
    binding: { type: 'string' },
    candidate: { type: 'string' },
    case: { type: 'string', multiple: true },
    observe: { type: 'boolean' },
  },
});
const available = ['normal', 'selective', 'batch', 'cancel', 'resume', 'catchup'];
const cases = values.case ?? available;
assert.ok(cases.length && cases.every((key) => available.includes(key)) && new Set(cases).size === cases.length);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hashFile = (path) => sha(readFileSync(path));
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const binding = values.binding && json(resolve(values.binding));
const exe = values.candidate ?? binding?.executable ?? process.env.FRIEND_TEST_CANDIDATE;
delete process.env.FRIEND_TEST_CANDIDATE;
assert.ok(process.env.FRIEND_PI_TEST_OUTPUT, '请指定独立证据目录');
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT, 'durable-clock');
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const manifestFile = join(dist, 'build-info.json'),
  build = json(manifestFile);
assert.equal(hashFile(join(repo, 'package-lock.json')), build.lockSha256);
for (const [name, hash] of Object.entries(build.files)) assert.equal(hashFile(join(dist, name)), hash, name);
if (exe) {
  assert.ok(isAbsolute(exe) && realpathSync(exe) === exe && !exe.startsWith('/Applications/'));
  assert.match(basename(exe), /^Friend-Pi-[A-Za-z0-9-]+$/);
  assert.equal(build.productName, basename(exe));
  const app = resolve(dirname(exe), '../..');
  assert.equal(basename(app), build.productName + '.app');
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', app], { stdio: 'pipe' });
  const bundleId = execFileSync(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleIdentifier', 'raw', join(app, 'Contents/Info.plist')],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(bundleId, build.bundleId);
  // Name, binary and profile are checked a second time by isolatedApp.launch.
  if (binding) {
    assert.equal(binding.executable, exe);
    assert.equal(binding.application, app);
    assert.equal(binding.manifestSha256, hashFile(manifestFile));
    assert.equal(binding.exactSource, build.sourceSha256);
    assert.equal(binding.commit, build.commit);
    assert.equal(build.dirty, false);
  }
}
mkdirSync(dirname(output), { recursive: true });
mkdirSync(output);
const identity = {
  app: build.productName,
  bundleId: build.bundleId,
  commit: build.commit,
  dirty: build.dirty,
  source: build.sourceSha256,
  lock: build.lockSha256,
  manifest: hashFile(manifestFile),
  binding: binding ? hashFile(values.binding) : undefined,
  script: hashFile(import.meta.filename),
  fixture: hashFile(join(repo, 'test/pi-desktop-fixture.mjs')),
  packaged: !!exe,
  hidden: true,
  model,
  backend: 'loopback',
  clock: 'system-unmodified',
  cases,
  observed: !!values.observe,
};
write(join(output, 'identity.json'), identity);
const goal = (label) => 'C06_' + label;
const answer = (label) => '完成 ' + label;
const tokenHash = (value) => (value ? sha(String(value)).slice(0, 16) : undefined);
const isActive = (s) => ['running', 'starting', 'waiting'].includes(s.status);
const count = (list, test) => list.filter(test).length;

// Read the argument when the actual button reaches the isolated preload. A short-lived CDP
// breakpoint observes this call without replacing any renderer, preload or main-process method.
// No packet is modified. In particular no user confirmation token is synthesized or exported.
async function observeClick(page, click, predicate) {
  const session = await page.context().newCDPSession(page);
  const targets = [],
    matches = [],
    problems = [];
  let breakpointId;
  session.on('Debugger.scriptParsed', (row) => {
    if (row.url.endsWith('/preload.cjs')) targets.push(row.scriptId);
  });
  session.on('Debugger.paused', async (event) => {
    try {
      if (!event.hitBreakpoints?.includes(breakpointId)) return;
      const info = await session.send('Debugger.evaluateOnCallFrame', {
        callFrameId: event.callFrames[0].callFrameId,
        expression: 'action',
        returnByValue: true,
        throwOnSideEffect: true,
      });
      const action = info.result.value;
      if (predicate(action)) matches.push(action);
    } catch (error) {
      problems.push(error.name);
    } finally {
      await session.send('Debugger.resume').catch(() => {});
    }
  });
  try {
    await session.send('Debugger.enable');
    let location;
    for (const scriptId of targets) {
      const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId });
      const lines = scriptSource.split('\n');
      const lineNumber = lines.findIndex((line) => line.includes('act: (action) => invoke("act", action)'));
      if (lineNumber < 0) continue;
      location = { scriptId, lineNumber, columnNumber: lines[lineNumber].indexOf('invoke("act"') };
      break;
    }
    assert.ok(location, '无法只读捕获当前 preload 的真实 act 参数');
    ({ breakpointId } = await session.send('Debugger.setBreakpoint', { location }));
    await click();
    await eventually(() => matches.length || problems.length, '界面点击未到达指定主进程操作', 5000);
    assert.equal(problems.length, 0);
    assert.equal(matches.length, 1);
    return matches[0];
  } finally {
    if (breakpointId) await session.send('Debugger.removeBreakpoint', { breakpointId }).catch(() => {});
    await session.send('Debugger.disable').catch(() => {});
    await session.detach().catch(() => {});
  }
}

function disk(client, id) {
  const root = client.data;
  const db = new DatabaseSync(join(root, 'friend-pi.sqlite'), { readOnly: true, timeout: 3000 });
  try {
    db.exec('BEGIN');
    const s = JSON.parse(db.prepare('SELECT data FROM sessions WHERE id=?').get(id).data);
    const handoffs = db
      .prepare(
        'SELECT request_id, revision, operation_id, phase, entry_id FROM pi_input_handoffs WHERE sid=? ORDER BY rowid',
      )
      .all(id);
    const runs = db
      .prepare('SELECT id, scheduled_at, started_at, kind, status FROM pi_schedule_runs WHERE task_id=? ORDER BY rowid')
      .all('chat:' + id);
    const misses = db
      .prepare(
        'SELECT id, scheduled_at, count, reason, covered_by, resolved_at FROM pi_schedule_misses WHERE task_id=? ORDER BY rowid',
      )
      .all('chat:' + id);
    const users = [],
      successes = [],
      resumes = [];
    if (s.file && existsSync(s.file)) {
      assert.ok(realpathSync(s.file).startsWith(join(root, 'pi-sessions', id) + '/'), '会话必须在本次隔离目录中');
      const records = readFileSync(s.file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(records[0].id, s.piSessionId);
      for (const row of records) {
        if (row.message?.role === 'user') {
          const stamp = row.message.forestInput;
          const match = handoffs.find(
            (r) =>
              r.request_id === stamp?.requestId &&
              r.operation_id === stamp?.operationId &&
              r.revision === stamp?.revision,
          );
          assert.ok(
            match && stamp.sid === id && stamp.piSessionId === s.piSessionId && stamp.parentId === row.parentId,
          );
          assert.equal(match.entry_id, row.id, 'Pi 与 SQLite 的收件条目不符');
          const label = textOf(row.message).match(/^C06_([A-Z][0-9])$/)?.[1];
          assert.ok(label);
          users.push({ entry: row.id, request: stamp.requestId, label });
        }
        if (row.message?.role === 'assistant' && row.message.stopReason === 'stop') successes.push(row.id);
        if (row.customType === 'friend_quota_resume') resumes.push(row.id);
      }
    }
    db.exec('COMMIT');
    return {
      session: id,
      piSession: s.piSessionId,
      status: s.status,
      quota: s.quota?.state,
      queuedAt: s.quota?.queuedAt,
      resetAt: s.quota?.resetAt,
      entry: s.quotaScope?.entryId,
      handoffs,
      users,
      successes,
      resumes,
      runs,
      misses,
    };
  } finally {
    db.close();
  }
}

async function scenario(key) {
  const dir = join(output, key);
  mkdirSync(dir);
  let app,
    page,
    client,
    boot = 0,
    phase = 'initial',
    stage = 'start';
  const trace = [],
    labels = new Map(),
    ids = new Map(),
    http = [],
    errors = [],
    gaps = [],
    states = [],
    shots = [],
    launches = [];
  const mark = (event, fields = {}) => {
    const row = { event, at: Date.now(), boot, phase, ...fields };
    trace.push(row);
    appendFileSync(join(dir, 'timeline.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
  };
  const expect = (ok, why) => {
    if (!ok) gaps.push(why);
  };
  const proof = { key, status: 'NOT_RUN', states, shots, launches, gaps, errors };
  const server = await fixture((body) => {
    const texts = userTexts(body);
    const label = texts.map((text) => text.match(/^C06_([A-Z][0-9])$/)?.[1]).findLast((tag) => labels.has(tag));
    assert.ok(label, '只接受登记过的本地合成输入');
    const policy = labels.get(label),
      limited = policy.limit;
    const copies = count(texts, (text) => text === goal(label));
    // Earlier successful recoveries may still be visible to the provider. Classify this turn only.
    const index = body.messages.findLastIndex((m) => m.role === 'user' && textOf(m) === goal(label));
    assert.ok(index >= 0);
    const record = {
      n: http.length + 1,
      at: Date.now(),
      boot,
      phase,
      label,
      status: limited ? 429 : 200,
      copies,
      continuation: JSON.stringify(body.messages.slice(index + 1)).includes('模型请求被限流后恢复'),
      bodySha256: sha(JSON.stringify(body)),
    };
    http.push(record);
    mark('http', record);
    if (limited)
      return { httpError: 429, headers: { 'retry-after': String(policy.seconds) }, message: 'Too Many Requests' };
    return answer(label);
  });
  const until = (read, description, ms = 30000) =>
    eventually(
      async () => {
        assert.equal(server.errors.length, 0, server.errors[0]);
        assert.equal(errors.length, 0, errors[0]);
        return read();
      },
      description,
      ms,
    );
  const ok = (label) => count(http, (row) => row.label === label && row.status === 200);
  const good = () => count(http, (row) => row.status === 200);
  const view = (id) => page.evaluate((sid) => window.friendPi.view(sid), id);
  const snap = () => page.evaluate(() => window.friendPi.snapshot());
  const act = (action) => page.evaluate((packet) => window.friendPi.act(packet), action);
  const btn = (name, scope = page) =>
    scope.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const area = () => page.locator('.pi-chat-area:not(.pi-side-chat)').filter({ visible: true }).first();
  const composer = () => area().getByRole('textbox', { name: '输入消息', exact: true });
  const status = () => area().locator('.pi-quota-status');
  const inbox = () => page.locator('.pi-quota-inbox').filter({ visible: true }).first();
  async function shot(name) {
    const image = name + '.png';
    await page.screenshot({ path: join(dir, image), animations: 'disabled', scale: 'css' });
    shots.push(image);
  }
  async function launch() {
    ({ app, page } = await client.launch());
    const info = await app.evaluate(({ app, BrowserWindow }) => ({
      pid: process.pid,
      profile: app.getPath('userData'),
      isolated: process.env.FRIEND_ISOLATED_TEST === '1',
      hidden:
        process.argv.includes('--friend-hidden-test') && BrowserWindow.getAllWindows().every((w) => !w.isVisible()),
      version: process.versions.electron,
    }));
    assert.equal(info.profile, client.data);
    assert.equal(info.isolated, true);
    assert.equal(info.hidden, true);
    assert.equal(info.pid, app.process().pid);
    assert.ok(!launches.some((prev) => prev.pid === info.pid));
    info.profile = sha(info.profile);
    launches.push(info);
    mark('launch', info);
    page.on('pageerror', (error) => errors.push(error.name));
    await page.setViewportSize({ width: 1240, height: 900 });
    await composer().waitFor();
    assert.notEqual((await snap()).settings.desktop?.autoResumeQuota, false);
  }
  async function close(mode = 'normal') {
    const child = app.process();
    assert.equal(child.pid, launches.at(-1).pid);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const exited = once(child, 'exit');
    if (mode === 'kill') assert.equal(child.kill('SIGKILL'), true);
    await client.closeWindow().catch((error) => {
      if (mode !== 'kill' || !/closed|disconnected/i.test(error.message)) throw error;
    });
    const [code, signal] = await exited;
    mark('exit', { pid: child.pid, mode, code, signal });
    if (mode === 'kill') assert.equal(signal, 'SIGKILL');
    else assert.equal(code, 0);
  }
  async function reopen(mode = 'normal', past) {
    stage = 'reopen';
    await close(mode);
    if (past) {
      assert.ok(Date.now() < past, '应用未在本次计划到点前退出');
      await delay(Math.max(0, past - Date.now()) + 300);
    }
    boot++;
    phase = 'startup-' + boot;
    await launch();
  }
  async function select(id) {
    const row = page.locator('.pi-session-row[data-session-id="' + id + '"] > button').first();
    await row.click();
    await until(async () => (await area().getAttribute('data-visible-session')) === id, '未切回原会话');
    await composer().waitFor();
  }
  async function create(name) {
    const { id } = await act({ type: 'new', title: '额度对照 ' + name });
    assert.ok(id);
    ids.set(name, id);
    await select(id);
    return id;
  }
  async function snapshot(name) {
    stage = name;
    const sessions = {};
    for (const [alias, id] of ids) {
      const v = await view(id),
        raw = disk(client, id);
      assert.equal(raw.quota, v.session.quota?.state);
      assert.equal(raw.resetAt, v.session.quota?.resetAt);
      const visibleUsers = v.messages.filter((m) => m.role === 'user').map((m) => m.text);
      assert.deepEqual(
        visibleUsers.map((text) => text.match(/^C06_([A-Z][0-9])$/)?.[1]),
        raw.users.map((user) => user.label),
      );
      assert.equal(raw.users.length, new Set(raw.users.map((user) => user.label)).size);
      assert.equal(raw.users.length, raw.handoffs.length);
      if (raw.entry) assert.ok(raw.users.some((user) => user.entry === raw.entry));
      sessions[alias] = {
        ...raw,
        tokenHash: tokenHash(v.session.quota?.token),
        visibleUsers: visibleUsers.length,
        visibleReplies: v.messages
          .filter((m) => m.role === 'assistant' && m.text.startsWith('完成 '))
          .map((m) => m.text.slice(3)),
      };
    }
    const record = { name, at: Date.now(), phase, boot, requests: http.length, successful: good(), sessions };
    states.push(record);
    write(join(dir, name + '.json'), record);
    mark('snapshot', { name, requests: http.length, successful: good() });
    await shot(name);
    return sessions;
  }

  async function send(id, label, seconds) {
    phase = 'limit-' + label;
    stage = phase;
    assert.ok(!labels.has(label));
    labels.set(label, { id, limit: true, seconds });
    await select(id);
    await composer().fill(goal(label));
    await composer().press('Enter');
    await until(async () => !(await composer().inputValue()), '输入框没有提交 ' + label);
  }
  async function quota(id, state) {
    return until(
      async () => {
        const q = (await view(id)).session.quota;
        return q?.state === state && q;
      },
      '未进入额度状态 ' + state,
      45000,
    );
  }
  async function limited(id, label) {
    const q = await quota(id, 'waiting');
    assert.ok(http.some((row) => row.label === label && row.status === 429));
    assert.ok(q.resetAt > Date.now(), '429 不再指向未来');
    labels.get(label).limit = false;
    mark('limit-stored', { label, resetAt: q.resetAt, queuedAt: q.queuedAt });
    return q;
  }
  async function done(id, label) {
    await until(async () => {
      const v = await view(id);
      return (
        v.session.status === 'idle' &&
        !v.session.quota &&
        v.messages.some((m) => m.role === 'assistant' && m.text === answer(label))
      );
    }, '未收到完成记录 ' + label);
    assert.equal(ok(label), 1);
  }
  async function silence(ms) {
    const start = http.length;
    await delay(ms);
    assert.equal(http.length, start, '未经本人操作产生了额外模型请求');
  }
  async function due(resetAt, extra = 0) {
    await silence(Math.max(0, resetAt - Date.now()) + extra + 120);
    assert.ok(Date.now() >= resetAt);
  }
  async function openInbox(number) {
    const trigger = inbox().locator('.pi-quota-inbox-trigger');
    await inbox()
      .getByText(number + ' 个会话待确认继续', { exact: true })
      .waitFor();
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
    await inbox().locator('.pi-quota-inbox-panel').waitFor();
  }
  const confirmRow = (id) =>
    inbox()
      .locator('.pi-quota-item[data-session-id="' + id + '"]')
      .getByRole('button', { name: /^确认继续：/ });
  async function capture(name, button, type, op, targets) {
    stage = name;
    phase = name;
    const packet = await observeClick(
      page,
      () => button.click(),
      (a) => a?.type === type && (!op || a?.op === op),
    );
    const serialized = JSON.stringify(packet);
    assert.ok(
      targets.every((id) => serialized.includes(id)),
      '捕获的确认包与界面选择不匹配',
    );
    mark('ui-packet', { name, type, op, targets, fields: Object.keys(packet).sort(), digest: sha(serialized) });
    return Object.freeze({ name, serialized });
  }
  async function replay(name, saved) {
    stage = name;
    phase = name;
    let outcome = 'accepted',
      errorHash;
    const before = http.length;
    try {
      await act(JSON.parse(saved.serialized));
    } catch (error) {
      outcome = 'rejected';
      errorHash = sha(error.message);
    }
    mark('replay', {
      name,
      source: saved.name,
      digest: sha(saved.serialized),
      outcome,
      errorHash,
      requestsBefore: before,
    });
    return outcome;
  }
  async function cancelFresh(id) {
    await select(id);
    await btn('取消自动继续', status()).click();
    await until(async () => !(await view(id)).session.quota, '当次取消没有生效');
  }
  async function confirmations(batch) {
    const a = await create('A'),
      b = await create('B');
    await send(a, 'A1', 9);
    await send(b, 'B1', batch ? 30 : 9);
    phase = 'two-limits';
    const [qa, qb] = await Promise.all([limited(a, 'A1'), limited(b, 'B1')]);
    const initial = await snapshot('01-two-waiting');
    assert.equal(good(), 0);
    const requests = http.length;
    await reopen('kill');
    const [ca, cb] = await Promise.all([quota(a, 'confirm'), quota(b, 'confirm')]);
    assert.equal(ca.resetAt, qa.resetAt);
    assert.equal(cb.resetAt, qb.resetAt);
    await openInbox(2);
    await due(batch ? qa.resetAt : Math.max(qa.resetAt, qb.resetAt), batch ? 100 : 5200);
    const first = await snapshot('02-no-confirmation');
    assert.equal(first.A.entry, initial.A.entry);
    assert.equal(first.B.entry, initial.B.entry);
    assert.equal(http.length, requests, '两项未确认就发起模型请求');
    const packet = await capture(
      'ui-first',
      batch ? btn('全部确认（2）', inbox()) : confirmRow(a),
      'quotaConfirm',
      undefined,
      batch ? [a, b] : [a],
    );
    if (!batch) assert.ok(!packet.serialized.includes(b));
    await done(a, 'A1');
    const fixed = await snapshot('03-accepted-first');
    assert.equal(fixed.B.quota, batch ? 'waiting' : 'confirm');
    assert.equal(fixed.B.entry, initial.B.entry);
    assert.equal(fixed.B.resetAt, qb.resetAt);
    assert.equal(ok('B1'), 0);
    assert.ok(http.find((row) => row.label === 'A1' && row.status === 200).at >= qa.resetAt - 100);
    if (key === 'normal') {
      // A real single selection followed by a complete restart, without any replay injection.
      // The remaining entry must stay in confirmation even when it is the only wait on startup.
      await reopen();
      await quota(b, 'confirm');
      await openInbox(1);
      await silence(5400);
      const pending = await snapshot('04-second-launch');
      assert.equal(pending.B.entry, initial.B.entry);
      assert.equal(pending.B.resetAt, qb.resetAt);
      assert.equal(ok('A1'), 1);
      assert.equal(ok('B1'), 0);
      await capture('ui-current-B1', confirmRow(b), 'quotaConfirm', undefined, [b]);
      await done(b, 'B1');
      await silence(5300);
      const end = await snapshot('05-current-confirmed');
      assert.deepEqual(end.A.visibleReplies, ['A1']);
      assert.deepEqual(end.B.visibleReplies, ['B1']);
      assert.equal(end.A.resumes.length, 1);
      assert.equal(end.B.resumes.length, 1);
      assert.equal(end.A.visibleUsers, 1);
      assert.equal(end.B.visibleUsers, 1);
      assert.equal(ok('A1'), 1);
      assert.equal(ok('B1'), 1);
      return;
    }
    const duplicate = await replay('replay-after-use', packet);
    await silence(500);
    const intact = await snapshot('04-old-already-used');
    assert.equal(intact.B.entry, initial.B.entry);
    assert.equal(intact.B.quota, fixed.B.quota);
    assert.equal(ok('A1'), 1);
    assert.equal(ok('B1'), 0);
    await send(a, 'A2', 8);
    const replacement = await limited(a, 'A2');
    const before = await snapshot('05-new-wait');
    assert.notEqual(before.A.entry, initial.A.entry);
    assert.equal(before.B.entry, initial.B.entry);
    if (batch) assert.ok(Date.now() < qb.resetAt, '先到期的正控未保留另一条等待');
    await reopen();
    await Promise.all([quota(a, 'confirm'), quota(b, 'confirm')]);
    await openInbox(2);
    await due(Math.max(replacement.resetAt, qb.resetAt), 300);
    const current = await snapshot('06-new-confirmation');
    assert.equal(current.A.entry, before.A.entry);
    assert.equal(current.B.entry, initial.B.entry);
    assert.equal(ok('A2') + ok('B1'), 0);
    const outcome = await replay('replay-old-confirmation', packet);
    const observed = await snapshot('07-after-replay');
    await delay(batch ? 11800 : 6600);
    await until(
      async () => !(await Promise.all([view(a), view(b)])).some((v) => isActive(v.session)),
      '旧包到达后模型未稳定',
    );
    const after = await snapshot('08-replay-settled');
    proof.replay = {
      packet: sha(packet.serialized),
      outcome,
      duplicate,
      initialA: initial.A.entry,
      currentA: current.A.entry,
      unchangedB: initial.B.entry,
      aAfter: observed.A.quota ?? null,
      bAfter: observed.B.quota ?? null,
      startsA1: ok('A1') - 1,
      startsA2: ok('A2'),
      startsB1: ok('B1'),
    };
    expect(outcome === 'rejected', '旧确认包仍被新等待接受');
    expect(
      ok('A2') === 0 && after.A.quota === 'confirm' && after.A.entry === current.A.entry,
      '同一会话的新 Pi 条目被旧确认启动或改写',
    );
    expect(
      ok('B1') === 0 && after.B.quota === 'confirm' && after.B.entry === current.B.entry,
      '另一条等待被旧确认启动或改写',
    );
    expect(ok('A1') === 1, '旧条目重复执行');
    // A valid click on the current packet distinguishes safe rejection from a disabled queue.
    for (const [id, label] of [
      [b, 'B1'],
      [a, 'A2'],
    ]) {
      if (ok(label)) continue;
      const q = (await view(id)).session.quota;
      assert.equal(q?.state, 'confirm');
      const n = (await snap()).sessions.filter((s) => s.quota?.state === 'confirm').length;
      await openInbox(n);
      await capture('ui-current-' + label, confirmRow(id), 'quotaConfirm', undefined, [id]);
      await done(id, label);
    }
    const last = await snapshot('09-current-confirmed');
    assert.equal(ok('A1'), 1);
    assert.equal(ok('A2'), 1);
    assert.equal(ok('B1'), 1);
    assert.equal(last.A.visibleUsers, 2);
    assert.equal(last.B.visibleUsers, 1);
    assert.deepEqual(last.A.visibleReplies, ['A1', 'A2']);
    assert.deepEqual(last.B.visibleReplies, ['B1']);
    assert.equal(last.A.resumes.length, 2);
    assert.equal(last.B.resumes.length, 1);
  }

  async function direct(op) {
    const a = await create('A');
    await send(a, 'A1', 120);
    await limited(a, 'A1');
    const first = await snapshot('01-wait');
    if (op === 'resume') await btn('提前尝试', status()).click();
    const packet = await capture(
      'ui-' + op,
      btn(op === 'resume' ? '确认立即继续' : '取消自动继续', status()),
      'quota',
      op,
      [a],
    );
    if (op === 'resume') await done(a, 'A1');
    else await until(async () => !(await view(a)).session.quota, '取消尚未完成');
    await snapshot('02-ui-result');
    const unused = await replay('replay-without-wait', packet);
    await silence(550);
    assert.equal(ok('A1'), op === 'resume' ? 1 : 0);
    await send(a, 'A2', 120);
    const replacement = await limited(a, 'A2');
    const current = await snapshot('03-replacement');
    assert.notEqual(current.A.entry, first.A.entry);
    assert.ok(Date.now() < replacement.resetAt);
    const outcome = await replay('replay-old-' + op, packet);
    await delay(1800);
    await until(async () => !isActive((await view(a)).session), '旧操作触发的执行尚未结束');
    const after = await snapshot('04-after-replay');
    assert.ok(Date.now() < replacement.resetAt);
    const hit = http.find((row) => row.label === 'A2' && row.status === 200);
    proof.replay = {
      packet: sha(packet.serialized),
      outcome,
      unused,
      initial: first.A.entry,
      current: current.A.entry,
      state: after.A.quota ?? null,
      resetAt: replacement.resetAt,
      starts: ok('A2'),
      earlyMs: hit ? replacement.resetAt - hit.at : undefined,
    };
    expect(outcome === 'rejected', '旧操作仍被接受');
    expect(ok('A2') === 0, '旧立即继续操作在到期前恢复了新等待');
    expect(after.A.entry === current.A.entry && after.A.quota === 'waiting', '旧操作移除了另一条等待');
    if (after.A.quota) {
      phase = 'fresh-cancel';
      await cancelFresh(a);
    }
    for (let n = 1; n <= 2; n++) {
      await reopen(n === 1 ? 'kill' : 'normal');
      await silence(n === 1 ? 1200 : 5300);
      const check = await snapshot('0' + (4 + n) + '-restart');
      assert.equal(check.A.quota, undefined);
      assert.equal(check.A.visibleUsers, 2);
      assert.equal(ok('A2'), proof.replay.starts);
    }
  }

  async function catchup() {
    const a = await create('A');
    const missed = async (label) => {
      phase = 'schedule-' + label;
      labels.set(label, { id: a, limit: false });
      // An app-only one-shot chat schedule. The real system clock runs normally while Electron is closed.
      const at = Date.now() + 2600;
      await act({
        type: 'chatSchedule',
        id: a,
        op: 'save',
        config: { prompt: goal(label), rule: { kind: 'once', at } },
      });
      mark('schedule-saved', { atDue: at, label });
      await reopen('normal', at);
      await until(
        async () => (await snap()).chatSchedules.find((s) => s.sessionId === a)?.missedCount === 1,
        '启动未产生一项待补跑',
      );
      await select(a);
      await page.locator('.pi-session-row.is-active > button').first().click({ button: 'right' });
      await page.locator('.pi-row-popover').getByRole('button', { name: '设置定时任务', exact: true }).click();
      await btn('补跑一次').waitFor();
      const saved = await snapshot('missed-' + label);
      const misses = saved.A.misses.filter((m) => m.resolved_at === null);
      assert.equal(misses.length, 1);
      assert.equal(misses[0].reason, 'startup');
      assert.equal(misses[0].scheduled_at, at);
      assert.equal(ok(label), 0);
      return misses[0].id;
    };
    const first = await missed('S1');
    const packet = await capture('ui-catchup', btn('补跑一次'), 'chatSchedule', 'catchUp', [a]);
    await done(a, 'S1');
    const goodRun = await snapshot('first-catchup');
    assert.equal(goodRun.A.runs.length, 1);
    assert.ok(goodRun.A.misses.find((m) => m.id === first).resolved_at);
    const duplicate = await replay('catchup-after-use', packet);
    assert.equal(duplicate, 'rejected');
    const next = await missed('S2');
    assert.notEqual(next, first);
    const outcome = await replay('replay-old-catchup', packet);
    await delay(2500);
    await until(async () => !isActive((await view(a)).session), '补跑未稳定');
    const after = await snapshot('old-catchup-result');
    const remains = after.A.misses.filter((m) => m.resolved_at === null);
    proof.replay = {
      packet: sha(packet.serialized),
      outcome,
      firstMiss: first,
      nextMiss: next,
      duplicate,
      replacementStarts: ok('S2'),
      unresolved: remains.length,
      originalStarts: ok('S1'),
    };
    expect(outcome === 'rejected', '旧补跑批准仍能提交');
    expect(ok('S2') === 0 && remains.length === 1 && remains[0].id === next, '旧批准消费了新的错过记录');
    if (!ok('S2')) {
      await capture('current-catchup', btn('补跑一次'), 'chatSchedule', 'catchUp', [a]);
      await done(a, 'S2');
    }
    await silence(5300);
    const end = await snapshot('final');
    assert.equal(ok('S1'), 1);
    assert.equal(ok('S2'), 1);
    assert.equal(end.A.runs.length, 2);
    assert.deepEqual(
      end.A.runs.map((run) => run.status),
      ['success', 'success'],
    );
    assert.equal(end.A.misses.filter((m) => m.resolved_at == null).length, 0);
    assert.equal(end.A.visibleUsers, 2);
    assert.deepEqual(end.A.visibleReplies, ['S1', 'S2']);
    assert.equal(end.A.resumes.length, 0);
    assert.deepEqual(
      end.A.users.map((u) => u.request),
      end.A.runs.map((r) => r.id),
    );
  }

  try {
    client = await isolatedApp(server, exe, { hidden: true });
    const sentinel = join(client.workspace, 'fixture.txt');
    const untouched = () => ({
      sha256: hashFile(sentinel),
      ino: String(statSync(sentinel, { bigint: true }).ino),
      mtime: String(statSync(sentinel, { bigint: true }).mtimeNs),
    });
    proof.sentinel = untouched();
    await launch();
    if (key === 'normal' || key === 'selective' || key === 'batch') await confirmations(key === 'batch');
    else if (key === 'catchup') await catchup();
    else await direct(key);
    await close();
    assert.deepEqual(untouched(), proof.sentinel);
    assert.equal(launches.length, 3);
    assert.equal(new Set(launches.map((l) => l.profile)).size, 1);
    assert.ok(
      http.every((row) => row.copies === 1),
      '模型端原输入丢失或重复',
    );
    if (key !== 'catchup')
      assert.ok(
        http.every((row) => row.continuation === (row.status === 200)),
        '仅本轮额度续接应带恢复上下文',
      );
    assert.equal(server.requests.length, http.length);
    assert.ok(
      server.requests.every((req) => req.finishedAt && !req.abortedAt),
      '模型端响应未完整送达',
    );
    assert.equal(server.blocked.length, 0);
    assert.equal(server.errors.length, 0);
    assert.equal(errors.length, 0);
    proof.status = gaps.length ? 'GAP' : 'PASS';
  } catch (error) {
    proof.status = 'ERROR';
    proof.failedAt = stage;
    errors.push(
      String(error.message ?? error)
        .split('\n')[0]
        .replace(/\/(?:Users|private|var)\/\S+/g, '<local>')
        .slice(0, 200),
    );
    if (page && !page.isClosed()) await shot('failure').catch(() => {});
  } finally {
    try {
      await client?.close();
    } finally {
      await server.close();
    }
    errors.push(...server.errors.map((error) => sha(String(error))));
    if (errors.length) proof.status = 'ERROR';
    proof.counts = {
      http: http.length,
      limited: count(http, (r) => r.status === 429),
      success: good(),
      blocked: server.blocked.length,
      auxiliary: server.titles.length + server.suggestions.length + server.reviews.length + server.visualReviews.length,
      replaySuccesses: count(http, (r) => r.phase.startsWith('replay-') && r.status === 200),
      confirmedSuccesses: count(
        http,
        (r) => (r.phase.startsWith('ui-') || r.phase === 'current-catchup') && r.status === 200,
      ),
      originalCopies: http.map((row) => row.copies),
      preloadCaptures: count(trace, (r) => r.event === 'ui-packet'),
      replays: count(trace, (r) => r.event === 'replay'),
    };
    write(join(dir, 'http.json'), http);
    write(join(dir, 'result.json'), proof);
    console.log(
      JSON.stringify({ key, status: proof.status, stage, counts: proof.counts, replay: proof.replay, gaps, errors }),
    );
  }
  return { key, status: proof.status, counts: proof.counts, replay: proof.replay, gaps, errors };
}
const results = [];
for (const key of cases) results.push(await scenario(key));
write(join(output, 'results.json'), { identity, results });
if (results.some((item) => item.status === 'ERROR' || (!values.observe && item.status === 'GAP'))) process.exitCode = 1;
