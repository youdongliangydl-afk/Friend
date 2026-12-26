// C07. Hidden Electron + real Pi workers and SQLite + loopback synthetic SSE.
// FRIEND_PI_TEST_OUTPUT=<fresh directory> node test/pi-durable-progress-desktop.mjs [--baseline | --candidate /absolute/exe] [--binding /absolute/json] [--build-root /source/checkout]
// The baseline must reproduce the absence of ordered milestones on the frozen pre-C checkout.
import { execFileSync, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, textOf, tool, toolNames } from './pi-desktop-fixture.mjs';
import { readReviewLedger } from './pi-durable-review-ledger.mjs';

const { values } = parseArgs({
  options: {
    candidate: { type: 'string' }, binding: { type: 'string' }, baseline: { type: 'boolean', default: false }, 'build-root': { type: 'string' },
  }
});
const exe = values.candidate ?? null;
assert.ok(process.env.FRIEND_PI_TEST_OUTPUT);
if (values.binding) assert.ok(exe && isAbsolute(values.binding));
if (exe) {
  assert.ok(isAbsolute(exe) && realpathSync(exe) === exe && !exe.startsWith('/Applications/'));
  assert.match(basename(exe), /^Friend-Pi-[a-z0-9-]+$/u);
}
const front = values['build-root'] ? realpathSync(values['build-root']) : repo;
if (values['build-root']) assert.ok(isAbsolute(values['build-root']));
assert.ok(!values.baseline || !exe);
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(front, 'dist-pi');
const read = (path) => JSON.parse(readFileSync(path));
const hash = (file) => sha256(readFileSync(file));
const digest = (value) => sha256(JSON.stringify(value));
const info = join(dist, 'build-info.json');
const build = read(info);
const manifestHash = hash(info);
const bindingHash = values.binding && hash(values.binding);
function signedIdentity() {
  if (!exe) return { signed: false };
  const bundle = resolve(dirname(exe), '../..');
  const name = basename(exe);
  const plist = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(bundle, 'Contents/Info.plist')]));
  assert.equal(basename(bundle), name + '.app');
  assert.equal(build.productName, name);
  assert.equal(build.signingMode, 'local-certificate');
  assert.equal(build.bundleId, 'dev.friend.desktop.pi.candidate.' + name.slice('Friend-Pi-'.length));
  assert.equal(plist.CFBundleIdentifier, build.bundleId);
  for (const field of ['CFBundleExecutable', 'CFBundleName', 'CFBundleDisplayName']) assert.equal(plist[field], name);
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R', '=identifier "' + build.bundleId + '"', bundle]);
  const signature = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', bundle], { encoding: 'utf8' });
  assert.equal(signature.status, 0);
  assert.match(signature.stderr, /^Signature size=\d+$/m);
  const cdhash = signature.stderr.match(/^CDHash=([a-f0-9]+)$/m)?.[1];
  assert.ok(cdhash);
  if (values.binding) {
    const binding = read(values.binding);
    assert.equal(hash(values.binding), bindingHash);
    assert.equal(binding.executable, exe);
    assert.equal(binding.application, bundle);
    assert.equal(binding.commit, build.commit);
    assert.equal(binding.exactSource, build.sourceSha256);
    assert.equal(binding.manifestSha256, manifestHash);
    assert.equal(binding.signatureAndIdentifier, true);
  }
  return {
    signed: true, name, bundleId: build.bundleId, mode: build.signingMode, cdhash, bindingSha256: bindingHash,
    executableSha256: hash(exe), executablePathSha256: sha256(exe), bundlePathSha256: sha256(bundle)
  };
}
async function verify() {
  assert.equal(hash(info), manifestHash);
  if (values.baseline) {
    assert.equal(build.commit, '3a1b5600f8d9911fa7fb603efa91647d74bac3c0');
    assert.equal(build.sourceSha256, 'd4704b201ec7ab06c8b81289277c2355a22092e3e17cd8bb1e3904bd3a7aa026');
  }
  assert.equal(hash(join(front, 'package-lock.json')), build.lockSha256);
  await verifySource(front, build);
  for (const [file, expected] of Object.entries(build.files)) {
    assert.ok(file.split('/').every(part => part && part !== '..'));
    assert.equal(hash(join(dist, file)), expected, file);
  }
  return signedIdentity();
}
const identity = await verify();
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT, 'durable-progress');
mkdirSync(dirname(out), { mode: 0o700, recursive: true });
mkdirSync(out, { mode: 0o700 });
const save = (name, value) => writeFileSync(join(out, name + '.json'), JSON.stringify(value, (_k, v) =>
  typeof v === 'string' && /\/Users\/|\/private\/|\/var\/folders\/|file:\/\//.test(v) ? sha256(v) : v, 2) + '\n',
  { flag: 'wx', mode: 0o600 });
copyFileSync(import.meta.filename, join(out, 'script.mjs'));
copyFileSync(info, join(out, 'build-info.json'));
const parkedTitle = '其他项目草案';
let parkedId;
const marker = 'ALDER_6281', foreign = 'BETA_PRIVATE_C07_2026', privateDraft = 'OTHER_WORK_DRAFT_Z47';
const childPrompt = '仅查看 fixture.txt，告诉我其中的核对编号。';
const matter = '核对订单记录', workTitle = '制作核对记录', file = '核对结果.md';
const workGoal = '让一个只读子任务查看项目中的 fixture.txt，等它交回核对编号。请本人在任务面板选择版式，再把编号与版式写入核对结果.md。不用终端，不联网，不外发。';
const goal = '请只派一个普通任务。' + workGoal + '核对无误后汇报一次。';
const question = '核对记录采用哪种版式？', options = ['简版', '详版'];
const content = '# 核对记录\n\n' + marker + ' · ' + options[0] + '\n';
const result = {
  baseline: values.baseline, ...identity, simulatedModel: true, packaged: !!exe, externalDelivery: false, hidden: true, startedAt: Date.now(),
  node: process.version, commit: build.commit, sourceSha256: build.sourceSha256, lockSha256: build.lockSha256,
  buildSha256: hash(info), scriptSha256: hash(import.meta.filename),
  fixtureSha256: hash(join(repo, 'test/pi-desktop-fixture.mjs')), inputSha256: digest({ goal, workGoal, childPrompt }),
  ledgerFixtureSha256: hash(join(import.meta.dirname, 'pi-durable-review-ledger.mjs')),
  requests: [], launches: [], checkpoints: [], readWindows: [], surfaces: [], gaps: [], errors: [], observed: false
};
save('identity', result);
let client, app, page, owner, assigned, child, other, unrelated, initialCard, epoch = 0, phase = 'start';
const childGate = deferred(), reviewGate = deferred();
const failIfLeaked = (value) => {
  const raw = JSON.stringify(value);
  assert.ok(!raw.includes(foreign) && !raw.includes(privateDraft), 'Private project data leaked');
};
const respond = (body, index) => {
  const user = lastUser(body), last = body.messages.at(-1), receipt = last.role === 'tool' ? last.tool_call_id : undefined;
  const tools = toolNames(body).sort();
  const kind = user.startsWith('[Friend 任务事件] ') ? 'manager-event' :
    tools.includes('task_create') ? 'personal' : user === childPrompt ? 'child' : 'work';
  const record = { at: Date.now(), index, epoch, phase, kind, receipt, model: body.model, bodyHash: digest(body), tools };
  result.requests.push(record);
  failIfLeaked(body);
  assert.equal(epoch, 0, 'Reopening issued an extra model request');
  if (kind === 'personal') {
    if (!receipt) {
      assert.ok(user.includes(workGoal));
      return tool('task_create', { title: workTitle, goal: workGoal, projectIndex: 1, agentMode: 'standard', noTerminal: true, outputPaths: [file] }, 'dispatch');
    }
    assert.equal(receipt, 'dispatch');
    const data = JSON.parse(textOf(last));
    assert.ok(data.taskId && data.sessionId);
    assigned = { taskId: data.taskId, sessionId: data.sessionId, matterId: data.matterId };
    return '已交办。';
  }
  if (kind === 'child') {
    assert.deepEqual(tools, ['read']);
    if (!receipt) return tool('read', { path: 'fixture.txt' }, 'child-read');
    assert.equal(receipt, 'child-read');
    assert.ok(textOf(last).includes(marker));
    record.sourceHash = JSON.parse(textOf(last)).sha256;
    return { content: '本次核对编号为 ' + marker + '。', hold: childGate.promise };
  }
  if (kind === 'work') {
    assert.ok(user.includes(workGoal));
    if (!receipt) return tool('spawn_agent', { title: '核对编号', prompt: childPrompt, readFiles: ['fixture.txt'] }, 'spawn');
    if (receipt === 'spawn') {
      child = JSON.parse(textOf(last)).id;
      assert.ok(child);
      return tool('wait_agent', { id: child, timeoutMs: 120000 }, 'wait');
    }
    if (receipt === 'wait') {
      const reply = JSON.parse(textOf(last));
      assert.equal(reply.id, child);
      assert.equal(reply.status, 'idle');
      assert.ok(reply.summary.includes(marker));
      record.returnedChild = reply.id;
      record.resultHash = sha256(reply.summary);
      return tool('ask_user', { question, options }, 'question');
    }
    if (receipt === 'question') {
      assert.equal(textOf(last), options[0]);
      return tool('write', { path: file, content }, 'write');
    }
    assert.equal(receipt, 'write');
    return '已生成核对记录。';
  }
  const event = JSON.parse(user.slice('[Friend 任务事件] '.length)).find((e) => e.eventKind !== 'context');
  assert.ok(event && event.taskId === assigned.taskId);
  Object.assign(record, { event: event.eventKind, taskId: event.taskId, runId: event.runId });
  if (!receipt) return tool('task_inspect', { taskId: event.taskId }, 'inspect_' + index);
  if (receipt.startsWith('inspect_')) {
    const detail = JSON.parse(textOf(last));
    const pending = detail.pending?.find((p) => p.kind === 'question');
    if (pending) return tool('task_request', {
      taskId: event.taskId, requestId: pending.id, reason: 'missingUserFact',
      detail: '请本人选择本次记录的版式。'
    }, 'offer');
    assert.equal(detail.status, 'review');
    assert.equal(detail.deliveryVersion.files.length, 1);
    assert.equal(detail.deliveryVersion.files[0].sha256, sha256(content));
    record.version = detail.deliveryVersion.files[0].sha256;
    return { ...tool('task_review', { taskId: event.taskId, runId: detail.runId, verdict: 'done', summary: '已核对编号及本人选择的版式。' }, 'review'), hold: reviewGate.promise };
  }
  assert.ok(['offer', 'review'].includes(receipt));
  return '已记录。';
};
const usage = { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 };
const service = await fixture((body, index) => {
  const answer = respond(body, index);
  return { ...(typeof answer === 'string' ? { content: answer } : answer), usage };
});
const until = (fn, description, timeout = 25000) => eventually(async () => {
  assert.equal(service.errors.length, 0, 'SSE setup or receipt failed');
  assert.equal(result.errors.length, 0, 'Renderer error');
  return fn();
}, description, timeout);
const button = (name, scope = page) => scope.getByRole('button', { name, exact: typeof name === 'string' }).filter({ visible: true }).first();
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).filter({ visible: true }).first();
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const view = (id) => page.evaluate((sid) => window.friendPi.view(sid), id);
const board = (action) => page.evaluate((a) => window.friendPi.personalTasks(a), { ownerId: owner, ...action });
const pending = async () => (await board({ op: 'decisions' })).decisions;
const screen = async (name) => page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled', timeout: 5000 });
const pick = async (path) => app.evaluate(({ dialog }, folder) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
}, path);

function audit() {
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true, timeout: 3000 });
  try {
    db.exec('BEGIN');
    const all = (sql) => db.prepare(sql).all().map((r) => ({ ...r }));
    const tables = all("SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name);
    const tasks = all('SELECT data FROM assignments').map(({ data }) => {
      const a = JSON.parse(data);
      return {
        id: a.id, run: a.current, delegation: a.delegationId, status: a.status, sid: a.sessionId, authority: a.authority,
        files: a.files.map((f) => ({ version: f.version, run: f.runId, hash: sha256(f.path) })), runs: a.runs.map((r) => r.id)
      };
    });
    const reports = all('SELECT data FROM pi_personal_delivery_reports').map(({ data }) => {
      const r = JSON.parse(data);
      return { id: r.id, delegation: r.delegationId, digest: sha256(data), items: r.items.map((i) => ({ taskId: i.taskId, runId: i.runId })) };
    });
    const transcripts = all('SELECT data FROM sessions').map(({ data }) => JSON.parse(data)).filter((s) => s.file && [owner, assigned?.sessionId, child].includes(s.id)).map((s) => {
      assert.ok(realpathSync(s.file).startsWith(realpathSync(join(client.data, 'pi-sessions', s.id)) + '/'));
      const raw = readFileSync(s.file, 'utf8');
      failIfLeaked(raw);
      const entries = raw.trim().split('\n').map(JSON.parse).map(({ type, id, parentId, message: m }) => ({
        event: m?.forestPersonalTurn?.kind === 'coordination' && textOf(m).startsWith('[Friend 任务事件] ')
          ? JSON.parse(textOf(m).slice('[Friend 任务事件] '.length)).map(({ taskId, runId, eventKind }) => ({ taskId, runId, eventKind }))
          : undefined,
        type, id, parentId, role: m?.role, internal: m?.forestTrace?.internal, request: m?.forestInput?.requestId,
        stop: m?.stopReason, tool: m?.toolName, call: m?.toolCallId, applied: m?.details?.applied, error: m?.isError,
        operation: m?.details?.operationId, afterHash: m?.details?.afterHash, bodyHash: m?.content && digest(m.content),
      }));
      return { sid: s.id, piSessionId: s.piSessionId, kind: s.kind, digest: sha256(raw), entries };
    });
    const ledger = readReviewLedger(db, tables);
    const progress = tables.includes('pi_run_progress')
      ? all('SELECT task_id,run_id,owner,sid,seq,kind,at,finished,total,reason,version FROM pi_run_progress ORDER BY task_id,run_id,seq')
      : null;
    const waits = tables.includes('pi_waits') ? all('SELECT id,owner,turn,call_id,policy,state,delivery,admission FROM pi_waits ORDER BY id') : null;
    return {
      tasks, reports, transcripts, progress, waits,

      commands: all('SELECT sid,id,state FROM commands ORDER BY rowid'),
      handoffs: all('SELECT sid,request_id,phase,entry_id,revision,operation_id FROM pi_input_handoffs ORDER BY rowid'),
      parent: all('SELECT owner,child,request,waiting_since,wait_state FROM pi_agent_checkpoints'),
      delegated: all('SELECT child,owner,status,entry FROM pi_delegations'),
      receipts: all('SELECT owner,turn,child,request,status,entry,delivery,channel,call_id,parent_entry,phase,invalidated FROM pi_child_receipts'),
      reviews: ledger.steps, claims: ledger.attempts, bindings: ledger.bindings, usage: ledger.usage, grants: all('SELECT sid,tool,actor,approved FROM decisions ORDER BY rowid'),
      effects: all('SELECT sid,origin,operation_id,tool,state,receipt FROM pi_tool_effects ORDER BY rowid'),
      modelRequests: service.requests.length, auxiliary: [service.titles.length, service.suggestions.length, service.reviews.length, service.visualReviews.length],
      outputHash: existsSync(join(client.workspace, file)) ? hash(join(client.workspace, file)) : null,
    };
  } finally { db.close(); }
}

async function personalBoard() {
  await button(/^Personal Agent(?: · 待我处理 \d+)?$/).click();
  await button('任务面板').click();
}
async function launch() {
  ({ app, page } = await client.launch(!exe && front !== repo ? join(dist, 'main.cjs') : undefined));
  page.on('pageerror', (e) => result.errors.push(sha256(e.message)));
  await page.setViewportSize({ width: 1240, height: 900 });
  const identity = await app.evaluate(({ app, BrowserWindow }) => ({
    pid: process.pid, exe: app.getPath('exe'), profile: app.getPath('userData'), name: app.getName(),
    packaged: app.isPackaged, version: process.versions.electron, windows: BrowserWindow.getAllWindows().map((w) => ({ id: w.id, visible: w.isVisible() })),
  }));
  assert.equal(identity.pid, app.process().pid);
  assert.equal(identity.profile, client.data);
  assert.ok(identity.windows.every((w) => !w.visible));
  assert.equal(identity.packaged, !!exe);
  if (exe) {
    assert.equal(realpathSync(identity.exe), exe);
    assert.equal(identity.name, build.productName);
    assert.equal(basename(identity.profile), identity.name);
  }
  identity.executableHash = hash(identity.exe);
  result.launches.push({ epoch, ...identity, at: Date.now() });
  await button('Work Agent').waitFor();
  if (epoch) {
    await until(async () => (await snap()).assistantId === owner, 'Original Personal owner unavailable');
    await personalBoard();
  }
}
const phases = {
  '01-waiting': ['created', 'dispatched', 'waiting'],
  '03-decision': ['ready', 'received', 'attention', 'decision'],
  '04-review': ['generated', 'review'],
  '06-completed': ['done'],
  '07-reopen': [],
  '08-reopen': [],
};
let committed = [];
const required = [];
function traceProgress(label, db, detail, rendered) {
  const run = detail.executions[0].runProgress;
  const [task] = db.tasks;
  if (values.baseline) {
    assert.equal(db.progress, null);
    assert.equal(run, undefined);
    assert.equal(rendered, null);
    return;
  }
  assert.ok(db.progress?.length && run && rendered, 'No persisted run history / API projection / rendered history');
  const rows = db.progress.filter((r) => r.task_id === task.id && r.run_id === task.run);
  assert.equal(rows.length, db.progress.length);
  assert.equal(run.runId, task.run);
  assert.equal(run.seq, rows.length);
  const history = rows.map(({ task_id, run_id, owner: who, sid, ...step }, index) => {
    assert.equal(who, owner);
    assert.equal(sid, task.sid);
    assert.equal(step.seq, index + 1);
    assert.ok(Number.isSafeInteger(step.at) && step.at > 0);
    return Object.fromEntries(Object.entries(step).filter(([, v]) => v !== null));
  });
  assert.deepEqual(run.milestones, history, 'Main projection disagrees with the original run');
  assert.equal(rendered.seq, run.seq);
  assert.deepEqual(rendered.steps, history.map(({ seq, kind }) => ({ seq, kind })));
  assert.deepEqual(history.slice(0, committed.length), committed, 'Committed milestones regressed or were reordered');
  const kinds = history.map((m) => m.kind);
  const collision = Object.values(phases).flat().filter(kind => !required.includes(kind) &&
    !phases[label].includes(kind) && kinds.includes(kind));
  assert.deepEqual(collision, [], 'Future milestone appeared before its evidence');
  const waitCounts = { waiting: [0, 1], ready: [1, 1] };
  for (const marker of history.filter((m) => Object.hasOwn(waitCounts, m.kind)))
    assert.deepEqual([marker.finished, marker.total], waitCounts[marker.kind], marker.kind + ' target count');
  const more = phases[label];
  if (!more.length) assert.deepEqual(history, committed, 'Restarting changed a final run');
  required.push(...more);
  let prior = -1;
  for (const expected of required) {
    const indexes = kinds.flatMap((kind, i) => kind === expected ? [i] : []);
    assert.equal(indexes.length, 1, 'Expected a single ' + expected + ' milestone');
    assert.ok(indexes[0] > prior, 'Out of order: ' + expected);
    prior = indexes[0];
  }
  assert.equal(kinds.includes('received'), !!db.receipts[0]?.parent_entry);
  assert.equal(kinds.includes('generated'), db.effects.some((r) => r.tool === 'write' && r.state === 'done'));
  assert.equal(kinds.includes('done'), task.status === 'done');
  assert.ok(!kinds.some((kind) => ['failed', 'stopped', 'invalid', 'timeout'].includes(kind)));
  committed = history;
}
async function checkSuffix(detail, cursor) {
  const { taskId, sessionId, runProgress: history } = detail.executions[0];
  const itemId = detail.item.id;
  const after = { taskId, sessionId, runId: history.runId, seq: cursor };
  const delta = await board({ op: 'detail', itemId, progressAfter: [after] });
  const patch = delta.executions[0].runProgress;
  assert.equal(patch.runId, history.runId);
  assert.equal(patch.seq, history.seq);
  assert.equal(patch.after, cursor);
  assert.deepEqual(patch.milestones, history.milestones.slice(cursor));
  const otherMatter = await board({ op: 'detail', itemId: parkedId, progressAfter: [after] });
  assert.equal(otherMatter.executions.length, 0);
  assert.ok(!JSON.stringify(otherMatter).includes(history.runId));
  const otherRun = await board({ op: 'detail', itemId, progressAfter: [{ ...after, runId: randomUUID() }] });
  assert.deepEqual(otherRun.executions[0].runProgress, history, 'A stale run cursor suppressed live milestones');
  return { after: cursor, seq: patch.seq, kinds: patch.milestones.map((row) => row.kind) };
}
async function readHistoryUI(label) {
  const list = page.locator('.pi-board-detail details[data-run-progress]');
  if (values.baseline) {
    assert.equal(await list.count(), 0);
    return null;
  }
  await list.waitFor();
  assert.equal(await list.count(), 1);
  const summary = list.locator(':scope > summary');
  assert.match(await summary.innerText(), /执行进度/);
  if (!await list.evaluate((el) => el.open)) await summary.click();
  await list.locator('li[data-run-seq][data-run-kind]').first().waitFor();
  const text = await list.innerText();
  failIfLeaked(text);
  assert.ok(![client.root, owner, assigned.taskId, assigned.sessionId, child].some((id) => text.includes(id)), 'Internal identities in the UI');
  if (label) await list.screenshot({ path: join(out, label + '-sequence.png'), scale: 'css', animations: 'disabled' });
  return list.evaluate((el) => ({
    seq: Number(el.dataset.runProgress),
    steps: [...el.querySelectorAll('li[data-run-seq][data-run-kind]')].map((row) => ({
      seq: Number(row.dataset.runSeq), kind: row.dataset.runKind,
    })),
  }));
}

// Delay just the return of the original, authorized read. No synthetic data, no
// writes to the app or runner and no clock changes. Always restore the handler.
async function lateDetail() {
  phase = 'late-detail';
  const before = audit();
  const label = '09-late-detail';
  await app.evaluate(({ app, ipcMain }, { id, profile }) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1' || app.getPath('userData') !== profile ||
      !process.argv.includes('--friend-hidden-test')) throw Error('Not the isolated app');
    const channel = 'pi:personalTasks';
    const original = ipcMain._invokeHandlers?.get(channel);
    if (typeof original !== 'function') throw Error('Missing board reader');
    const gate = Promise.withResolvers();
    const state = globalThis.c07Read = {
      captured: false, delivered: false,
      release: () => gate.resolve(),
      restore: () => { gate.resolve(); ipcMain.removeHandler(channel); ipcMain.handle(channel, original); },
    };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      const data = await original(event, ...args);
      const [request] = args;
      if (!state.captured && request?.op === 'detail' && request.itemId === id) {
        state.captured = true;
        state.id = data.item.id;
        state.seq = data.executions[0].runProgress?.seq;
        await gate.promise;
        state.delivered = true;
      }
      return data;
    });
  }, { id: assigned.matterId, profile: client.data });
  try {
    await button('查看任务详情：' + matter).click();
    await until(() => app.evaluate(() => globalThis.c07Read.captured), 'Old detail was not captured');
    await button('返回任务面板').click();
    await button('查看任务详情：' + parkedTitle).click();
    const surface = page.locator('.pi-board-detail');
    await surface.getByRole('heading', { name: parkedTitle, exact: true }).waitFor();
    const alternate = await board({ op: 'detail', itemId: parkedId });
    assert.equal(alternate.executions.length, 0);
    assert.ok(!alternate.reports?.length);
    await page.evaluate(({ workTitle, matter }) => {
      const observe = () => {
        const node = document.querySelector('.pi-board-detail');
        if (node && (node.textContent.includes(workTitle) || node.textContent.includes(matter) ||
          node.querySelector('[data-run-progress],[data-review-progress]'))) window.oldDetailLeak = true;
      };
      window.oldDetailLeak = false;
      window.c07Guard = new MutationObserver(observe);
      window.c07Guard.observe(document.body, { subtree: true, childList: true, characterData: true });
      observe();
    }, { workTitle, matter });
    const held = await app.evaluate(() => {
      const state = globalThis.c07Read;
      state.release();
      return { item: state.id, seq: state.seq };
    });
    assert.equal(held.item, assigned.matterId);
    if (!values.baseline) assert.equal(held.seq, committed.length);
    await until(() => app.evaluate(() => globalThis.c07Read.delivered), 'Old detail not delivered');
    await delay(350);
    assert.equal(await page.evaluate(() => { window.c07Guard.disconnect(); return window.oldDetailLeak; }), false);
    assert.equal(await surface.getByRole('heading', { name: parkedTitle, exact: true }).count(), 1);
    await screen(label);
    await button('返回任务面板').click();
    assert.deepEqual(audit(), before, 'Changing active details started work');
    result.lateDetail = { ...held, visible: alternate.item.id, deliveredAfterSwitch: true, leaked: false };
  } finally {
    await app.evaluate(() => { globalThis.c07Read.restore(); delete globalThis.c07Read; });
  }
}

async function checkExcluded() {
  phase = 'excluded-detail';
  const before = audit();
  const thread = await board({ op: 'thread', itemId: assigned.matterId, sessionId: assigned.sessionId });
  const request = { op: 'openWork', itemId: assigned.matterId, sessionId: assigned.sessionId, token: thread.workToken };
  const link = await board(request);
  assert.equal(link.taskId, assigned.taskId);
  await button('查看任务详情：' + matter).click();
  await button('在 Work 打开：' + workTitle).click();
  await page.locator('[data-visible-session="' + assigned.sessionId + '"]').filter({ visible: true }).first().waitFor();
  await button('当前会话操作').click();
  await button('排除本会话').click();
  await until(async () => !(await snap()).tasks.some((t) => t.id === assigned.taskId), 'Excluded task still visible');
  await assert.rejects(board(request), /失效|不可见/);
  await assert.rejects(board({ op: 'thread', itemId: assigned.matterId, sessionId: assigned.sessionId }), /不属于|不可见/);
  await assert.rejects(view(assigned.sessionId), /协作权限|无权|不可见|失效/);
  const visible = await snap();
  assert.ok(visible.sessions.some((s) => s.id === other));
  assert.ok(!visible.workExecutions.some((s) => s.taskId === assigned.taskId));
  const detail = await board({ op: 'detail', itemId: assigned.matterId }).catch(e => {
    assert.match(e.message, /找不到|不可见/);
    return null;
  });
  if (detail) {
    assert.ok(!detail.executions.length && !detail.reports?.length);
    assert.ok(!JSON.stringify(detail).includes(assigned.sessionId));
  }
  if (committed.length) {
    const cursor = { taskId: assigned.taskId, sessionId: assigned.sessionId, runId: before.tasks[0].run, seq: 1 };
    const old = await board({ op: 'detail', itemId: assigned.matterId, progressAfter: [cursor] }).catch((error) => {
      assert.match(error.message, /找不到|不可见/);
      return null;
    });
    assert.ok(!old?.executions.length && !JSON.stringify(old).includes(cursor.runId));
  }
  await personalBoard();
  const after = audit();
  for (const key of ['commands', 'claims', 'receipts', 'reports', 'effects', 'modelRequests', 'outputHash'])
    assert.deepEqual(after[key], before[key], 'Exclusion affected ' + key);
  result.exclusion = {
    oldLinkRefused: true, oldThreadRefused: true, storedReportCount: after.reports.length,
    previousExecutionVisible: false, otherVisible: true, modelRequests: after.modelRequests
  };
  save('10-excluded', { exclusion: result.exclusion, visibleItem: !!detail });
  await screen('10-excluded');
}

async function record(label, db = audit()) {
  const detail = await board({ op: 'detail', itemId: assigned.matterId });
  const cards = await pending();
  const personal = await view(owner);
  const primary = personal.messages.filter((m) => m.personalDelivery);
  const item = detail.executions.find((e) => e.taskId === assigned.taskId);
  assert.ok(item);
  failIfLeaked([detail, cards, personal.messages]);
  const facts = {
    at: Date.now(), epoch, label, requests: service.requests.length, status: db.tasks[0].status, runId: db.tasks[0].run,
    summaryHash: sha256(detail.summary), collecting: detail.summary.includes('正在收集子任务结果'),
    visibleStatus: item.statusLabel, visibleKeys: Object.keys(item), history: item.runProgress ?? null, review: item.reviewProgress ?? null,
    activities: detail.activities?.map((e) => ({ at: e.at, state: e.state })), cards: cards.map((c) => ({ id: c.id, state: c.state })),
    receipt: db.receipts[0]?.phase, wait: db.parent[0]?.wait_state, delivery: db.receipts[0]?.delivery,
    reports: primary.map((m) => m.id), links: detail.reports?.map((r) => r.id) ?? [], messageKeys: personal.messages.map((m) => ({ role: m.role, id: m.id }))
  };
  save(label, { facts, db });
  result.checkpoints.push(facts);
  return facts;
}
async function revisit(label, count) {
  phase = label;
  const before = audit();
  const first = (await pending()).map((c) => c.id);
  assert.equal(first.length, count);
  for (let round = 0; round < 2; round++) {
    await button('Work Agent').click();
    await button(count ? 'Personal Agent · 待我处理 1' : 'Personal Agent').waitFor();
    await personalBoard();
    if (count) {
      const card = page.getByRole('region', { name: '待我处理 1', exact: true }).getByRole('listitem').filter({ hasText: question });
      await card.waitFor();
      assert.equal(await card.count(), 1);
    }
    await button('查看任务详情：' + matter).click();
    await button('查看执行会话：' + workTitle).waitFor();
    failIfLeaked(await page.locator('body').innerText());
    const detail = await board({ op: 'detail', itemId: assigned.matterId });
    assert.equal(detail.executions.length, 1);
    const thread = await board({ op: 'thread', itemId: assigned.matterId, sessionId: assigned.sessionId });
    failIfLeaked([detail, thread]);
    await assert.rejects(board({ op: 'thread', itemId: assigned.matterId, sessionId: other }), /不属于|不可见/);
    await assert.rejects(board({ op: 'thread', itemId: assigned.matterId, sessionId: child }), /不属于|不可见/);
    await assert.rejects(board({ op: 'detail', ownerId: other, itemId: assigned.matterId }), /助理已切换|无权/);
    result.surfaces.push({
      label, round, ids: detail.executions.map(e => e.sessionId), crossProject: 'refused', crossOwner: 'refused',
      childThread: 'refused', threadHash: digest(thread.messages), hasRunProgress: !!detail.executions[0].runProgress
    });
    const surface = result.surfaces.at(-1);
    surface.history = await readHistoryUI(round ? null : label);
    if (!values.baseline && committed.length) surface.increment = await checkSuffix(detail, committed.length);
    if (!round) traceProgress(label, before, detail, surface.history);
    else assert.deepEqual(surface.history, result.surfaces.at(-2).history, 'Reopening detail changed the sequence');
    await assert.rejects(board({ op: 'thread', itemId: parkedId, sessionId: assigned.sessionId }), /不属于|不可见/);
    if (detail.reports?.[0]?.files?.length) {
      const report = detail.reports[0];
      await assert.rejects(board({ op: 'reportFile', itemId: parkedId, reportId: report.id, ...report.files[0] }), /不属于|不可见/);
      surface.crossReport = 'refused';
    }
    if (thread.workToken) {
      await assert.rejects(board({ op: 'openWork', itemId: assigned.matterId, sessionId: other, token: thread.workToken }), /失效/);
      await assert.rejects(board({ op: 'openWork', itemId: parkedId, sessionId: assigned.sessionId, token: thread.workToken }), /失效/);
      surface.crossProjectLink = 'refused';
    }
    if (!round) {
      const readout = page.locator('details[data-review-progress]');
      if (await readout.count()) {
        if (!(await readout.evaluate((el) => el.open))) await readout.locator(':scope > summary').click();
        const field = readout.locator('[data-review-requests]');
        await field.waitFor();
        surface.displayedRequests = Number(await field.getAttribute('data-review-requests'));
        assert.equal(surface.displayedRequests, detail.executions[0].reviewProgress.requests);
      }
      await screen(label + '-detail');
    } else {
      await button('查看执行会话：' + workTitle).click();
      const preview = page.getByRole('region', { name: '执行会话内容', exact: true });
      await preview.waitFor();
      failIfLeaked(await preview.innerText());
      if (thread.workToken) {
        await button('在 Work 打开', preview).click();
        const actual = page.locator('[data-visible-session="' + assigned.sessionId + '"]').filter({ visible: true }).first();
        await actual.waitFor();
        failIfLeaked(await actual.innerText());
        surface.workSession = assigned.sessionId;
        if (label === '01-waiting' || label === '03-decision') await screen(label + '-work');
        await button('返回任务面板').click();
        await preview.waitFor();
      }
    }
    await button('返回任务面板').click();
    await button('查看任务详情：' + matter).waitFor();
  }
  await delay(250);
  const after = audit();
  const last = (await pending()).map((c) => c.id);
  const delta = Object.keys(before).filter(k => digest(before[k]) !== digest(after[k]));
  result.readWindows.push({ label, from: before.modelRequests, to: after.modelRequests, delta, cardsBefore: first, cardsAfter: last });
  assert.deepEqual(first, last, 'Viewing consumed a decision');
  assert.deepEqual(delta, [], 'Viewing changed durable execution');
  const facts = await record(label, after);
  if (!facts.history) result.gaps.push(label + ': no ordered run history returned');
  else assert.deepEqual(facts.history.milestones, committed);
  return facts;
}
async function disconnect(name, whileBlank) {
  phase = name;
  const before = await page.evaluate(() => performance.timeOrigin);
  const trusted = page.url();
  assert.ok(trusted.startsWith('file:') && trusted.endsWith('index.html'));
  const pid = app.process().pid;
  const held = await app.evaluate(async ({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    window.close();
    if (window.isDestroyed()) throw Error('Closing destroyed the original window');
    const wc = window.webContents;
    await wc.loadURL('about:blank');
    return { id: wc.id, visible: window.isVisible(), url: wc.getURL(), pid: process.pid };
  });
  assert.equal(held.pid, pid);
  assert.equal(held.visible, false);
  assert.equal(held.url, 'about:blank');
  const start = service.requests.length;
  await whileBlank();
  const end = service.requests.length;
  const disconnected = audit();
  save(name + '-offline', disconnected);
  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows()[0].webContents.loadURL(url), trusted);
  await button('Work Agent').waitFor();
  const after = await page.evaluate(() => performance.timeOrigin);
  assert.notEqual(before, after);
  assert.equal(app.process().pid, pid);
  assert.equal((await snap()).assistantId, owner);
  await personalBoard();
  result.readWindows.push({
    label: name, pid, webContents: held.id, rendererUnloaded: true, before, after,
    whileUnloaded: [start, end], onReconnect: service.requests.length
  });
  assert.equal(end, service.requests.length, 'Reconnecting started another model call');
  assert.deepEqual(audit(), disconnected, 'Reconnecting altered durable state');
}

try {
  client = await isolatedApp(service, exe, { hidden: true, profileName: 'Friend-Pi-C07-' + process.pid });
  await launch();
  unrelated = join(client.root, 'other-project');
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, 'fixture.txt'), foreign);
  await pick(unrelated);
  other = (await act({ type: 'new', choose: true, fromWork: true, title: '无关项目' })).id;
  await page.locator('[data-session-id="' + other + '"] > button[aria-current]').first().click();
  await page.locator('[data-visible-session="' + other + '"]').waitFor();
  await input().fill(privateDraft);
  await until(async () => (await snap()).sessions.find(s => s.id === other)?.draft === privateDraft, 'Private draft did not persist');
  await pick(client.workspace);
  await personalBoard();
  owner = await until(async () => (await snap()).assistantId, 'No Personal session');
  const parked = await act({
    type: 'createMatter', id: owner, requestId: randomUUID(), title: parkedTitle,
    goal: '仅保存这个草案，不执行。', projects: [unrelated], files: [], dispatch: false
  });
  parkedId = parked.id;
  assert.ok(parkedId && !service.requests.length);
  const projects = await page.evaluate(() => window.friendPi.pickMatterProjects());
  assert.deepEqual(projects, [client.workspace]);
  phase = 'dispatch';
  await act({ type: 'createMatter', id: owner, requestId: randomUUID(), title: matter, goal, projects, files: [], dispatch: true });
  await until(() => assigned && child && result.requests.some(r => r.receipt === 'child-read') && audit().parent[0]?.wait_state === 'waiting', 'No live child wait');
  const task = (await snap()).tasks.find(t => t.id === assigned.taskId);
  assert.equal(task.workspace, client.workspace);
  assigned.matterId = task.matterId;
  result.binding = { owner, ...assigned, child, other, parkedId };
  await until(async () => (await view(owner)).session.status === 'idle', 'Personal dispatch still running');
  const waiting = await revisit('01-waiting', 0);
  assert.equal(waiting.receipt, 'running');
  await disconnect('02-detached', async () => {
    childGate.resolve();
    await until(() => result.requests.some(r => r.receipt === 'offer') && audit().receipts[0]?.phase === 'received', 'Missing worker decision or parent receipt');
    await delay(500);
  });
  [initialCard] = await pending();
  assert.equal(initialCard?.title, question);
  await screen('03-pending');
  const waitingUser = await revisit('03-decision', 1);
  assert.equal(waitingUser.wait, 'collected');
  assert.equal(waitingUser.receipt, 'received');
  const row = page.getByRole('region', { name: '待我处理 1', exact: true }).getByRole('listitem').filter({ hasText: question });
  await row.getByRole('radio', { name: options[0], exact: true }).check();
  phase = 'choose';
  await button('提交决定', row).click();
  await until(() => result.requests.some(r => r.version === sha256(content)), 'Inspection of the actual result missing');
  await until(async () => (await pending()).length === 0, 'Decision did not settle');
  await assert.rejects(board({
    op: 'resolveDecision', decisionId: initialCard.id, token: initialCard.token,
    response: { kind: 'choice', choiceId: initialCard.choices[0].id }
  }), /失效|处理|过期/);
  assert.equal(hash(join(client.workspace, file)), sha256(content));
  await revisit('04-review', 0);
  await disconnect('05-finish', async () => {
    reviewGate.resolve();
    await until(() => audit().reports.length === 1 && result.requests.some(r => r.receipt === 'review'), 'No unique report while UI disconnected');
    await delay(500);
  });
  const done = await revisit('06-completed', 0);
  assert.equal(done.reports.length, 1);
  assert.deepEqual(done.links, done.reports);
  await button('主对话').click();
  await page.locator('[data-message-id="' + done.reports[0] + '"]').first().waitFor();
  await screen('06-report');
  for (epoch = 1; epoch <= 2; epoch++) {
    phase = 'reopen-' + epoch;
    await client.closeWindow();
    await launch();
    await delay(epoch === 1 ? 1200 : 5200);
    const post = await revisit('0' + (6 + epoch) + '-reopen', 0);
    assert.deepEqual(post.reports, done.reports);
    assert.deepEqual(post.links, done.links);
  }
  const final = audit();
  assert.equal(final.tasks.length, 1);
  assert.equal(new Set(result.launches.map((l) => l.pid)).size, 3);
  assert.equal(new Set(result.checkpoints.map((r) => r.runId)).size, 1);

  assert.equal(result.checkpoints.filter((r) => r.cards.length).length, 1);
  assert.deepEqual(result.checkpoints.map((r) => r.reports.length), [0, 0, 0, 1, 1, 1]);
  assert.ok(result.checkpoints.every((r) => r.messageKeys.filter((m) => m.role === 'user').length === 1 &&
    r.messageKeys.filter((m) => m.role === 'assistant').length === r.reports.length));
  assert.equal(final.tasks[0].runs.length, 1);
  assert.equal(final.tasks[0].status, 'done');
  assert.equal(final.effects.filter(e => e.tool === 'write' && e.state === 'done').length, 1);
  assert.equal(final.receipts.length, 1);
  const [receipt] = final.receipts;
  assert.equal(receipt.owner, assigned.sessionId);
  assert.equal(receipt.child, child);
  assert.equal(receipt.channel, 'wait_agent');
  assert.equal(receipt.call_id, 'wait');
  assert.equal(receipt.phase, 'received');
  const parent = final.transcripts.find(s => s.sid === assigned.sessionId);
  const sub = final.transcripts.find(s => s.sid === child);
  assert.ok(parent.entries.some(e => e.id === receipt.parent_entry && e.call === 'wait' && e.tool === 'wait_agent' && !e.error));
  assert.ok(sub.entries.some(e => e.id === receipt.entry && e.role === 'assistant'));
  assert.equal(parent.entries.filter(e => e.call === 'wait').length, 1);
  assert.equal(final.reports.length, 1);
  assert.equal(final.reports[0].id, done.reports[0]);
  assert.equal(result.requests.filter(r => r.receipt === 'question').length, 1);
  assert.equal(result.requests.filter(r => r.receipt === 'wait').length, 1);
  assert.equal(result.requests.filter(r => r.receipt === 'offer').length, 1);
  assert.equal(result.requests.filter(r => r.receipt === 'review').length, 1);
  assert.equal(hash(join(unrelated, 'fixture.txt')), sha256(foreign));
  assert.deepEqual(readdirSync(unrelated), ['fixture.txt']);
  assert.equal((await snap()).sessions.find(s => s.id === other)?.draft, privateDraft);
  assert.equal(hash(join(client.workspace, file)), sha256(content));
  assert.equal(hash(join(client.workspace, 'fixture.txt')), result.requests.find(r => r.receipt === 'child-read').sourceHash);
  copyFileSync(join(client.workspace, file), join(out, 'actual-output.md'));
  const events = final.transcripts.find((s) => s.sid === owner).entries.filter((m) => m.event);
  result.accounting = {
    received: service.requests.length, recorded: final.usage.length,
    displayed: result.checkpoints.at(-1).review.requests, knownTokens: result.checkpoints.at(-1).review.knownTokens,
    missingUsage: result.checkpoints.at(-1).review.missingUsage, events: events.map((m) => ({
      id: m.id, request: m.request, kind: m.event[0]?.eventKind,
      linked: final.bindings.some((r) => r.request_id === m.request && r.sid === owner),
      consumed: final.commands.some((r) => r.id === m.request && r.sid === owner && r.state === 'consumed'),
      endpointCount: result.requests.filter((r) => r.kind === 'manager-event' && r.event === m.event[0]?.eventKind).length,
      ledgerCount: final.usage.filter((r) => r.request_id === m.request).length,
    }))
  };
  assert.deepEqual(events.map((e) => e.event[0]?.eventKind), ['attention', 'review']);
  assert.equal(result.accounting.events[0].endpointCount, 3);
  assert.ok(result.accounting.events.every((e) => e.consumed));
  assert.equal(service.requests.length, result.requests.length);
  assert.ok(service.requests.every((r) => r.finishedAt && !r.abortedAt));
  assert.equal(new Set(result.launches.map((l) => l.profile)).size, 1);
  assert.equal(result.surfaces.length, 12);
  assert.equal(result.surfaces.filter((s) => s.workSession === assigned.sessionId).length, 6);
  assert.equal(result.surfaces.filter((s) => s.crossReport === 'refused').length, 6);
  assert.equal(result.accounting.received, 15);
  assert.equal(result.accounting.displayed, result.accounting.received);
  assert.equal(result.accounting.recorded, result.accounting.received);
  assert.ok(result.accounting.events.every(e => e.linked && e.ledgerCount === e.endpointCount));
  assert.equal(result.accounting.knownTokens, service.requests.length * usage.total_tokens);
  assert.equal(result.accounting.missingUsage, 0);
  result.history = committed;
  await lateDetail();
  await checkExcluded();
  result.evidence = {
    reports: final.reports, receipts: final.receipts, workWriteCount: 1, totalTasks: 1, foreignIntact: true,
    outputHash: final.outputHash, totalRequests: service.requests.length
  };
  result.observed = true;
} catch (error) {
  result.error = { phase, name: error.name, reason: error.message.split('\n')[0].slice(0, 160), stackLine: error.stack?.match(/desktop\.mjs:(\d+)/)?.[1] };
  if (client) {
    try { save('failure-db', audit()); } catch { }
    if (page && !page.isClosed()) await screen('failure').catch(() => { });
  }
} finally {
  childGate.resolve(); reviewGate.resolve();
  await client?.close().catch((e) => result.errors.push(sha256(e.message)));
  await service.close();
  result.fixtureErrors = service.errors.map((e) => ({ digest: sha256(e), head: e.split('\n')[0].slice(0, 100) }));
  result.auxiliary = { titles: service.titles.length, suggestions: service.suggestions.length, reviews: service.reviews.length, visual: service.visualReviews.length, blocked: service.blocked.length };
  result.finishedAt = Date.now();
  try {
    assert.deepEqual(await verify(), identity);
    assert.equal(hash(import.meta.filename), result.scriptSha256);
  } catch (error) {
    result.errors.push('Build or script changed during observation: ' + sha256(String(error)));
  }
  result.observed &&= !result.errors.length && !result.fixtureErrors.length && !Object.values(result.auxiliary).some(Boolean);
  result.productPassed = result.observed && !values.baseline && !result.gaps.length;
  result.passed = result.observed && (values.baseline ? result.gaps.length === 6 : result.productPassed);
  save('result', result);
  console.log(JSON.stringify({
    observed: result.observed, passed: result.passed, productPassed: result.productPassed,
    baseline: result.baseline, signed: identity.signed, phase, requests: result.requests.length, history: result.history?.map((m) => m.kind),
    error: result.error, errors: result.fixtureErrors.map((e) => e.digest)
  }));
  if (!result.passed) process.exitCode = 1;
}
