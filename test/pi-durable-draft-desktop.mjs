// Run after npm run build. The only model is the local, deterministic SSE fixture.
// Usage: node test/pi-durable-draft-desktop.mjs [--baseline] [absolute candidate executable]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';
import { deferred, eventually, fixture, isolatedApp, repo, tool, userTexts } from './pi-desktop-fixture.mjs';

const {
  values: { baseline },
  positionals,
} = parseArgs({
  options: { baseline: { type: 'boolean', default: false } },
  allowPositionals: true,
});
assert.ok(positionals.length <= 1 && (!positionals.length || isAbsolute(positionals[0])));
const target = positionals[0] ?? process.env.FRIEND_TEST_CANDIDATE;
const exe = target ? realpathSync(target) : null;
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildFile = join(dist, 'build-info.json');
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const digest = (path) => sha256(readFileSync(path));
const build = read(buildFile);
const buildHash = digest(buildFile);
async function verify() {
  assert.equal(digest(buildFile), buildHash);
  await verifySource(repo, build);
  for (const [name, sum] of Object.entries(build.files)) assert.equal(digest(join(dist, name)), sum, name);
}
await verify();
if (baseline)
  assert.equal(build.sourceSha256, '44bf09073fd715647bcd887fd1559ffefc265a8d91aa33effd252ca1f44d03ee');
if (exe) {
  assert.match(build.productName, /^Friend-Pi-[a-z0-9-]+$/);
  assert.equal(basename(exe), build.productName);
  const bundle = resolve(dirname(exe), '../..');
  assert.equal(basename(bundle), build.productName + '.app');
  const identity = execFileSync(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(bundle, 'Contents/Info.plist')],
    { encoding: 'utf8' },
  ).trim();
  assert.equal(identity, build.bundleId);
  assert.equal(identity, 'dev.friend.desktop.pi.candidate.' + build.productName.slice('Friend-Pi-'.length));
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', bundle]);
}
const parent = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'durable-' + Date.now()));
const out = join(parent, 'durable-draft');
mkdirSync(parent, { recursive: true, mode: 0o700 });
mkdirSync(out, { mode: 0o700 }); // Never replace an earlier run.
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const prompt = '请核对清单';
const queued = '下一轮核对附件中的待办 A03-Q';
const panelPrompt = '每辆车能坐六人，请在任务面板让我选人数，再回答最少需要几辆车。';
const question = '核对哪档人数？';
const options = ['按 30 人', '按 60 人'];
const existing = '未发送的草稿 A03-D';
const late = '取回时补充的内容 A03-L';
const fileName = '待办-A03.txt';
const original = 'ALDER-A03-ORIGINAL';
const replacement = 'BETULA-A03-REPLACEMENT';
const proof = {
  passed: false,
  baseline,
  started: new Date().toISOString(),
  node: process.version,
  sourceSha256: build.sourceSha256,
  lockSha256: build.lockSha256,
  commit: build.commit,
  dirty: build.dirty,
  buildSha256: buildHash,
  scriptSha256: digest(import.meta.filename),
  signingMode: build.signingMode,
  fixtureSha256: digest(join(repo, 'test/pi-desktop-fixture.mjs')),
  product: build.productName,
  bundleId: build.bundleId,
  executable: exe,
  executableSha256: exe && digest(exe),
  fixtureModel: true,
  liveModel: false,
  hidden: true,
  externalDelivery: false,
  cases: [],
  inputs: { prompt, queued, existing, late, fileName, original, replacement, panelPrompt, question, options },
};
const persist = () => save(join(out, 'result.json'), proof);
copyFileSync(buildFile, join(out, 'build-info.json'));
copyFileSync(import.meta.filename, join(out, 'script.mjs'));
persist();

// Wrap the actual renderer IPC once, in the isolated process only. The pre-commit cut is
// synchronous: a marker wakes the parent while SQLite still owns an uncommitted transaction.
// Legacy dequeue uses a single autocommit UPDATE, so pause immediately before that statement.
async function arm(app, config) {
  await app.evaluate(({ ipcMain, app }, cfg) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1' || app.getPath('userData') !== cfg.profile)
      throw Error('Refusing to intercept a non-fixture application');
    const channel = cfg.cut === 'panel' ? 'pi:personalTasks' : cfg.legacy ? 'pi:act' : 'pi:restoreDraft';
    const original = ipcMain._invokeHandlers?.get(channel);
    if (typeof original !== 'function') throw Error('Missing Electron IPC handler ' + channel);
    const fs = process.getBuiltinModule('node:fs');
    const { DatabaseSync, StatementSync } = process.getBuiltinModule('node:sqlite');
    const trace = { channel, calls: [], replies: [] };
    const hold = Promise.withResolvers();
    globalThis.draftTest = { trace, release: hold.resolve };
    function freeze(point, uncommitted) {
      fs.writeFileSync(cfg.marker + '.tmp', JSON.stringify({ at: Date.now(), point, trace, uncommitted }), {
        flag: 'wx',
      });
      fs.renameSync(cfg.marker + '.tmp', cfg.marker);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
      throw Error('Fixture failed to SIGKILL the isolated process at the SQL barrier');
    }
    if (cfg.cut === 'panel') {
      // Stop a *real* panel continuation after admission, before the worker receives it.
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        const value = exec.call(this, sql);
        if (/^\s*COMMIT\b/i.test(sql)) {
          const row = this.prepare('SELECT state FROM commands WHERE sid=? AND id=?').get(cfg.sid, cfg.id);
          if (row?.state === 'queued') freeze('panel-admitted-before-dispatch');
        }
        return value;
      };
      return;
    }
    if (cfg.cut === 'before') {
      if (cfg.legacy) {
        const run = StatementSync.prototype.run;
        StatementSync.prototype.run = function (...args) {
          if (
            trace.calls.length &&
            /^UPDATE commands SET state=/i.test(this.sourceSQL) &&
            args.includes(cfg.id)
          )
            freeze('before-autocommit-update');
          return run.apply(this, args);
        };
      } else {
        const exec = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function (sql) {
          if (trace.calls.length && /^\s*COMMIT\b/i.test(sql) && this.isTransaction) {
            const row = this.prepare('SELECT state,payload FROM commands WHERE sid=? AND id=?').get(
              cfg.sid,
              cfg.id,
            );
            if (row?.payload === null) {
              const data = JSON.parse(this.prepare('SELECT data FROM sessions WHERE id=?').get(cfg.sid).data);
              freeze('before-sqlite-commit', { row, draft: data.draft, restore: data.draftRestore });
            }
          }
          return exec.call(this, sql);
        };
      }
    }
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      const request = cfg.legacy ? args[0] : args[1];
      if (request?.requestId !== cfg.id || (cfg.legacy && request?.type !== 'dequeue'))
        return original(event, ...args);
      trace.calls.push({ at: Date.now(), request });
      const result = await original(event, ...args);
      const reply = { at: Date.now(), result, released: false };
      trace.replies.push(reply);
      if (cfg.cut === 'after' || cfg.cut === 'conflict') await hold.promise;
      reply.released = true;
      return result;
    });
  }, config);
}

async function scenario(cut) {
  const dir = join(out, cut);
  mkdirSync(dir);
  const result = { cut, passed: false, launches: [], normalExits: [], observations: [], errors: [] };
  proof.cases.push(result);
  persist();
  const gate = deferred();
  const panel = cut === 'panel';
  const service = await fixture((_body, index) =>
    panel
      ? index === 0
        ? tool('ask_user', { question, options }, 'durable_panel')
        : '不应重新请求模型。'
      : index === 0
        ? { prefix: '正在核对清单', content: '未停止时才应返回。', hold: gate.promise }
        : '收到核对要求。',
  );
  let client, app, page, sid, target;
  const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
  const button = (name, scope = page) =>
    scope
      .getByRole('button', { name, exact: typeof name === 'string' })
      .filter({ visible: true })
      .first();
  const row = () =>
    panel ? page.locator('.pi-queued-item') : page.locator('.pi-queued-item').filter({ hasText: queued });
  const restore = () => row().getByRole('button', { name: '取回', exact: true });
  const readView = () => page.evaluate((id) => window.friendPi.view(id), sid);
  const trace = () => app.evaluate(() => globalThis.draftTest.trace);
  const release = () => app.evaluate(() => globalThis.draftTest.release());
  const dbState = () => {
    const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true });
    try {
      db.exec('BEGIN');
      const data = JSON.parse(db.prepare('SELECT data FROM sessions WHERE id=?').get(sid).data);
      const commands = db
        .prepare('SELECT id,state,payload FROM commands WHERE sid=? ORDER BY rowid')
        .all(sid);
      const command = commands.find((item) => item.id === target.id);
      assert.ok(command);
      return {
        commands,
        command,
        draft: data.draft ?? '',
        draftRestore: data.draftRestore,
        draftRevision: data.draftRevision,
        file: data.file,
        sessionStatus: data.status,
      };
    } finally {
      db.close();
    }
  };
  async function open() {
    ({ app, page } = await client.launch());
    const launch = await app.evaluate(({ app, BrowserWindow }) => ({
      at: Date.now(),
      pid: process.pid,
      exe: app.getPath('exe'),
      profile: app.getPath('userData'),
      packaged: app.isPackaged,
      name: app.getName(),
      electron: process.versions.electron,
      windows: BrowserWindow.getAllWindows().map((win) => ({
        id: win.id,
        visible: win.isVisible(),
        webContentsId: win.webContents.id,
      })),
    }));
    result.launches.push(launch);
    persist();
    assert.equal(launch.pid, app.process().pid);
    assert.ok(launch.windows.length && launch.windows.every((win) => !win.visible));
    assert.equal(launch.profile, client.data);
    assert.equal(launch.packaged, !!exe);
    page.on('pageerror', (error) => result.errors.push(error.message));
    if (panel) {
      await button(/^Personal Agent(?: · 待我处理 \d+)?$/u).click();
      await button('主对话').click();
    }
    await input().waitFor();
    const current = await page.evaluate(async (isPanel) => {
      const state = await window.friendPi.snapshot();
      return isPanel ? state.assistantId : state.sessions.find((item) => item.kind === 'chat').id;
    }, panel);
    if (!sid) sid = current;
    assert.equal(current, sid);
    if (!panel) await page.locator('.pi-ordinary-chat').waitFor();
  }
  async function quit() {
    const child = app.process();
    const exited = once(child, 'exit');
    await client.closeWindow();
    const [code, signal] = await exited;
    result.normalExits.push({ at: Date.now(), pid: child.pid, code, signal });
    assert.equal(code, 0);
    assert.equal(signal, null);
    assert.equal(page.isClosed(), true);
    app = page = undefined;
  }
  async function capture(name) {
    const db = dbState();
    const view = await readView();
    const dom = {
      draft: await input().inputValue(),
      rows: await row().count(),
      restore: await restore().count(),
      quotes: await page.locator('.pi-quote-preview .pi-quote-excerpt').allTextContents(),
      chips: await page.locator('.pi-draft-chip').allTextContents(),
      status: await page.locator('[data-draft-status], .pi-compose-error, .pi-error').allTextContents(),
      missing: await page.locator('[data-draft-missing]').allTextContents(),
      blocked: await page.locator('.pi-send-button').first().isDisabled(),
    };
    const record = { at: Date.now(), name, dom, db, queue: view.queue, requests: service.requests.length };
    assert.ok(db.file, 'The original Pi transcript must remain bound to this session');
    {
      const file = realpathSync(db.file);
      assert.ok(file.startsWith(client.data + sep));
      const bytes = readFileSync(file);
      record.transcriptSha256 = sha256(bytes);
      writeFileSync(join(dir, name + '.jsonl'), bytes);
      const turns = bytes
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.type === 'message' && entry.message?.role === 'user');
      record.userEntryIds = turns.map((entry) => entry.id);
      assert.equal(turns.length, 1, 'Only the initial user turn may be committed to Pi');
      if (!panel) assert.equal(turns[0].id, target.replyTo.id);
      assert.equal(db.commands.length, 2, 'Recovery must not create a new request');
      assert.equal(db.commands[0].state, 'consumed');
      assert.equal(db.commands[1].id, target.id);
      assert.equal(userTexts({ messages: [turns[0].message] })[0], panel ? panelPrompt : prompt);
      assert.ok(!bytes.includes(queued), 'An unconsumed queue entry was appended as a user turn');
    }
    save(join(dir, name + '.json'), { ...record, view, visible: await page.locator('body').innerText() });
    await page.screenshot({ path: join(dir, name + '.png'), scale: 'css', animations: 'disabled' });
    result.observations.push(record);
    persist();
    return record;
  }
  function checkQueued({ dom, db, queue }) {
    assert.equal(dom.restore, 1);
    assert.equal(dom.draft, existing);
    assert.equal(db.draft, existing);
    assert.equal(db.command.state, 'uncertain');
    assert.equal(JSON.parse(db.command.payload).text, queued);
    assert.deepEqual(queue, [target]);
  }
  function checkRestored({ dom, db, queue }, expected) {
    assert.equal(dom.draft, expected);
    assert.equal(db.draft, expected);
    assert.equal(db.command.payload, null);
    assert.equal(dom.rows, 0);
    assert.deepEqual(queue, []);
    assert.deepEqual(dom.quotes, [prompt]);
    assert.equal(dom.chips.length, 1);
    assert.ok(dom.chips[0].includes(fileName));
    assert.equal(db.draftRestore?.requestId, target.id);
    assert.equal(db.draftRestore?.opId, (result.doubleClick ?? result.barrier).calls[0].request.opId);
    assert.deepEqual(db.draftRestore?.attachments, target.attachments);
    assert.deepEqual(db.draftRestore?.replyTo, target.replyTo);
  }
  function removeFixtureSnapshot() {
    // A04 corruption is confined to this stopped fixture's exact synthetic material.
    const file = join(client.data, 'friend-pi.sqlite');
    assert.ok(!app && client.data.startsWith(client.root + sep));
    assert.equal(realpathSync(file), file);
    assert.equal(result.normalExits.at(-1).pid, result.launches.at(-1).pid);
    const db = new DatabaseSync(file);
    try {
      const ref = target.attachments[0];
      const { changes } = db
        .prepare('DELETE FROM pi_durable_materials WHERE sid=? AND request_id=? AND ref=?')
        .run(sid, target.id, ref);
      assert.equal(changes, 1);
      result.missingSnapshot = { sid, requestId: target.id, ref, changes, at: Date.now() };
    } finally {
      db.close();
    }
  }
  async function checkReplay() {
    const { request } = result.barrier.calls[0];
    const before = dbState();
    const { saved, duplicate } = await page.evaluate(
      async ({ sid, request }) => ({
        saved: await window.friendPi.readDraft(sid, request.opId),
        duplicate: await window.friendPi.restoreDraft(sid, request),
      }),
      { sid, request },
    );
    result.replay = { saved, duplicate };
    for (const record of [saved, duplicate]) {
      assert.equal(record.opId, request.opId);
      assert.equal(record.draft, before.draft);
      assert.equal(record.revision, before.draftRevision);
      assert.deepEqual(record.attachments, target.attachments);
      assert.deepEqual(record.replyTo, target.replyTo);
    }
    assert.deepEqual(dbState(), before);
  }
  async function kill() {
    const child = app.process();
    const exit = once(child, 'exit');
    assert.equal(child.pid, result.launches.at(-1).pid);
    assert.equal(child.exitCode, null);
    assert.equal(child.kill('SIGKILL'), true);
    const [code, signal] = await exit;
    assert.equal(signal, 'SIGKILL');
    result.killed = { pid: child.pid, at: Date.now(), code, signal, db: dbState() };
    await client.closeWindow();
    app = page = undefined;
  }
  async function install(point) {
    const marker = join(client.root, 'before-commit.json');
    await arm(app, { legacy: baseline, cut: point, id: target.id, sid, profile: client.data, marker });
    return marker;
  }
  async function panelCase() {
    await open();
    await input().fill(panelPrompt);
    await input().press('Enter');
    await button('Personal Agent · 待我处理 1').waitFor({ timeout: 30_000 });
    await button('任务面板').click();
    const decision = () =>
      page
        .getByRole('region', { name: '待我处理 1', exact: true })
        .getByRole('listitem')
        .filter({ hasText: question });
    await decision().waitFor();
    await page.screenshot({ path: join(dir, '01-question.png'), animations: 'disabled' });
    await quit();
    await open();
    await button('任务面板').click();
    await decision().getByRole('radio', { name: options[0], exact: true }).check();
    const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true });
    try {
      const q = db.prepare('SELECT data FROM pi_project_clarifications WHERE owner=?').get(sid);
      target = { id: JSON.parse(q.data).followupId };
    } finally {
      db.close();
    }
    result.sid = sid;
    result.requestId = target.id;
    await page.screenshot({ path: join(dir, '02-confirm.png'), animations: 'disabled' });
    const marker = await install('panel');
    const click = button('提交决定', decision())
      .click()
      .catch((error) => String(error));
    await eventually(() => existsSync(marker), 'Panel continuation was never admitted');
    result.barrier = read(marker);
    await kill();
    await click;
    assert.equal(result.killed.db.command.state, 'queued');
    for (const restart of [1, 2]) {
      await open();
      await button('已核对', row()).waitFor();
      const record = await capture('0' + (restart + 2) + '-restart');
      assert.equal(record.queue.length, 1);
      const [notice] = record.queue;
      assert.equal(notice.id, target.id);
      assert.equal(notice.resumedQuestion, true);
      assert.equal(notice.status, 'uncertain');
      assert.ok(!notice.text.includes(panelPrompt) && !notice.text.includes(options[0]));
      assert.equal(record.dom.restore, 0);
      assert.equal(record.dom.draft, '');
      assert.equal(record.db.draft, '');
      if (restart === 1) await quit();
    }
    if (!baseline) {
      const state = dbState();
      const refusal = await page.evaluate(
        async ({ sid, requestId, draftRevision, queueRevision }) => {
          try {
            await window.friendPi.restoreDraft(sid, {
              opId: crypto.randomUUID(),
              requestId,
              draftRevision,
              queueRevision,
              draft: '',
            });
          } catch (error) {
            return String(error);
          }
        },
        {
          sid,
          requestId: target.id,
          draftRevision: state.draftRevision ?? 0,
          queueRevision: (await readView()).queue[0].revision ?? 0,
        },
      );
      result.refusal = refusal;
      assert.match(refusal, /面板续接只能在原面板核对/u);
      assert.deepEqual(dbState().command, state.command);
    }
    await button('已核对', row()).click();
    await row().waitFor({ state: 'detached' });
    const final = await capture('05-acknowledged');
    assert.equal(final.dom.draft, '');
    assert.equal(final.db.draft, '');
    assert.equal(final.db.command.payload, null);
    assert.deepEqual(final.queue, []);
    assert.equal(service.requests.length, 1);
    assert.equal(userTexts(service.requests[0].body).filter((t) => t === panelPrompt).length, 1);
    assert.equal(new Set(result.launches.map((launch) => launch.pid)).size, 4);
  }
  try {
    client = await isolatedApp(service, exe, { hidden: true, profileName: 'Friend-Pi-A03-' + process.pid });
    if (panel) {
      await panelCase();
      result.passed = true;
      return;
    }
    const file = join(client.workspace, fileName);
    writeFileSync(file, original);
    copyFileSync(file, join(dir, 'original.txt'));
    await open();
    await input().fill(prompt);
    await input().press('Enter');
    await page.getByText('正在核对清单', { exact: true }).waitFor({ timeout: 30_000 });
    assert.deepEqual(
      service.requests.map((record) => userTexts(record.body)),
      [[prompt]],
    );
    await button('引用', page.locator('.pi-message-user').filter({ hasText: prompt })).click();
    await page.locator('.pi-quote-preview').waitFor();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, file);
    await button('添加附件与工作模式').click();
    await button('添加本地文件').click();
    await button('移除 ' + fileName).waitFor();
    await input().fill(queued);
    await input().press('Alt+Enter');
    await row().waitFor();
    await button('终止当前执行').click();
    await restore().waitFor();
    await eventually(() => service.requests[0].abortedAt, 'The model stream was not aborted');
    [target] = (await readView()).queue;
    assert.equal(target.text, queued);
    assert.equal(target.mode, 'followUp');
    assert.equal(target.replyTo?.text, prompt);
    assert.equal(target.attachments.length, 1);
    assert.ok(target.attachments[0].endsWith('/' + fileName));
    result.sid = sid;
    result.requestId = target.id;
    if (!baseline) assert.match(target.attachments[0], /^friend-attachment:[0-9a-f-]+\//i);
    await input().fill(existing);
    await eventually(() => dbState().draft === existing, 'Original draft was not saved');
    checkQueued(await capture('01-queued'));
    const marker = await install(cut);
    const expected = (cut === 'conflict' ? late : existing) + '\n\n' + queued;
    if (cut === 'before') {
      // Do not wait for the click command to finish while Electron is stopped inside SQLite.
      const click = restore()
        .click()
        .catch((error) => String(error));
      await eventually(() => existsSync(marker), 'Did not reach the SQL barrier');
      result.barrier = read(marker);
      result.beforeCommit = dbState();
      assert.equal(JSON.parse(result.beforeCommit.command.payload).text, queued);
      await kill();
      await click;
      if (!baseline) {
        const { draft, restore } = result.barrier.uncommitted;
        assert.equal(draft, expected);
        assert.equal(restore.requestId, target.id);
        assert.deepEqual(restore.attachments, target.attachments);
        assert.deepEqual(restore.replyTo, target.replyTo);
      }
    } else {
      await restore().click();
      await eventually(async () => (await trace()).replies.length === 1, 'Restore did not reach IPC reply');
      result.barrier = await trace();
      if (cut === 'after') {
        assert.equal(result.barrier.replies[0].released, false);
        const pending = await capture('02-before-reply');
        assert.equal(pending.db.command.payload, null);
        await kill();
        if (!baseline) {
          assert.equal(pending.db.draft, expected);
          assert.deepEqual(pending.db.draftRestore?.attachments, target.attachments);
          assert.deepEqual(pending.db.draftRestore?.replyTo, target.replyTo);
        }
      } else {
        if (cut === 'conflict') {
          await input().fill(late);
          assert.equal(await input().inputValue(), late);
          await release();
        }
        const merged = baseline ? existing + '\n\n' + queued : expected;
        await eventually(
          async () => dbState().draft === merged && (await input().inputValue()) === merged,
          'Renderer or SQLite did not complete the restore',
        ).catch((error) => result.errors.push(error.message));
        if (!baseline) await page.locator('.pi-draft-chip').first().waitFor();
        const restored = await capture('02-restored');
        if (!baseline) {
          checkRestored(restored, expected);
          if (cut === 'conflict') assert.match(restored.dom.status.join(' '), /合并/u);
        }
        if (cut === 'normal') {
          result.windowClose = await app.evaluate(({ BrowserWindow }) => {
            const [window] = BrowserWindow.getAllWindows();
            window.close();
            return { pid: process.pid, alive: !window.isDestroyed(), visible: window.isVisible() };
          });
          assert.deepEqual(result.windowClose, { pid: app.process().pid, alive: true, visible: false });
          checkRestored(await capture('02-window-close'), expected);
        }
        await quit();
      }
    }
    if (cut === 'normal') {
      writeFileSync(file + '.new', replacement);
      renameSync(file + '.new', file);
      copyFileSync(file, join(dir, 'replaced.txt'));
      result.replacement = {
        at: Date.now(),
        original: digest(join(dir, 'original.txt')),
        current: digest(file),
      };
    }
    if (cut === 'missing') removeFixtureSnapshot();
    const recovered = [];
    for (const restart of [1, 2]) {
      await open();
      await page.locator('.pi-message-user').filter({ hasText: prompt }).waitFor();
      if (cut === 'before') await restore().waitFor();
      if (cut === 'missing') await page.locator('[data-draft-missing="1"]').waitFor();
      else if (cut !== 'before' && !baseline)
        await eventually(
          async () =>
            (await input().inputValue()).includes(queued) &&
            (await page.locator('.pi-draft-chip').count()) === 1,
          'Recovered draft or attachment never appeared',
        ).catch((error) => result.errors.push(error.message));
      recovered.push(await capture('0' + (restart + 2) + '-restart'));
      if (restart === 1) await quit();
    }
    assert.equal(new Set(result.launches.map((launch) => launch.pid)).size, 3);
    assert.equal(service.requests.length, 1);
    if (cut === 'before') {
      recovered.forEach(checkQueued);
      await install('double');
      await restore().evaluate((element) => {
        element.click();
        element.click();
      });
      await eventually(
        async () =>
          dbState().draft === expected &&
          (await input().inputValue()) === expected &&
          (baseline || (await page.locator('.pi-draft-chip').count()) === 1),
        'Double click did not restore the message',
      );
      result.doubleClick = await trace();
      const final = await capture('05-double-click');
      assert.equal(final.dom.draft, expected);
      assert.equal(final.db.command.payload, null);
      if (baseline) {
        assert.equal(result.doubleClick.calls.length, 2);
        assert.deepEqual(final.dom.chips, []);
        result.counterexample =
          'Two restore invocations were sent and the queued attachment was not recovered';
      } else {
        assert.equal(result.doubleClick.calls.length, 1);
        checkRestored(final, expected);
      }
    } else if (cut === 'missing') {
      for (const { db, dom, queue } of recovered) {
        assert.equal(dom.draft, expected);
        assert.equal(db.draft, expected);
        assert.equal(db.command.payload, null);
        assert.deepEqual(queue, []);
        assert.deepEqual(dom.chips, []);
        assert.deepEqual(dom.quotes, [prompt]);
        assert.equal(dom.blocked, true);
        assert.match(dom.missing.join(' '), /附件|材料/u);
      }
      await input().press('Enter');
      const blocked = await capture('05-blocked');
      assert.equal(blocked.dom.draft, expected);
      assert.equal(blocked.dom.blocked, true);
      await button('已核对').click();
      await eventually(() => button('发送').isEnabled(), 'Missing material was not acknowledged');
      const cleared = await capture('06-confirmed');
      assert.equal(cleared.dom.draft, expected);
      assert.deepEqual(cleared.dom.missing, []);
      assert.deepEqual(cleared.dom.chips, []);
    } else if (baseline && cut === 'after') {
      for (const { db, dom, queue } of recovered) {
        assert.equal(db.command.payload, null);
        assert.equal(db.draft, existing);
        assert.equal(dom.draft, existing);
        assert.deepEqual(queue, []);
        assert.deepEqual(dom.quotes, []);
        assert.deepEqual(dom.chips, []);
      }
      result.counterexample =
        'After dequeue, the queued text, quote and attachment vanished on both restarts';
    } else if (baseline && cut === 'conflict') {
      for (const { dom } of recovered) assert.equal(dom.draft, existing + '\n\n' + queued);
      result.counterexample = 'A late IPC reply overwrote text typed during restore';
    } else {
      recovered.forEach((record) => checkRestored(record, expected));
      if (cut === 'after') await checkReplay();
    }
    assert.deepEqual(result.errors, []);
    assert.deepEqual(service.errors, []);
    assert.deepEqual(
      service.requests.map((r) => userTexts(r.body)),
      [[prompt]],
    );
    if (cut === 'normal') {
      result.explicitSend = Date.now();
      await input().press('Enter');
      await page.getByText('收到核对要求。', { exact: true }).waitFor({ timeout: 30_000 });
      assert.equal(service.requests.length, 2);
      assert.ok(service.requests[1].receivedAt >= result.explicitSend);
      const body = JSON.stringify(service.requests[1].body);
      for (const value of [original, queued, existing]) assert.equal(body.split(value).length - 1, 1, value);
      assert.ok(!body.includes(replacement));
      assert.equal(readFileSync(file, 'utf8'), replacement);
      await eventually(
        async () => (await readView()).session.status === 'idle',
        'Explicit input never settled',
      );
      const view = await readView();
      const users = view.messages.filter((entry) => entry.role === 'user');
      assert.equal(users.length, 2);
      assert.equal(users[1].materials?.length, 1);
      assert.ok(users[1].materials[0].text.includes(original));
      assert.ok(!users[1].materials[0].text.includes(replacement));
      assert.equal(await input().inputValue(), '');
      save(join(dir, '05-explicit-send.json'), { view, db: dbState() });
      await page.screenshot({ path: join(dir, '05-explicit-send.png'), animations: 'disabled' });
    }
    result.passed = true;
  } catch (error) {
    result.errors.push(error.stack);
    if (page && !page.isClosed()) {
      await page.screenshot({ path: join(dir, 'failure.png'), timeout: 2500 }).catch(() => {});
      save(join(dir, 'failure.json'), {
        visible: await page.locator('body').innerText({ timeout: 2500 }).catch(String),
      });
    }
  } finally {
    gate.resolve();
    await client?.close();
    await service.close();
    const requests = Object.fromEntries(
      ['requests', 'titles', 'reviews', 'visualReviews', 'suggestions'].map((key) => [
        key,
        service[key].map(({ headers, ...record }) => record),
      ]),
    );
    save(join(dir, 'service.json'), { ...requests, blocked: service.blocked, errors: service.errors });
    result.requests = Object.fromEntries(Object.entries(requests).map(([key, list]) => [key, list.length]));
    result.received = requests.requests.map((r) => userTexts(r.body));
    result.errors.push(...service.errors);
    result.passed &&= !result.errors.length && requests.requests.length === (result.explicitSend ? 2 : 1);
    result.outcome = !result.passed ? 'FAILED_CHECK' : result.counterexample ? 'REPRODUCED_DEFECT' : 'PASS';
    persist();
    console.log(
      JSON.stringify({
        cut,
        passed: result.passed,
        counterexample: result.counterexample,
        requests: result.requests,
        errors: result.errors,
        evidence: dir,
      }),
    );
  }
}
for (const cut of ['after', 'before', 'conflict', 'panel', ...(baseline ? [] : ['normal', 'missing'])])
  await scenario(cut);
await verify();
assert.equal(digest(import.meta.filename), proof.scriptSha256);
proof.finished = new Date().toISOString();
proof.passed = proof.cases.every((item) => item.passed);
proof.productPassed = !baseline && proof.passed;
persist();
if (!proof.passed) process.exitCode = 1;
