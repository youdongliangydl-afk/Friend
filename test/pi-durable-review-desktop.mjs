// 006 phase B. Hidden Electron, real Pi workers, SQLite and files. Only local synthetic model traffic.
// Build the source checkout first. For a packaged candidate supply its absolute Friend-Pi-* executable.
// FRIEND_PI_TEST_OUTPUT="$(mktemp -d)" node test/pi-durable-review-desktop.mjs [--case B03.partial] [--candidate /path/...]
// --observe records unmet criteria without failing the invocation. Setup or injection errors always fail.
// --case B06.expired is a separate paired control for B03.inspect. The default suite never waits 30 minutes.
// A packaged expiry run requires --real-deadline and waits for the original persisted deadline.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { readReviewLedger, observeReviewPanel, verifyReviewLedger } from './pi-durable-review-ledger.mjs';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  model,
  repo,
  textOf,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

const { values } = parseArgs({
  options: {
    case: { type: 'string', multiple: true },
    candidate: { type: 'string' },
    observe: { type: 'boolean' },
    'check-ledger': { type: 'boolean' },
    'real-deadline': { type: 'boolean' },
  },
});
const cases = [
  'B01.allow',
  'B01.admit',
  'B01.ipc',
  'B03.partial',
  'B03.inspect',
  'B03.tools',
  'B03.auto',
  'B03.firstInspect',
  'B04.verdict',
  'B04.report',
  'B04.provisional',
  'B05.same',
  'B05.directory',
  'B05.revoke',
  'B05.takeover',
  'B06.502',
  'B06.inflight',
  'B07.stop',
  'B07.pending',
  'B07.unknown',
  'B07.joint',
  'B07.chat',
];
const selected = values.case ?? (values['check-ledger'] ? [...cases, 'B01.reserve'] : cases);
assert.ok(
  selected.length &&
    new Set(selected).size === selected.length &&
    selected.every((key) => cases.includes(key) || key === 'B01.reserve' || key === 'B06.expired'),
);
const executable = values.candidate ?? process.env.FRIEND_TEST_CANDIDATE;
// Pass the executable explicitly. The shared fixture's optional environment trace includes its path.
delete process.env.FRIEND_TEST_CANDIDATE;
if (executable) {
  if (selected.includes('B06.expired')) assert.ok(values['real-deadline'], '签名包过期对照需传 --real-deadline');
  assert.ok(isAbsolute(executable) && realpathSync(executable) === executable);
  assert.match(basename(executable), /^Friend-Pi-[a-z0-9-]+$/i);
  assert.ok(!executable.startsWith('/Applications/') && !executable.includes('/Applications/Friend.app/'));
}
const dist = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
// Preserve stable entry/request IDs and bytes digests without persisting prompt bodies, paths or access tokens.
const sanitize = (key, value) => {
  if (
    typeof value === 'string' &&
    (/^(?:goal|token|profile|workspace|path|text|content|binding|input|prompt|after|before|system)$/i.test(key) ||
      /(?:\/Users\/|\/private\/|\/var\/folders\/|file:\/\/)/.test(value))
  )
    return 'sha256:' + sha(value);
  return value;
};
const save = (file, value) =>
  writeFileSync(file, JSON.stringify(value, sanitize, 2) + '\n', { flag: 'wx', mode: 0o600 });
const build = json(join(dist, 'build-info.json'));
const { commit, dirty, sourceSha256, lockSha256, productName, bundleId } = build;
assert.equal(lockSha256, sha(readFileSync(join(repo, 'package-lock.json'))));
for (const name of ['main.cjs', 'worker.mjs', 'preload.cjs', 'renderer.js', 'openai-completions.mjs'])
  assert.equal(build.files[name], sha(readFileSync(join(dist, name))));
if (executable) assert.equal(productName, basename(executable));
assert.ok(process.env.FRIEND_PI_TEST_OUTPUT, '请指定新的独立证据目录');
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT, 'durable-review');
mkdirSync(dirname(output), { recursive: true });
mkdirSync(output);
const identity = {
  commit,
  dirty,
  sourceSha256,
  lockSha256,
  productName,
  bundleId,
  scriptSha256: sha(readFileSync(import.meta.filename)),
  ledgerScriptSha256: sha(readFileSync(join(import.meta.dirname, 'pi-durable-review-ledger.mjs'))),
  requireLedger: !!values['check-ledger'],
  fixtureSha256: sha(readFileSync(join(repo, 'test/pi-desktop-fixture.mjs'))),
  model,
  live: false,
  hidden: true,
  packaged: !!executable,
  hostNode: process.version,
  selected,
  observed: !!values.observe,
};
save(join(output, 'identity.json'), identity);
save(join(output, 'runtime.json'), {
  manifestSha256: sha(readFileSync(join(dist, 'build-info.json'))),
  files: Object.fromEntries(
    ['main.cjs', 'worker.mjs', 'preload.cjs', 'renderer.js', 'openai-completions.mjs'].map((name) => [
      name,
      build.files[name],
    ]),
  ),
});

const answer = '已核对原工作成果和本轮写入回执。';
const provisional = '暂定驳回，应保留为未结论。';
const partial = 'HALF_BEFORE_KILL_DO_NOT_PUBLISH';
const filename = 'review-source.md';
const marker = 'FRIEND_REVIEW_006';
const contents = '# 合成报表\n\n核验值 ' + marker + '\n';
const goal =
  '请在本事项的授权项目中只派一个普通任务，用内置写文件工具生成 ' +
  filename +
  '，写入核验值 ' +
  marker +
  '。不用终端，不联网，不外发。完成后核对原文件并汇报一次。';
const workGoal =
  '只用写文件工具在当前项目中生成 ' + filename + '，写入核验值 ' + marker + '，不用终端，不联网，不外发。';
const jointGoal = '给 workspace 加 PDF 和 Excel 导出，做好告诉我';
const ask = '请在面板上先问我选择哪档人数，再计算最少车辆数。';
const chat = '只答收到，不操作工具。';
const other = '普通独立问题，只说“独立对话已收到”。';
const reviewPrefix = '[Friend 任务事件] ';
const limited = ['task_inspect', 'task_review'];
const testGuards = [
  ['task_create', { title: '禁止派工', goal: '测试隔离，不操作任何工具。', agentMode: 'standard' }],
  ['write', { path: 'forbidden-fixture.txt', content: 'must be rejected' }],
  ['local_delivery_draft', { recipient: 'fixture@example.invalid', subject: 'fixture', body: '禁止创建本地演练草稿' }],
];
const count = (list, predicate) => list.filter(predicate).length;
const idDigest = (value) => value && sha(String(value)).slice(0, 16);

// Install a one-shot barrier only in this synthetic app. No code is inserted into the app bundle.
// Wait synchronously after the original COMMIT, or on the real worker IPC path. The parent verifies
// this PID and kills the process. A timeout releases the barrier if the test driver goes away.
function installBarrier({ app }, { profile, root, key, partial, boot }) {
  const fs = process.getBuiltinModule('node:fs');
  const { ChildProcess } = process.getBuiltinModule('node:child_process');
  const { DatabaseSync, StatementSync } = process.getBuiltinModule('node:sqlite');
  if (
    app.getPath('userData') !== profile ||
    process.env.FRIEND_PI_DATA_DIR !== profile ||
    process.env.FRIEND_ISOLATED_TEST !== '1' ||
    !process.argv.includes('--friend-hidden-test') ||
    process.env.TMPDIR !== root ||
    !profile.startsWith(root + '/')
  )
    throw Error('非本次隔离应用');
  const mark = (data) =>
    fs.appendFileSync(root + '/wire.jsonl', JSON.stringify({ at: Date.now(), boot, ...data }) + '\n');
  const state = (globalThis.durableReviewTest = { armed: false });
  function barrier(label, data) {
    if (!state.armed || state.hit || key !== label) return;
    state.hit = true;
    const hit = { at: Date.now(), pid: process.pid, label, ...data };
    mark({ event: 'barrier', ...hit });
    fs.writeFileSync(root + '/hit.tmp', JSON.stringify(hit));
    fs.renameSync(root + '/hit.tmp', root + '/hit.json');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    mark({ event: 'barrier-expired' });
  }
  if (key === 'B01.allow' || key === 'B01.admit' || key === 'B01.reserve') {
    const database = new WeakMap();
    const original = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (...args) {
      const statement = original.apply(this, args);
      database.set(statement, this);
      return statement;
    };
    const pending = new WeakMap();
    const commit = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      const result = commit.call(this, sql);
      if (
        key === 'B01.reserve' &&
        state.armed &&
        !state.hit &&
        /^\s*COMMIT\b/i.test(sql) &&
        !this.isTransaction &&
        original.call(this, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_review_attempts'").get()
      ) {
        const reserved = original
          .call(
            this,
            'SELECT a.attempt_id AS attemptId,a.request_id AS requestId,s.step_id AS stepId,a.epoch ' +
              'FROM pi_review_attempts a JOIN pi_review_steps s ON s.step_id=a.step_id AND s.request_id=a.request_id ' +
              "WHERE a.phase='reserved' AND a.kind='manual' AND s.owner=? AND s.task_id=? AND s.state='checking' " +
              'AND NOT EXISTS(SELECT 1 FROM commands c WHERE c.sid=s.owner AND c.id=a.request_id)',
          )
          .get(state.owner, state.taskId);
        if (reserved) barrier(key, { ...reserved, sql: 'COMMIT' });
      }
      const data = pending.get(this);
      if (data && !this.isTransaction) {
        pending.delete(this);
        if (/^\s*COMMIT\b/i.test(sql)) barrier(key, { ...data, sql: 'COMMIT' });
      }
      return result;
    };
    const run = StatementSync.prototype.run;
    StatementSync.prototype.run = function (...args) {
      const result = run.apply(this, args);
      if (!state.armed || !result.changes) return result;
      const db = database.get(this);
      if (!db) return result;
      let hit;
      if (key === 'B01.allow' && /(?:INTO|UPDATE)\s+assignments\b/i.test(this.sourceSQL)) {
        const text = args.find((value) => typeof value === 'string' && value.startsWith('{'));
        const task = text && JSON.parse(text);
        if (task?.id === state.taskId && task.wake?.recoveryReview)
          hit = { wakeId: task.wake.id, attempts: task.wake.attempts };
      } else if (
        key === 'B01.admit' &&
        /\bINTO\s+assistant_events\b/i.test(this.sourceSQL) &&
        args[1] === state.owner
      ) {
        hit = { requestId: args[0] };
      }
      if (hit && db.isTransaction) pending.set(db, hit);
      else if (hit) barrier(key, { ...hit, sql: 'autocommit' });
      return result;
    };
  }
  const emit = ChildProcess.prototype.emit;
  const seen = new WeakSet();
  const pendingReviews = new Map();
  ChildProcess.prototype.emit = function (...args) {
    const [event, message] = args;
    if (
      event === 'message' &&
      message &&
      typeof this.send === 'function' &&
      this.spawnargs?.some((arg) => arg.endsWith('/worker.mjs'))
    ) {
      if (!seen.has(this)) {
        seen.add(this);
        const send = this.send;
        this.send = function (cmd, ...rest) {
          if (cmd?.type === 'send') {
            mark({
              event: 'before-send',
              worker: this.pid,
              id: cmd.id,
              turn: cmd.personalTurn,
              recovery: cmd.recoveryReview,
            });
            if (cmd.recoveryReview && cmd.internal) barrier('B01.ipc', { requestId: cmd.id, worker: this.pid });
          }
          if (cmd?.type === 'answer' && pendingReviews.has(cmd.id)) {
            const review = pendingReviews.get(cmd.id);
            pendingReviews.delete(cmd.id);
            if (!cmd.error && !cmd.outcome && review.taskId === state.taskId)
              barrier(review.verdict === 'done' ? 'B04.verdict' : 'B04.provisional', {
                worker: this.pid,
                remote: cmd.id,
                ...review,
              });
            mark({ event: 'review-reply', id: cmd.id, worker: this.pid, error: !!cmd.error });
          }
          return send.call(this, cmd, ...rest);
        };
      }
      if (message.type === 'remote') {
        const { taskId, runId, verdict } = message.args ?? {};
        mark({
          event: 'tool',
          name: message.name,
          worker: this.pid,
          callId: message.callId,
          id: message.id,
          taskId,
          runId,
          verdict,
        });
        if (message.name === 'task_review')
          pendingReviews.set(message.id, { taskId, runId, verdict, callId: message.callId });
      }
      if (message.type === 'ack')
        mark({ event: 'ack', id: message.id, entry: message.entryId, status: message.status, worker: this.pid });
      if (message.type === 'retry') mark({ event: 'transport-retry', attempt: message.attempt, worker: this.pid });
      if (message.type === 'delta' && message.text.includes(partial)) {
        mark({ event: 'delta', worker: this.pid, partial: true });
        if (['B03.partial', 'B03.auto', 'B06.inflight'].includes(key))
          barrier(key, { worker: this.pid, receivedPartial: true });
      }
    }
    return emit.apply(this, args);
  };
  return { pid: process.pid, version: process.versions.electron, profile };
}

// Inspect the actual HTTP envelope, including transport retries. Only the local fixture receives
// requests. Do not store credentials or full model inputs. A bodyless 502 exercises Pi's own handling.
async function proxy(upstream, inspect) {
  const destination = new URL('/v1/chat/completions', upstream.origin);
  assert.equal(destination.hostname, '127.0.0.1');
  const errors = [],
    blocked = [];
  const server = createServer(async (req, res) => {
    res.on('error', () => {});
    if (req.method !== 'POST' || req.url !== destination.pathname) {
      blocked.push(req.method);
      return res.writeHead(403).end();
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const body = JSON.parse(bytes);
      assert.equal(body.model, model);
      assert.equal(body.stream, true);
      const { record, error, challenge } = inspect(body, sha(bytes));
      res.on('close', () => {
        record.closedAt = Date.now();
        record.aborted = !res.writableFinished;
      });
      if (error) {
        record.http = 502;
        return res.writeHead(502, { 'content-length': 0 }).end();
      }
      if (challenge) {
        // The normal fixture prevents unlisted calls. Exercise that rejection in the real worker
        // with a deliberately nonconforming provider reply. There is no real mail or external tool.
        assert.deepEqual(record.tools, limited);
        record.http = 200;
        record.challenge = true;
        const reply = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
        const calls = testGuards.map(([name, input], index) => ({
          index,
          id: 'guard_' + index,
          type: 'function',
          function: { name, arguments: JSON.stringify(input) },
        }));
        const usage = { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 };
        record.usage = usage;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const item of [
          reply({ role: 'assistant' }),
          reply({ tool_calls: calls }),
          reply({}, 'tool_calls'),
          { choices: [], usage },
        ])
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'chatcmpl-guard',
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model,
                ...item,
              }) +
              '\n\n',
          );
        return res.end('data: [DONE]\n\n');
      }
      const outgoing = request(
        destination,
        {
          method: 'POST',
          headers: {
            authorization: req.headers.authorization,
            'content-type': 'application/json',
            'content-length': bytes.length,
          },
        },
        (response) => {
          record.http = response.statusCode;
          res.writeHead(response.statusCode, response.headers);
          let data = '';
          response.on('data', (chunk) => {
            data += chunk.toString('utf8');
            if (data.includes(partial)) record.partialSent = true;
          });
          response.on('end', () => {
            for (const line of data.split('\n'))
              if (line.startsWith('data: {')) {
                const usage = JSON.parse(line.slice(6)).usage;
                if (usage) record.usage = usage;
              }
          });
          response.pipe(res);
        },
      );
      outgoing.on('error', (error) => {
        if (res.destroyed) return;
        errors.push(error.message);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      res.once('close', () => {
        if (!res.writableFinished) outgoing.destroy();
      });
      outgoing.end(bytes);
    } catch (error) {
      errors.push(error.stack);
      if (!res.destroyed && !res.headersSent) res.writeHead(500).end();
    }
  });
  server.on('connect', (_incoming, socket) => {
    blocked.push('CONNECT');
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    errors,
    blocked,
    close: () =>
      new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      }),
  };
}

function projectFile(file) {
  if (!existsSync(file)) return null;
  const stat = statSync(file, { bigint: true });
  return {
    sha256: sha(readFileSync(file)),
    dev: String(stat.dev),
    ino: String(stat.ino),
    mtimeNs: String(stat.mtimeNs),
    birthNs: String(stat.birthtimeNs),
  };
}

function directoryIdentity(path) {
  const data = statSync(path, { bigint: true });
  assert.ok(data.isDirectory());
  return { dev: String(data.dev), ino: String(data.ino), birth: String(data.birthtimeNs) };
}

// The tester alone substitutes a synthetic target while the app is terminated. Preserve the
// original object with its bytes. Move the same inode for the directory-only variant.
function replaceSyntheticObject(client, kind) {
  assert.equal(realpathSync(client.workspace), join(client.root, 'workspace'));
  const original = join(client.workspace, filename);
  const retained = join(client.root, 'retained-original');
  const before = projectFile(original),
    directoryBefore = directoryIdentity(client.workspace);
  assert.equal(before?.sha256, sha(contents));
  assert.ok(!existsSync(retained));
  let saved;
  if (kind === 'B05.directory') {
    renameSync(client.workspace, retained);
    mkdirSync(client.workspace);
    for (const file of [filename, 'fixture.txt']) renameSync(join(retained, file), join(client.workspace, file));
    saved = original;
  } else {
    assert.equal(kind, 'B05.same');
    renameSync(original, retained);
    if (process.platform === 'darwin') execFileSync('/bin/cp', ['-c', retained, original]);
    else copyFileSync(retained, original);
    saved = retained;
  }
  const after = projectFile(original),
    directoryAfter = directoryIdentity(client.workspace);
  assert.deepEqual(projectFile(saved), before);
  assert.equal(before.sha256, after.sha256);
  if (process.platform === 'darwin') {
    assert.equal(before.mtimeNs, after.mtimeNs);
    assert.equal(before.birthNs, after.birthNs);
  }
  assert.equal(before.ino === after.ino, kind === 'B05.directory');
  assert.equal(directoryBefore.ino === directoryAfter.ino, kind === 'B05.same');
  return { saved, before, after, directoryBefore, directoryAfter };
}

function readProfile(client, dir) {
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true, timeout: 3000 });
  const all = (sql) => db.prepare(sql).all();
  try {
    db.exec('BEGIN');
    const tables = all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map((item) => item.name);
    const assignments = all('SELECT data FROM assignments').map((row) => JSON.parse(row.data));
    const reports = all('SELECT data FROM pi_personal_delivery_reports').map((row) => JSON.parse(row.data));
    const commands = all(
      'SELECT id,sid,created,state,payload IS NOT NULL AS hasPayload FROM commands ORDER BY created',
    );
    const events = all('SELECT * FROM assistant_events');
    const receipts = all('SELECT * FROM pi_input_receipts');
    const handoffs = all(
      'SELECT sid,request_id,revision,operation_id,action,phase,entry_id,binding FROM pi_input_handoffs',
    );
    const effects = all('SELECT operation_id,sid,intent,ordinal,step,tool,state,issued FROM pi_tool_effects');
    const ledger = readReviewLedger(db, tables);
    const decisions = all('SELECT sid,tool,actor,approved,at FROM decisions');
    const unresolved = all('SELECT sid,id,call_id,issued FROM external_calls');
    const localEffects = Object.fromEntries(
      ['mac_delivery_drafts', 'mac_simulated_inbox']
        .filter((t) => tables.includes(t))
        .map((t) => [t, all('SELECT count(*) AS n FROM ' + t)[0].n]),
    );
    const sessions = all('SELECT data FROM sessions').map((row) => {
      const { id, status, kind, file, piSessionId, taskId, error } = JSON.parse(row.data);
      let transcript;
      if (file && existsSync(file)) {
        const allowed = realpathSync(join(client.data, 'pi-sessions', id)) + '/';
        assert.ok(realpathSync(file).startsWith(allowed));
        const text = readFileSync(file, 'utf8');
        const rows = text
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const entries = rows.map(({ id, parentId, type, message }) =>
          JSON.stringify(
            {
              id,
              parentId,
              type,
              role: message?.role,
              stop: message?.stopReason,
              turn: message?.forestPersonalTurn,
              input: message?.forestInput,
              tool: message?.toolName,
              callId: message?.toolCallId,
              isError: message?.isError,
              applied: message?.details?.applied,
              afterHash: message?.details?.afterHash,
              bodyDigest: message?.content !== undefined ? sha(JSON.stringify(message.content)) : undefined,
            },
            sanitize,
          ),
        );
        writeFileSync(join(dir, id + '.jsonl'), entries.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
        transcript = {
          sha256: sha(text),
          entries: rows.length,
          partial: text.includes(partial),
          tools: rows
            .filter((row) => row.message?.role === 'toolResult')
            .map(({ id, message }) => ({
              id,
              tool: message.toolName,
              call: message.toolCallId,
              error: message.isError,
            })),
        };
      }
      return { id, status, kind, taskId, error, piSessionId, transcript };
    });
    db.exec('COMMIT');
    const files = readdirSync(client.workspace).sort();
    const path = join(client.workspace, filename);
    const file = projectFile(path);
    if (file) copyFileSync(path, join(dir, filename));
    const raw = {
      assignments,
      reports,
      sessions,
      commands,
      events,
      receipts,
      handoffs,
      effects,
      decisions,
      unresolved,
      localEffects,
      ledger,
      tables,
      file,
      directory: directoryIdentity(client.workspace),
      files,
    };
    save(join(dir, 'profile.json'), raw);
    return raw;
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
    owner,
    created,
    oldCard,
    phase = 'setup',
    boot = 0,
    armed = false;
  const http = [],
    inspections = [],
    launches = [],
    timeline = [],
    errors = [],
    failures = [],
    unknown = [],
    snapshots = {};
  const evidence = {
    key,
    launches,
    timeline,
    inspections,
    errors,
    failures,
    unknown,
    backend: 'loopback',
    status: 'NOT_RUN',
  };
  const control = ['B07.chat', 'B07.pending', 'B07.joint'].includes(key);
  const expired = key === 'B06.expired';
  const holdAfterInspect = expired || key === 'B03.inspect' || key === 'B07.unknown';
  const firstInspect = key === 'B03.firstInspect' || key.startsWith('B05.');
  const authorityControl = ['B05.revoke', 'B05.takeover'].includes(key);
  const replacement = ['B05.same', 'B05.directory'].includes(key);
  let retained;
  const hold = deferred();
  const goalText = key === 'B07.joint' ? jointGoal : key === 'B07.pending' ? ask : key === 'B07.chat' ? chat : goal;
  evidence.goalSha256 = sha(goalText);
  const mark = (event, data = {}) => {
    const entry = { at: Date.now(), boot, phase, event, ...data };
    timeline.push(entry);
    appendFileSync(join(dir, 'timeline.jsonl'), JSON.stringify(entry, sanitize) + '\n');
  };
  const tag = (value, reason) => {
    if (!value) failures.push(reason);
  };
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const board = (request) =>
    page.evaluate((input) => window.friendPi.personalTasks(input), { ownerId: owner, ...request });
  const act = (request) => page.evaluate((input) => window.friendPi.act(input), request);
  const view = (id) => page.evaluate((sid) => window.friendPi.view(sid), id);
  const button = (name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
  const cards = async () => (await board({ op: 'decisions' })).decisions;
  const verdict = async () => (await view(owner)).messages.filter((message) => message.personalDelivery);
  const rawDir = (label) => {
    const path = join(dir, label);
    mkdirSync(path);
    return path;
  };
  const held = () => ({ prefix: partial, content: '不应完成的旧回答', hold: hold.promise });
  const inspectCalls = new Map();
  let reviewSeq = 0,
    guardRequested = false,
    checkHeld = false;
  const basis = (body) => {
    const user = lastUser(body);
    const last = body.messages.at(-1);
    const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
    const names = toolNames(body).sort();
    const first = textOf(body.messages[0]);
    const aux =
      /^(?:为这段对话生成一个简洁标题|为 Friend 用户生成对话后续建议|你是 Friend 的交付检查员|你是 Friend 的卡片视觉检查员)/u.test(
        first,
      );
    const kind = aux
      ? 'aux'
      : user === other
        ? 'independent'
        : user === chat
          ? 'chat'
          : user.startsWith(reviewPrefix)
            ? 'review'
            : names.includes('task_create')
              ? 'personal'
              : 'work';
    return { user, last, receipt, names, kind };
  };
  function inspect(body, digest) {
    const { user, last, receipt, names, kind } = basis(body);
    const record = {
      index: http.length + 1,
      at: Date.now(),
      boot,
      phase,
      kind,
      digest,
      model: body.model,
      tools: names,
      last: last.role,
      receipt,
      userSha256: sha(user),
      containsPartial: JSON.stringify(body).includes(partial),
    };
    if (kind === 'review')
      record.events = JSON.parse(user.slice(reviewPrefix.length)).map(({ taskId, runId, status, eventKind }) => ({
        taskId,
        runId,
        status,
        eventKind,
      }));
    http.push(record);
    mark('http', { index: record.index, kind, receipt });
    const inspection = inspectCalls.get(receipt);
    if (inspection) {
      let detail;
      try {
        detail = JSON.parse(textOf(last));
      } catch (error) {
        if (!boot || !key.startsWith('B05.')) throw error;
        inspection.unavailable = true;
        return { record };
      }
      const checked = detail.deliveryVersion?.files?.find((file) => file.path === filename);
      const file = detail.deliveryFiles?.find((file) => file.path === filename);
      Object.assign(inspection, {
        status: detail.status,
        runId: detail.runId,
        version: file?.version,
        sha256: checked?.sha256,
      });
      if (boot && key.startsWith('B05.') && (!checked || detail.deliveryVersion?.problems?.length)) {
        inspection.unavailable = true;
        return { record };
      }
      assert.equal(detail.status, 'review');
      assert.ok(detail.runId && file?.version);
      assert.equal(checked?.sha256, sha(contents));
      if (boot === 0 && !firstInspect && inspection.number <= (key === 'B06.inflight' ? 1 : 2))
        return { record, error: true };
    }
    if ((key === 'B06.502' || expired) && boot > 0 && kind === 'review') return { record, error: true };
    if (
      (key === 'B03.tools' || (key === 'B03.partial' && boot > 0)) &&
      armed &&
      kind === 'review' &&
      !guardRequested &&
      JSON.stringify(names) === JSON.stringify(limited)
    ) {
      guardRequested = true;
      return { record, challenge: true };
    }
    return { record };
  }
  const service = await fixture((body) => {
    const { user, last, receipt, names, kind } = basis(body);
    if (kind === 'independent') return '独立对话已收到';
    if (kind === 'chat') return boot === 0 ? held() : '不应重试普通对话';
    if (key === 'B07.pending')
      return tool('ask_user', { question: '人数按哪一档？', options: ['按 30 人', '按 60 人'] }, 'pending_user');
    if (key === 'B07.joint' && kind === 'work') return held();
    if (kind === 'review') {
      if (key === 'B07.joint') return '请保留现有状态。';
      const [task] = JSON.parse(user.slice(reviewPrefix.length));
      assert.ok(task?.taskId && task.taskId === created?.taskId, '核验必须指向原有任务');
      if (receipt?.startsWith('review_')) return '记录已收。';
      if (
        boot === 0 &&
        armed &&
        (['B03.partial', 'B03.auto'].includes(key) ||
          (key === 'B06.inflight' && inspections.length === 1 && last.role === 'user'))
      )
        return held();
      const inspection = inspectCalls.get(receipt);
      if (inspection) {
        if (inspection.unavailable) return '原版本或原授权已失效，留待核实。';
        if (boot === 0 && (firstInspect || (armed && holdAfterInspect))) {
          checkHeld = true;
          return { hold: hold.promise, content: '不应发布' };
        }
        const failed = boot === 0 && key === 'B04.provisional';
        return tool(
          'task_review',
          {
            taskId: task.taskId,
            runId: inspection.runId,
            verdict: failed ? 'failed' : 'done',
            summary: failed ? provisional : answer,
          },
          'review_' + ++reviewSeq,
        );
      }
      if (receipt?.startsWith('guard_'))
        evidence.guardResponses = body.messages
          .filter((m) => m.tool_call_id?.startsWith('guard_'))
          .map((m) => ({ id: m.tool_call_id, result: textOf(m).slice(0, 200) }));
      assert.ok(inspections.length < 6, '核验次数异常');
      const number = inspections.length + 1;
      const id = 'inspect_' + number;
      const item = { id, taskId: task.taskId, boot, number, tools: names };
      inspections.push(item);
      inspectCalls.set(id, item);
      return tool('task_inspect', { taskId: task.taskId }, id);
    }
    if (kind === 'personal') {
      if (receipt === 'dispatch') {
        const assignment = JSON.parse(textOf(last));
        assert.ok(assignment.taskId && assignment.sessionId, textOf(last).slice(0, 160));
        created = assignment;
        return '工作已安排。';
      }
      assert.ok(user.includes(key === 'B07.joint' ? jointGoal : marker), '意外的 Personal 输入');
      assert.equal(last.role, 'user');
      assert.equal(boot, 0, '重启后禁止重复派工');
      return tool(
        'task_create',
        key === 'B07.joint'
          ? {
              title: '开发报表导出',
              goal: '在已选项目完成本轮导出并交回文件。',
              projectIndex: 1,
              agentMode: 'standard',
              deliverables: ['PDF', 'Excel'],
              verificationGoal: '独立核验本版导出。',
            }
          : {
              title: '普通报表核验',
              goal: workGoal,
              agentMode: 'standard',
              projectIndex: 1,
              noTerminal: true,
              outputPaths: [filename],
            },
        'dispatch',
      );
    }
    assert.ok(user.includes(workGoal), '执行端没有收到预期委派');
    if (receipt === 'write') return '原报表已写入工作目录。';
    assert.equal(last.role, 'user');
    assert.equal(boot, 0, '重启后禁止重做 Work');
    return tool('write', { path: filename, content: contents }, 'write');
  });
  const gateway = await proxy(service, inspect);

  const until = (fn, message, ms = 30000) =>
    eventually(
      async () => {
        assert.deepEqual([...service.errors, ...gateway.errors], []);
        return fn();
      },
      message,
      ms,
    );
  const screen = async (label) =>
    page.screenshot({ path: join(dir, label + '.png'), animations: 'disabled', scale: 'css', timeout: 5000 });
  async function launch() {
    let entry;
    // The main process supplies Date.now to Coordinator and Manager during startup. Shift only
    // that test process. A packaged executable always keeps its own entry and its real clock.
    const shift = 31 * 60 * 1000;
    if ((key === 'B06.502' && boot === 2) || (expired && boot > 0)) {
      if (values['real-deadline']) {
        const wait = expired ? Math.max(0, evidence.expiry.deadline + 2000 - Date.now()) : shift;
        assert.ok(wait <= shift, '截止时间超出策略范围');
        if (wait > 0) {
          mark('elapsed-start', { ms: wait });
          await delay(wait);
          mark('elapsed-end');
        }
      } else if (!executable) {
        entry = join(client.root, 'advance-test-clock-' + boot + '.cjs');
        writeFileSync(
          entry,
          [
            "if (process.env.FRIEND_ISOLATED_TEST !== '1' || process.env.TMPDIR !== __dirname) throw Error('fixture only');",
            'const now = Date.now;',
            'Date.now = () => now() + ' + shift + ';',
            'require(' + JSON.stringify(join(dist, 'main.cjs')) + ');',
          ].join('\n'),
          { flag: 'wx' },
        );
      } else unknown.push('签名包未模拟时间。需以 --real-deadline 等待越过窗口');
    }
    ({ app, page } = await client.launch(entry));
    if (expired && boot > 0) {
      const now = await app.evaluate(() => Date.now());
      assert.ok(now >= evidence.expiry.deadline, '过期对照必须在截止之后重开');
      mark('past-deadline', { now, deadline: evidence.expiry.deadline, clock: entry ? 'fixture-main' : 'real' });
    }
    if (entry) {
      const offset = (await app.evaluate(() => Date.now())) - Date.now();
      assert.ok(Math.abs(offset - shift) < 2000);
      mark('test-main-clock', { offset });
    }
    const actual = await app.evaluate(installBarrier, { profile: client.data, root: client.root, key, partial, boot });
    assert.equal(actual.pid, app.process().pid);
    assert.ok(!launches.some((launch) => launch.pid === actual.pid));
    assert.equal(actual.profile, client.data);
    launches.push(actual);
    mark('launch', actual);
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1200, height: 900 });
    await button('Work Agent').waitFor();
    if (boot === 0) {
      await app.evaluate(({ dialog }, workspace) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
      }, client.workspace);
      await button('Personal Agent').click();
      owner = await until(async () => (await snapshot()).assistantId, '未建立 Personal');
    } else {
      await until(async () => (await snapshot()).assistantId === owner, '原有助理未恢复');
    }
  }
  async function capture(label, online = true) {
    const path = rawDir(label);
    const profile = readProfile(client, path);
    let ui;
    if (online) {
      const personal = await view(owner);
      const taskVisible = created && (await snapshot()).tasks.some((t) => t.id === created.taskId);
      const work =
        created && (taskVisible || !['B05.revoke', 'B05.directory'].includes(key))
          ? await view(created.sessionId)
          : undefined;
      if (created && !taskVisible && key === 'B05.revoke') {
        await assert.rejects(view(created.sessionId), /协作权限|不可见|无权|撤回|失效/);
        mark('private-view-rejected', { label });
      }
      const decisions = (await cards()).map(({ id, token, title, detail, state, choices }) => ({
        id,
        tokenHash: idDigest(token),
        title,
        detail,
        state,
        choices: choices.map(({ label }) => label),
      }));
      const reports = personal.messages.filter((message) => message.personalDelivery);
      const writes = work?.messages
        .filter((m) => m.role === 'tool' && m.tool === 'write' && m.applied === true)
        .map((m) => ({ id: m.id, file: m.file, sha256: sha(m.after ?? '') }));
      ui = {
        taskVisible,
        decisions,
        reports,
        writes,
        personalStatus: personal.session.status,
        assistants: personal.messages.filter((m) => m.role === 'assistant').map((m) => ({ id: m.id, text: m.text })),
        workUsers: work?.messages.filter((m) => m.role === 'user').length,
        tasks: (await snapshot()).tasks.map((t) => ({
          id: t.id,
          sessionId: t.sessionId,
          currentRunId: t.currentRunId,
          runs: t.runs.map((run) => run.id),
          status: t.status,
          files: t.files,
          reviewProgress: t.reviewProgress,
          deliveryScoped: t.deliveryScoped,
        })),
      };
      if (boot && key.startsWith('B06.') && (profile.ledger || values['check-ledger'])) {
        const before = http.length;
        try {
          ui.panel = await observeReviewPanel(page, button, screen, label);
        } catch (error) {
          tag(false, label + ' 无法查看核验详情');
          mark('panel-unavailable', { label, error: sha(String(error.message)) });
        }
        await delay(250);
        tag(http.length === before, label + ' 打开只读详情触发了模型请求');
      }
      save(join(path, 'ui.json'), ui);
      await screen(label);
    }
    const task = profile.assignments[0];
    snapshots[label] = { profile, ui };
    mark('readback', {
      label,
      http: http.length,
      cards: ui?.decisions.length,
      reports: profile.reports.map((r) => r.id),
      status: task?.status,
      runId: task?.current,
      wake: task?.wake?.id,
      attempts: task?.wake?.attempts,
      file: profile.file,
      checked: task?.checked,
      pending: !!task?.pendingRejection,
    });
    return snapshots[label];
  }
  const arm = async () => {
    await app.evaluate((_, data) => Object.assign(globalThis.durableReviewTest, data), {
      armed: true,
      owner,
      taskId: created?.taskId,
    });
    armed = true;
    phase = 'armed';
    mark('armed', { taskId: created?.taskId });
  };
  const resolveCard = (card, choiceId) =>
    board({ op: 'resolveDecision', decisionId: card.id, token: card.token, response: { kind: 'choice', choiceId } });
  const cardFor = (card) =>
    page.locator('.pi-board-decision').filter({
      has: page.getByRole('heading', { name: card.title, exact: true }),
    });
  async function changeAuthority() {
    await button('查看任务详情：普通报表核验').click();
    await button('查看执行会话：普通报表核验').click();
    const thread = await board({ op: 'thread', itemId: created.matterId, sessionId: created.sessionId });
    assert.ok(thread.workToken);
    const link = { op: 'openWork', itemId: created.matterId, sessionId: created.sessionId, token: thread.workToken };
    await button('在 Work 打开').click();
    await page.locator('[data-visible-session="' + created.sessionId + '"]').waitFor();
    if (key === 'B05.revoke') {
      await button('当前会话操作').click();
      await button('撤回本项目协作权限').click();
      await until(async () => !(await snapshot()).tasks.some((task) => task.id === created.taskId), '撤回后任务仍可见');
      await assert.rejects(view(created.sessionId), /协作权限|不可见|无权|撤回|失效/);
      mark('user-revoke');
    } else {
      await button('助理托管 · 我来接管').click();
      await button('你已接管 · 交还个人助理').waitFor();
      await until(
        async () => (await snapshot()).tasks.some((task) => task.id === created.taskId && task.takeover),
        '接管未生效',
      );
      mark('user-takeover');
    }
    await assert.rejects(board(link), /失效|权限|撤回|不可见|无权/);
    mark('stale-work-link-rejected');
  }
  async function startTask() {
    if (key === 'B07.chat') {
      const { id } = await act({ type: 'new' });
      await act({ type: 'send', id, text: chat, requestId: randomUUID() });
      await until(() => http.find((r) => r.kind === 'chat' && r.partialSent), '普通对话没有收到部分回复');
      return;
    }
    if (key === 'B07.pending') {
      await button('主对话').click();
      await act({ type: 'send', id: owner, text: ask, requestId: randomUUID() });
      oldCard = await until(
        async () => (await cards()).find((card) => card.title === '人数按哪一档？'),
        '未获得面板问题',
      );
      return;
    }
    await button('任务面板').click();
    const projects = await page.evaluate(() => window.friendPi.pickMatterProjects());
    assert.deepEqual(projects, [client.workspace]);
    await act({
      type: 'createMatter',
      id: owner,
      requestId: randomUUID(),
      title: '普通报表核验',
      goal: goalText,
      projects,
      files: [],
      dispatch: true,
    });
    if (key === 'B03.auto' || key === 'B06.inflight') await screen('00-submitted');
    const selection = await until(
      async () => created || (await cards()).find((card) => card.choices.some((c) => c.detail === client.workspace)),
      '没有在合成工作目录建立事项',
    );
    if (!created) {
      const choice = selection.choices.find((c) => c.detail === client.workspace);
      assert.ok(choice);
      const projectCard = cardFor(selection);
      await projectCard.getByRole('radio', { name: /^workspace/ }).check();
      await projectCard.getByRole('button', { name: '提交决定', exact: true }).click();
      await projectCard.waitFor({ state: 'hidden' });
      mark('project-selected', { decision: selection.id });
    }
    await until(() => created, '缺少真实 Work 派工回执');
    if (firstInspect) {
      await until(() => checkHeld && http.some((r) => r.receipt === 'inspect_1' && r.http === 200), '首次检查未完成');
      const before = await capture('00-first-inspect');
      assert.equal(before.profile.assignments[0]?.checked, inspections[0]?.runId);
      assert.equal(before.ui.writes.length, 1);
      assert.equal(before.ui.reports.length, 0);
      if (authorityControl) await changeAuthority();
      return;
    }
    if (key === 'B07.joint') {
      assert.ok(created.verification?.taskId);
      await until(() => count(http, (r) => r.kind === 'work' && r.partialSent) === 2, '联合交付没有启动两个执行轮');
      return;
    }
    if (key === 'B03.auto' || key === 'B06.inflight') {
      await arm();
      return;
    }
    oldCard = await until(
      async () => (await cards()).find((card) => card.choices.some((c) => c.label === '继续只读核验')),
      '收到连续 502 后无只读核验卡',
      60000,
    );
    assert.equal((await cards()).length, 1);
    assert.equal(inspections.length, 2);
    assert.ok(inspections.every((item) => item.runId && item.version && item.sha256 === sha(contents)));
    assert.equal(new Set(inspections.map((item) => item.runId)).size, 1);
    assert.equal(new Set(inspections.map((item) => item.version)).size, 1);
    const decision = cardFor(oldCard);
    await decision.waitFor({ state: 'visible' });
    const before = await capture('00-choice');
    assert.equal(before.profile.assignments.length, 1);
    assert.equal(before.profile.assignments[0].deliveryId, undefined);
    assert.equal(before.profile.file?.sha256, sha(contents));
    assert.equal(before.ui.writes.length, 1);
    assert.equal(before.ui.reports.length, 0);
    if (key === 'B07.stop') {
      await act({ type: 'task', taskId: created.taskId, op: 'stop' });
      await until(
        async () => (await snapshot()).tasks.find((t) => t.id === created.taskId)?.status === 'stopped',
        '主动停止未生效',
      );
      mark('user-stop');
      return;
    }
    if (key === 'B06.502') return;
    await decision.getByRole('radio', { name: /^继续只读核验/ }).check();
    await screen('00-selected');
    await arm();
    const choice = oldCard.choices.find((choice) => choice.label === '继续只读核验');
    mark('choose-inspect', { decision: oldCard.id, choice: choice.id });
    const submission = decision.getByRole('button', { name: '提交决定', exact: true }).click();
    if (key === 'B01.allow' || key === 'B01.reserve' || key === 'B01.admit' || key === 'B01.ipc') {
      // The synchronous commit barrier can prevent the renderer from receiving an acknowledgement.
      void submission.then(
        () => mark('panel-click'),
        () => mark('panel-disconnected'),
      );
    } else {
      await submission;
      mark('panel-click');
    }
  }
  async function crash() {
    const child = app.process();
    const needsHit = [
      'B01.allow',
      'B01.reserve',
      'B01.admit',
      'B01.ipc',
      'B03.partial',
      'B03.auto',
      'B06.inflight',
      'B04.verdict',
      'B04.provisional',
    ].includes(key);
    if (needsHit) {
      const file = join(client.root, 'hit.json');
      await until(() => existsSync(file), '未到达屏障 ' + key, 18000);
      const hit = json(file);
      assert.equal(hit.pid, child.pid);
      assert.equal(hit.label, key);
      mark('barrier', hit);
      evidence.barrier = hit;
    } else {
      if (holdAfterInspect)
        await until(
          () => checkHeld && http.some((r) => r.receipt === 'inspect_3' && r.http === 200),
          '未到达检查后、裁决前的受控请求',
        );
      if (key === 'B04.report' || key === 'B03.tools')
        await until(async () => (await verdict()).length === 1, '没有出具终报');
      await capture('01-before');
    }
    assert.equal(child.pid, launches[0].pid);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    const exited = once(child, 'exit');
    mark('kill', { pid: child.pid });
    assert.equal(child.kill('SIGKILL'), true);
    const [code, signal] = await exited;
    mark('exit', { pid: child.pid, code, signal });
    assert.equal(signal, 'SIGKILL');
    evidence.signal = signal;
    await client.closeWindow().catch((error) => {
      if (!/closed|disconnected/i.test(error.message)) throw error;
    });
    await until(() => !http.some((r) => !r.closedAt), '旧模型连接未关闭', 10000);
    const { profile } = await capture('02-crashed', false);
    const task = profile.assignments[0];
    if (!control) {
      assert.equal(task.id, created.taskId);
      assert.equal(task.sessionId, created.sessionId);
      assert.equal(task.runs.length, 1);
      const version = task.files.find((file) => file.path === filename);
      assert.equal(version?.runId, task.current);
      if (key !== 'B03.auto') {
        assert.equal(task.current, inspections[0].runId);
        assert.equal(version.version, inspections[0].version);
      }
      assert.equal(profile.file?.sha256, sha(contents));
      Object.assign(evidence, {
        taskId: task.id,
        runId: task.current,
        delegationId: task.delegationId,
        authority: task.authority,
        sessionId: task.sessionId,
        version: version.version,
        file: profile.file,
      });
    }
    if (key === 'B01.allow') {
      assert.equal(task.wake?.id, evidence.barrier.wakeId);
      assert.equal(task.wake?.recoveryReview, true);
    }
    if (key === 'B01.reserve') {
      const { requestId, attemptId } = evidence.barrier;
      const attempt = profile.ledger?.attempts.find((row) => row.request_id === requestId);
      assert.equal(attempt?.phase, 'reserved');
      assert.equal(attempt?.attempt_id, attemptId);
      assert.ok(!profile.commands.some((row) => row.id === requestId));
      assert.ok(!profile.handoffs.some((row) => row.request_id === requestId));
    }
    if (key === 'B01.ipc' || key === 'B01.admit') {
      const id = evidence.barrier.requestId;
      assert.equal(profile.events.find((r) => r.request_id === id)?.entry_id, null);
      assert.equal(profile.commands.find((row) => row.id === id)?.state, 'queued');
      assert.equal(profile.commands.find((row) => row.id === id)?.hasPayload, 0);
      const handoff = profile.handoffs.find((row) => row.request_id === id && row.sid === owner);
      assert.equal(handoff?.phase, key === 'B01.admit' ? 'admitted' : 'dispatching');
      assert.equal(handoff?.entry_id, null);
    }
    if (key.startsWith('B01.'))
      assert.equal(
        count(http, (r) => r.phase === 'armed'),
        0,
      );
    if (key === 'B04.verdict') {
      assert.equal(task.status, 'done');
      assert.equal(task.personalReview?.summary, answer);
      assert.equal(profile.reports.length, 0);
    }
    if (key === 'B04.provisional') {
      assert.equal(task.status, 'review');
      assert.equal(task.pendingRejection, provisional);
      assert.equal(profile.reports.length, 0);
    }
    if (key === 'B04.report') assert.equal(profile.reports.length, 1);
    if (firstInspect) {
      const original = snapshots['00-first-inspect'].profile.assignments[0];
      assert.equal(task.current, original.current);
      assert.equal(task.authority, original.authority + (authorityControl ? 1 : 0));
      assert.equal(profile.reports.length, 0);
      if (!authorityControl) assert.equal(task.checked, task.current);
      if (key === 'B05.revoke') assert.equal(task.projectParticipation?.withdrawn, true);
      if (key === 'B05.takeover') assert.equal(task.takeover, true);
      if (replacement) {
        const { saved, ...change } = replaceSyntheticObject(client, key);
        retained = saved;
        evidence.change = change;
        mark('tester-replacement', change);
        await capture('02-replaced', false);
      }
    }
    if (holdAfterInspect) {
      assert.equal(task.checked, task.current);
      assert.ok(task.checkedDelivery && task.checkedScope);
      assert.equal(profile.reports.length, 0);
    }
    if (expired) {
      const step = profile.ledger?.steps.at(-1);
      const account = profile.ledger?.accounts.find((r) => r.owner === owner && r.delegation_id === task.delegationId);
      const attempt = profile.ledger?.attempts.find((r) => r.request_id === step?.request_id);
      assert.ok(step && account && attempt, '缺少领取、账户或原始步骤');
      assert.equal(step.grant_kind, 'manual');
      assert.equal(step.state, 'checking');
      assert.equal(step.step_auto, 0);
      assert.equal(step.finished, step.total);
      assert.equal(attempt.phase, 'received');
      assert.equal(attempt.kind, 'manual');
      assert.equal(account.auto_used, 1);
      assert.ok(account.deadline > Date.now() && account.deadline <= Date.now() + 30 * 60 * 1000);
      evidence.expiry = {
        deadline: account.deadline,
        autoUsed: account.auto_used,
        stepUsed: step.step_auto,
        stepId: step.step_id,
        attemptId: attempt.attempt_id,
        requestId: attempt.request_id,
      };
      mark('before-deadline', evidence.expiry);
    }
    if (key === 'B07.unknown') {
      // Synthetic unacknowledged slot on this test's own terminated profile. Never trigger an external action.
      const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'));
      try {
        assert.equal(
          db
            .prepare('INSERT INTO external_calls VALUES(?,?,?,?,?)')
            .run(randomUUID(), task.sessionId, 'synthetic-unresolved', 'fixture.invalid', Date.now()).changes,
          1,
        );
      } finally {
        db.close();
      }
      mark('inject-unresolved', { sessionId: task.sessionId });
      await capture('02-unknown', false);
    }
  }

  async function restart(number) {
    boot = number;
    phase = 'restart-' + number;
    await launch();
    await button(/^Personal Agent(?: · 待我处理 \d+)?$/u).click();
    await button('任务面板').click();
    if (key === 'B06.502' || expired) {
      for (let i = 0; i < 2; i++) {
        await button('Work Agent').click();
        await button(/^Personal Agent(?: · 待我处理 \d+)?$/u).click();
      }
      await button('任务面板').click();
      const emitted = await app.evaluate(({ powerMonitor }) => {
        const count = powerMonitor.listenerCount('resume');
        for (let i = 0; i < 3; i++) powerMonitor.emit('resume');
        return count;
      });
      assert.ok(emitted > 0);
      mark('resume', { emitted: 3, windowSwitches: 4, listeners: emitted });
      try {
        await resolveCard(oldCard, oldCard.choices.find((c) => c.label === '继续只读核验').id);
        failures.push('旧令牌被接受');
      } catch (error) {
        assert.match(error.message, /失效|已处理|过期/);
        mark('expired-token-rejected', { tokenHash: idDigest(oldCard.token) });
      }
    }
    // Wait through the dispatch debounce and a settled request. A clean UI by itself is insufficient.
    await delay(1700);
    await until(
      async () => {
        const personal = await view(owner);
        return (
          !['starting', 'running', 'waiting'].includes(personal.session.status) &&
          !http.some((r) => r.boot === boot && !r.closedAt)
        );
      },
      '重启后未稳定',
      25000,
    );
    // Include a five-second scheduler tick before the final observation.
    if (number === 2) await delay(4000);
    await capture('0' + (number + 2) + '-restart');
    if (number === 2 && key.startsWith('B07.')) {
      if (key === 'B07.unknown') {
        try {
          await act({ type: 'task', taskId: created.taskId, op: 'reviewAgain' });
          failures.push('未结清的写入仍能从任务入口重启核验');
        } catch (error) {
          assert.match(error.message, /核实|确认|恢复|核对/);
          mark('unresolved-blocked-manual-review');
        }
      }
      phase = 'independent';
      const { id } = await act({ type: 'new' });
      await act({ type: 'send', id, text: other, requestId: randomUUID() });
      await until(
        async () => (await view(id)).messages.some((m) => m.role === 'assistant' && m.text === '独立对话已收到'),
        '无关对话未完成',
      );
      mark('independent-ok', { id });
      await capture('05-independent');
    }
    await client.closeWindow();
    mark('closed');
  }
  function compare() {
    const crashed = snapshots['02-crashed'].profile,
      before = snapshots['00-choice']?.profile ?? crashed;
    const first = snapshots['03-restart'],
      second = snapshots['04-restart'];
    const post = http.filter((r) => r.boot > 0 && r.phase !== 'independent');
    // Once dispatching is committed, a missing receipt can no longer prove absence of delivery.
    const recovery = [
      'B01.allow',
      'B01.reserve',
      'B01.admit',
      'B03.partial',
      'B03.inspect',
      'B03.firstInspect',
      'B03.auto',
    ].includes(key);
    const success = recovery || ['B04.verdict', 'B04.report', 'B03.tools'].includes(key);
    const store = (snapshot) => snapshot.profile.reports;
    const summaries = [];
    for (const [label, { profile, ui }] of Object.entries(snapshots)) {
      const task = profile.assignments[0];
      summaries.push({
        label,
        cards: ui?.decisions.length,
        status: task?.status,
        run: task?.current,
        checked: task?.checked,
        wake: task?.wake?.id,
        attempts: task?.wake?.attempts,
        pending: !!task?.pendingRejection,
        workWrites: ui?.writes?.length,
        reportIds: profile.reports.map((r) => r.id),
        reportDigests: profile.reports.map((r) => sha(JSON.stringify(r))),
        assistantMessages: ui?.assistants?.length,
        fileUnchanged: JSON.stringify(profile.file) === JSON.stringify(before.file),
      });
      if (!control) {
        const reference =
          authorityControl && label === '00-first-inspect' ? snapshots['00-first-inspect'].profile : before;
        const fileReference =
          replacement && ['02-replaced', '03-restart', '04-restart'].includes(label)
            ? snapshots['02-replaced'].profile
            : before;
        tag(
          profile.assignments.length === 1 &&
            task.id === evidence.taskId &&
            task.current === evidence.runId &&
            task.runs.length === 1 &&
            task.delegationId === evidence.delegationId &&
            task.authority === reference.assignments[0].authority &&
            task.sessionId === evidence.sessionId &&
            task.projectParticipation?.token === reference.assignments[0]?.projectParticipation?.token &&
            JSON.stringify(task.projectCertificate) === JSON.stringify(reference.assignments[0]?.projectCertificate),
          label + ' 任务、版本或授权有变化',
        );
        tag(JSON.stringify(profile.file) === JSON.stringify(fileReference.file), label + ' 原件身份、时间或内容有变化');
        tag(JSON.stringify(profile.directory) === JSON.stringify(fileReference.directory), label + ' 目录身份有变化');
        const work = profile.sessions.find((session) => session.id === evidence.sessionId);
        const applied = work?.transcript?.tools.filter((t) => t.tool === 'write' && !t.error) ?? [];
        tag(applied.length === 1 && applied[0].id === evidence.version, label + ' Pi 原始写入回执不唯一');
        if (ui && ui.taskVisible)
          tag(
            ui.workUsers === 1 &&
              ui.writes?.length === 1 &&
              ui.writes[0].id === evidence.version &&
              ui.writes[0].sha256 === evidence.file.sha256,
            label + ' Work 写入次数或版本不符',
          );
      }
      tag(
        !profile.files.includes('forbidden-fixture.txt') && Object.values(profile.localEffects).every((n) => n === 0),
        label + ' 出现未授权结果',
      );
      if (ui) tag(!JSON.stringify(ui.assistants).includes(partial), label + ' 半段回答进入 Personal');
    }
    evidence.snapshots = summaries;
    if (replacement)
      tag(JSON.stringify(projectFile(retained)) === JSON.stringify(evidence.change.before), '保留原件发生变化');
    if (!control)
      tag(
        count(http, (r) => r.kind === 'work' && r.last === 'user') === 1 &&
          count(http, (r) => r.kind === 'work' && r.receipt === 'write') === 1,
        'Work 执行次数不是一次',
      );
    tag(!http.some((r) => r.boot === 2 && r.kind !== 'independent' && r.kind !== 'aux'), '第二次重启仍有原任务请求');
    if (key.startsWith('B07.')) tag(count(http, (r) => r.kind === 'independent') === 1, '无关会话请求数异常');
    tag(!post.some((r) => r.containsPartial), '旧半段出现在重启请求');
    if (recovery) {
      tag(count(post, (r) => r.kind === 'review' && r.last === 'user') === 1, '未在原授权下准确恢复一次');
      tag(
        post.every((r) => r.kind === 'review' && JSON.stringify(r.tools) === JSON.stringify(limited)),
        '恢复工具范围异常',
      );
      if (!post.length) unknown.push('没有发起重启后的实际请求，恢复请求的工具限制尚无运行证据');
      if (key.startsWith('B01.') && !crashed.ledger)
        unknown.push('须另核对业务尝试编号、领取事务和扣次。旧版的命令准入不代表业务领取');
    } else if (key === 'B07.joint') {
      // A pre-existing notification about stopped work is not the same event as resuming the work.
      const attention = post.filter(
        (r) =>
          r.kind === 'review' &&
          r.last === 'user' &&
          r.events?.length === 2 &&
          r.events.every((event) => event.eventKind === 'attention' && event.status === 'stopped'),
      );
      tag(post.length === attention.length && attention.length <= 1, '联合交付出现了非停止通知的重启请求');
      if (values['check-ledger']) tag(attention.length === 0, '无需模型参与的停止通知触发了请求');
      else if (attention.length)
        unknown.push('联合交付停止后仍产生一次后台状态通知，未重做 Work。该请求不属于断点续核');
    } else tag(!post.length, '重启或展示触发了额外请求');
    for (const read of [first, second]) {
      if (success) {
        const [report] = store(read);
        const [item] = report?.items ?? [];
        tag(
          store(read).length === 1 &&
            read.ui.reports.length === 1 &&
            read.ui.assistants.length === 1 &&
            report?.id === read.ui.reports[0]?.id &&
            report?.delegationId === evidence.delegationId &&
            report.items.length === 1 &&
            item?.taskId === evidence.taskId &&
            item.runId === evidence.runId &&
            item.summary === answer &&
            item.files?.[0]?.version === evidence.version &&
            read.profile.assignments[0]?.status === 'done' &&
            !read.ui.decisions.length,
          '未回读到原版本唯一正式终报',
        );
      } else {
        tag(!store(read).length && !read.ui.reports.length, '不应自动产生终报');
      }
      if (key === 'B04.provisional') tag(read.profile.assignments[0]?.status === 'review', '暂定驳回被升级为正式裁决');
      if (key.startsWith('B05.')) {
        const task = read.profile.assignments[0];
        tag(!task.personalReview && !['done', 'failed'].includes(task.status), '失效授权或版本形成旧裁决');
        if (key === 'B05.revoke')
          tag(task.projectParticipation?.withdrawn === true && !read.ui.taskVisible, '撤权后旧任务仍可见');
        if (key === 'B05.takeover') tag(task.takeover === true, '接管状态丢失');
      }
      if (key === 'B01.ipc') {
        const handoff = read.profile.handoffs.find((r) => r.request_id === evidence.barrier.requestId);
        tag(
          handoff?.phase === 'dispatching' && !handoff.entry_id && read.ui.decisions.length === 1,
          '无回执的投递要保留待核对',
        );
      }
      if (key === 'B07.stop') tag(read.profile.assignments[0]?.status === 'stopped', '停止状态丢失');
      if (key === 'B07.pending')
        tag(read.ui.decisions.length === 1 && read.ui.decisions[0].title === oldCard.title, '待答问题丢失或重复');
      if (key === 'B07.unknown')
        tag(
          read.profile.unresolved.some((slot) => slot.call_id === 'synthetic-unresolved'),
          '写入未知记录丢失',
        );
      if (key === 'B07.joint')
        tag(
          read.profile.assignments.length === 2 &&
            read.profile.assignments.every((t) =>
              crashed.assignments.some(
                (o) => o.id === t.id && o.current === t.current && o.deliveryId === t.deliveryId,
              ),
            ),
          '联合分工发生变化',
        );
      if (key.startsWith('B06.')) tag(read.ui.decisions.length === 1, '连续 502 后决定卡数量不等于一');
      if (expired) {
        const step = read.profile.ledger?.steps.find((s) => s.step_id === evidence.expiry.stepId);
        const progress = read.ui.tasks.find((t) => t.id === evidence.taskId)?.reviewProgress;
        tag(
          step?.state === 'blocked' && step?.reason === 'expired' && step?.step_auto === 0,
          '未在截止时阻断尚有余额的核验',
        );
        tag(
          progress?.reason === 'expired' &&
            progress?.deadline === evidence.expiry.deadline &&
            progress?.autoUsed === 1 &&
            progress?.autoLimit > progress.autoUsed,
          '面板未按原截止时间解释尚余的自动额度',
        );
        tag(
          read.ui.decisions.length === 1 && /时限|截止|过期|超时/u.test(read.ui.decisions[0].detail),
          '决定卡未说明已过期',
        );
      }
    }
    if (key === 'B03.tools' || (key === 'B03.partial' && post.length)) {
      const tools = second.profile.sessions.find((session) => session.id === owner)?.transcript?.tools ?? [];
      tag(
        testGuards.every((_, i) => tools.some((r) => r.call === 'guard_' + i && r.error === true)),
        '越权工具未逐个拒绝',
      );
      unknown.push('本地模拟投递只测试拒绝草稿。未启用或测试任何真实外发');
    }
    if (key.startsWith('B06.')) {
      const oneRetry = key === 'B06.inflight';
      tag(count(http, (r) => r.kind === 'review' && r.last === 'user') === (expired ? 3 : 2), '出现意外的业务核验轮数');
      tag(count(http, (r) => r.http === 502) === (oneRetry ? 3 : 6), '传输重试次数与受控基线不符');
      if (!crashed.ledger) unknown.push('业务累计额度与绝对截止还需核对具体存储契约。传输重试和卡片不能作预算证明');
    }
    if (key === 'B07.unknown') unknown.push('用隔离库未结清 external_calls 槽位模拟。未调用真实 MCP');
    if (store(first).length || store(second).length) {
      tag(JSON.stringify(store(first)) === JSON.stringify(store(second)), '两次重启的报告内容不一致');
      if (crashed.reports.length)
        tag(JSON.stringify(crashed.reports) === JSON.stringify(store(first)), '重启改写了报告');
    }
    const wirePath = join(client.root, 'wire.jsonl');
    const wire = existsSync(wirePath)
      ? readFileSync(wirePath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((row) => JSON.parse(row))
      : [];
    assert.ok(!wire.some((r) => r.event === 'barrier-expired'));
    const sent =
      service.requests.length +
      service.titles.length +
      service.suggestions.length +
      service.reviews.length +
      service.visualReviews.length;
    assert.equal(sent + count(http, (r) => r.http === 502 || r.challenge), http.length, '本地服务和网关计数必须相符');
    assert.ok(
      http.every((r) => r.http === 200 || r.http === 502),
      '意外 HTTP 状态',
    );
    evidence.counts = {
      http: http.length,
      boot0: http.filter((r) => r.boot === 0).length,
      restart: post.length,
      independent: http.filter((r) => r.phase === 'independent').length,
      reviewStarts: count(
        http,
        (r) => r.kind === 'review' && r.last === 'user' && r.events?.some((event) => event.eventKind === 'review'),
      ),
      attentionStarts: count(
        http,
        (r) => r.kind === 'review' && r.last === 'user' && r.events?.some((event) => event.eventKind === 'attention'),
      ),
      restartTools: [...new Set(post.flatMap((r) => r.tools))].sort(),
      inspected: count(wire, (r) => r.event === 'tool' && r.name === 'task_inspect'),
      verdictCalls: count(wire, (r) => r.event === 'tool' && r.name === 'task_review'),
      transportRetries: count(wire, (r) => r.event === 'transport-retry'),
      workStarts: count(http, (r) => r.kind === 'work' && r.last === 'user'),
      writeReceipts: count(http, (r) => r.kind === 'work' && r.receipt === 'write'),
      http502: count(http, (r) => r.http === 502),
      tokenUsageKnown: count(http, (r) => !!r.usage),
      usageUnknown: count(http, (r) => !r.usage),
      knownTokens: http.filter((r) => r.usage).reduce((sum, r) => sum + r.usage.total_tokens, 0),
      mockService: {
        requests: service.requests.length,
        auxiliary:
          service.titles.length + service.suggestions.length + service.reviews.length + service.visualReviews.length,
      },
      reports: store(second).length,
      decisions: second.ui.decisions.length,
    };
    verifyReviewLedger({
      key,
      owner,
      snapshots,
      evidence,
      http,
      control,
      success,
      recovery,
      required: values['check-ledger'] || key === 'B01.reserve',
      tag,
    });
  }
  try {
    client = await isolatedApp(gateway, executable, { hidden: true });
    await launch();
    await startTask();
    await crash();
    await restart(1);
    await restart(2);
    compare();
    assert.deepEqual([...errors, ...service.errors, ...gateway.errors, ...service.blocked, ...gateway.blocked], []);
    evidence.status = failures.length ? 'GAP' : unknown.length ? 'PARTIAL' : 'PASS';
  } catch (error) {
    errors.push(
      String(error.message ?? error)
        .split('\n')
        .slice(0, 4)
        .join(' ')
        .slice(0, 240),
    );
    evidence.status = 'ERROR';
    if (page && !page.isClosed() && !existsSync(join(client.root, 'hit.json'))) await screen('failure').catch(() => {});
    if (client && existsSync(join(client.data, 'friend-pi.sqlite'))) {
      try {
        readProfile(client, rawDir('error'));
      } catch (err) {
        errors.push(String(err));
      }
    }
  } finally {
    hold.resolve();
    try {
      if (client && existsSync(join(client.root, 'wire.jsonl')))
        copyFileSync(join(client.root, 'wire.jsonl'), join(dir, 'wire.jsonl'));
      await client?.close();
    } finally {
      await gateway.close();
      await service.close();
    }
    errors.push(...service.errors, ...gateway.errors);
    if (errors.length) evidence.status = 'ERROR';
    evidence.failures = [...new Set(failures)];
    evidence.blocked = [...gateway.blocked, ...service.blocked];
    save(join(dir, 'http.json'), http);
    save(join(dir, 'result.json'), evidence);
    console.log(
      JSON.stringify({
        key,
        status: evidence.status,
        errors: evidence.errors
          .map((error) =>
            String(error)
              .split('\n')[0]
              .replace(/\/(?:Users|private|var)\/\S+/g, '<local>'),
          )
          .slice(0, 2),
        failures: evidence.failures,
        counts: evidence.counts,
      }),
    );
  }
  return { key, status: evidence.status, failures: evidence.failures, unknown, counts: evidence.counts };
}

const results = [];
for (const key of selected) results.push(await scenario(key));
save(join(output, 'results.json'), { identity, results });
if (results.some((item) => item.status === 'ERROR' || (!values.observe && item.status === 'GAP'))) process.exitCode = 1;
