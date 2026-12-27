// node test/pi-receipt-reader-desktop.mjs [absolute candidate executable]
// FRIEND_PI_TEST_OUTPUT must point to a fresh evidence slot for each attempt.
// Interactions use real renderer controls. Only the OS chooser and clipboard sink
// are substituted. Direct bridge calls read state or replay stale-window requests.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eventually, isolatedApp, repo } from './pi-desktop-fixture.mjs';
import { cases, receiptFixture, sha } from './pi-receipt-fixture.mjs';

const executable = process.argv[2] ?? process.env.FRIEND_TEST_CANDIDATE;
if (process.argv.length > 3 || (executable && !isAbsolute(executable))) throw Error('仅接受独立候选的绝对路径');
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const parent = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright', String(Date.now())));
mkdirSync(parent, { recursive: true, mode: 0o700 });
const output = join(parent, 'receipt-reader');
mkdirSync(output, { mode: 0o700 }); // Never replace an existing run.
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag:'wx', mode:0o600 });
const proof = { sourceSha256, fixtureModel:true, liveModel:false, externalDelivery:false,
  clipboard:'renderer writeText capture only', candidate:executable, passed:false, cases:{} };

async function run(name, spec) {
  const out = join(output, name);
  mkdirSync(out);
  const log = { passed:false, checks:[], screens:[], errors:[], launches:[], inspected:[], workerStarts:[], events:[] };
  const model = await receiptFixture(spec, log);
  let client, app, page, owner, project, first, second;
  const body = name === 'body';
  const stage = label => { log.stage = label; };
  const pass = () => log.checks.push(log.stage);
  const healthy = () => assert.deepEqual([...log.errors, ...model.errors], []);
  const until = (predicate, reason) => eventually(async () => { healthy(); return predicate(); }, reason, 30_000);
  const button = (label, root = page) => root.getByRole('button', { name:label, exact:true }).filter({ visible:true }).first();
  const pane = () => page.locator('dialog[data-delivery-reader]');
  const proposal = () => pane().locator('[data-propose-rework]');
  const area = () => pane().getByLabel('交付正文选区');
  const published = version => page.locator('[data-delivery-body="' + version + '"]');
  const compare = version => pane().locator('details[data-previous-version="' + version + '"]');
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const view = id => page.evaluate(s => window.friendPi.view(s), id);
  const board = q => page.evaluate(data => window.friendPi.personalTasks(data), { ...q, ownerId:owner });
  const history = async () => (await view(owner)).messages.filter(m => m.personalDelivery);
  const read = ref => page.evaluate(data => window.friendPi.deliveryView(data), ref);
  const replay = action => page.evaluate(data => window.friendPi.reworkDelivery(data), action);
  const disk = path => readFileSync(join(project, path));
  const identify = path => {
    const stat = statSync(join(project, path), { bigint:true });
    return { sha256:sha(disk(path)), identity:[stat.dev, stat.ino, stat.mtimeNs].join(':') };
  };
  const commands = () => {
    const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly:true });
    try {
      return db.prepare(`SELECT c.id, c.state, r.entry_id AS entryId FROM commands c
        LEFT JOIN pi_input_receipts r ON r.request_id=c.id AND r.sid=c.sid
        WHERE c.sid=? ORDER BY c.rowid`).all(first.item.sessionId).map(row => ({ ...row }));
    } finally { db.close(); }
  };
  async function capture(label) {
    await page.mouse.move(4, 4);
    const path = label + '.png';
    await page.screenshot({ path:join(out, path), animations:'disabled', scale:'css' });
    log.screens.push(path);
  }
  async function start() {
    const launch = await client.launch();
    ({ app, page } = launch);
    log.launches.push(launch.launchMarks);
    page.on('pageerror', err => log.errors.push(err.message));
    await page.setViewportSize({ width:1300, height:920 });
    await button('Personal Agent').click();
    await button('主对话').click();
    const active = await until(async () => (await snapshot()).assistantId, '未加载 Personal');
    if (owner) assert.equal(active, owner);
    owner = active;
  }
  async function submit() {
    await app.evaluate(({ dialog }, path) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original;
        return { canceled:false, filePaths:[path] };
      };
    }, project);
    await button('委派项目').click();
    await button('选择项目文件夹').click();
    await until(async () => (await button('委派项目').getAttribute('title')) === project, '未绑定合成目录');
    const editor = page.getByRole('textbox', { name:'输入消息', exact:true }).filter({ visible:true }).first();
    await editor.fill(spec.prompt);
    await editor.press('Enter');
  }
  async function receipt(count) {
    const messages = await until(async () => {
      const current = await view(owner);
      const reports = current.messages.filter(m => m.personalDelivery);
      assert.ok(reports.length <= count, '重复终报');
      return reports.length === count && current.session.status === 'idle' && current.messages;
    }, '未取得唯一的第 ' + count + ' 版终报');
    const reports = messages.filter(m => m.personalDelivery);
    assert.equal(messages.filter(m => m.role === 'assistant').length, count, '出现额外的过程消息');
    assert.equal(messages.filter(m => m.role === 'user').length, 1);
    const { personalDelivery:report, id } = reports.at(-1);
    assert.equal(report.id, id);
    assert.equal(report.items.length, 1);
    const [item] = report.items;
    assert.equal(item.status ?? 'done', 'done', item.summary);
    const { taskId, runId, sessionId, matterId } = item;
    assert.deepEqual({ taskId, sessionId }, log.created);
    assert.equal(runId, log.inspected[count - 1]?.runId);
    const ref = { reportId:id, taskId, runId };
    const s = await snapshot();
    assert.equal(s.tasks.length, 1);
    const [task] = s.tasks;
    assert.equal(task.workspace, project);
    assert.equal(task.id, taskId);
    assert.equal(task.matterId, matterId);
    assert.equal(task.currentRunId, runId);
    assert.equal(task.runs.length, count);
    assert.ok(task.runs.every(r => r.status === 'done' && r.sessionId === sessionId));
    const detail = await board({ op:'detail', itemId:matterId });
    assert.equal(detail.item.phase, 'done');
    assert.deepEqual(detail.reports.map(r => r.id).sort(), reports.map(m => m.id).sort());
    assert.equal((await board({ op:'decisionCount' })).count, 0);
    const result = await read(ref);
    assert.ok(result.canRework, '本次已发布的普通委托没有修改入口');
    if (body) {
      const expected = count === 1 ? spec.before : spec.after;
      assert.equal(item.body?.text, expected);
      assert.equal(item.body.sha256, sha(expected));
      assert.equal(item.body.version, log.inspected[count - 1].version);
      assert.deepEqual(result.body, { text:expected, version:item.body.version });
      assert.notEqual(item.summary, expected);
      assert.equal(item.files.length, 0);
      const block = published(item.body.version);
      await block.locator('pre').waitFor();
      assert.equal(await block.locator('pre').textContent(), expected);
    } else {
      const expected = count === 1 ? spec.outputs : { [log.revisedPath]:spec.after };
      assert.equal(item.body, undefined, '执行说明不能自动附为正文');
      assert.equal(item.files.length, Object.keys(expected).length);
      for (const [path, contents] of Object.entries(expected)) {
        const file = item.files.find(f => f.path === path);
        assert.ok(file?.snapshotAvailable && file.version, '缺交付快照 ' + path);
        const frozen = result.documents.find(d => d.role === 'result' && d.version === file.version);
        assert.equal(frozen?.sha256, sha(contents), path);
        assert.equal(sha(disk(path)), frozen.sha256, path);
        writeFileSync(join(out, path), disk(path), { flag:'wx' });
      }
    }
    if (count === 1) {
      const source = result.documents.find(d => d.role === 'source' && d.path === spec.source);
      assert.equal(source?.sha256, sha(spec.input));
      assert.equal(source.complete, true, source.reason);
    }
    save(join(out, 'v' + count + '.json'), { report, result, task });
    return { ref, item, report, result };
  }
  async function openFile(record, path) {
    const file = record.item.files.find(f => f.path === path);
    const trigger = page.locator('[data-delivery-preview][data-file-version="' + file.version + '"]');
    await trigger.click();
    await pane().getByRole('table', { name:path, exact:true }).first().waitFor();
    return file;
  }
  async function closeReader() {
    if (await pane().isVisible()) await button('关闭交付预览', pane()).click();
    await pane().waitFor({ state:'hidden' });
  }
  async function checkCopy() {
    const block = published(first.item.body.version);
    // The final browser-to-OS handoff is intentionally not made on the host.
    await page.evaluate(() => {
      window.receiptWrites = [];
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable:true, value:async text => { window.receiptWrites.push(text); },
      });
    });
    await block.locator('[data-copy-body]').click();
    await block.getByText('已复制', { exact:true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.receiptWrites), [spec.before]);
    await capture('01-full-body');
  }
  async function selectBody() {
    await published(first.item.body.version).locator('[data-preview-body]').click();
    const text = area();
    await text.waitFor();
    assert.equal(await text.inputValue(), spec.before);
    assert.ok(await text.evaluate(node => node.readOnly));
    const start = spec.before.indexOf(spec.selected);
    // A hidden Electron window does not always move a read-only selection
    // with ArrowLeft. Drag over the actual glyphs in this short unwrapped line.
    await text.scrollIntoViewIfNeeded();
    const drag = await text.evaluate((el, { start, selected }) => {
      const lines = el.value.slice(0, start).split('\n');
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const canvas = document.createElement('canvas').getContext('2d');
      canvas.font = style.fontSize + ' ' + style.fontFamily;
      const x = rect.left + el.clientLeft + parseFloat(style.paddingLeft) - el.scrollLeft;
      const y = rect.top + el.clientTop + parseFloat(style.paddingTop) - el.scrollTop;
      return {
        left: x + canvas.measureText(lines.at(-1)).width + 1,
        right: x + canvas.measureText(lines.at(-1) + selected).width - 1,
        y: y + (lines.length - 0.5) * parseFloat(style.lineHeight),
      };
    }, { start, selected:spec.selected });
    await page.mouse.move(drag.left, drag.y);
    await page.mouse.down();
    await page.mouse.move(drag.right, drag.y, { steps:8 });
    await page.mouse.up();
    assert.deepEqual(await text.evaluate(el => [el.selectionStart, el.selectionEnd]), [start, start + spec.selected.length]);
    return { kind:'body', version:first.item.body.version, start, end:start + spec.selected.length, text:spec.selected };
  }
  async function checkTable(path, status, label) {
    await openFile(first, path);
    await pane().locator('[data-row-number="4"] [data-review-number="208"]').click();
    const audit = pane().locator('[data-delivery-audit]');
    await audit.waitFor();
    assert.equal(await audit.getAttribute('data-status'), status, await audit.innerText());
    assert.match(await audit.textContent(), /2 × 50 = 100/);
    assert.match(await audit.textContent(), /3 × 36 = 108/);
    if (status === 'mismatch') {
      const changed = audit.locator('.fr-check').filter({ hasText:'本项有差异' });
      assert.equal(await changed.count(), 2);
      assert.match(await changed.first().innerText(), /90/);
      assert.match(await changed.last().innerText(), /118/);
    }
    await capture(label);
    await audit.locator('[data-source-row="2"]').filter({ hasText:spec.source, visible:true }).first().click();
    const source = pane().getByRole('table', { name:spec.source, exact:true });
    await source.locator('[data-row-number="2"][aria-selected="true"]').waitFor();
    assert.deepEqual(await source.locator('[data-row-number="2"] td').allTextContents(), ['A','2','50']);
    assert.equal(await proposal().count(), 0, '来源必须只读');
    await closeReader();
  }
  async function checkPdf(label) {
    await openFile(first, 'pages.pdf');
    const paper = pane().getByRole('table', { name:'pages.pdf', exact:true });
    assert.match(await paper.innerText(), /Report 1/);
    await button('下一页', pane()).click();
    await pane().locator('[data-page-number="2"]').waitFor();
    assert.match(await paper.innerText(), /Report 2/);
    assert.doesNotMatch(await paper.innerText(), /Report 1/);
    assert.ok(await button('下一页', pane()).isDisabled());
    if (label === '01-page-two') {
      await proposal().click();
      assert.match(await pane().locator('.fr-rework strong').innerText(), /第 2 页/);
      await button('取消', pane().locator('.fr-rework')).click();
    }
    await capture(label);
    await closeReader();
  }
  async function selectRow() {
    const file = await openFile(first, 'bill.csv');
    assert.ok(await proposal().isDisabled());
    await pane().locator('[data-row-number="2"] th button').click();
    return { kind:'row', version:file.version, row:spec.row };
  }
  async function change(target) {
    await proposal().click();
    const dialog = pane().locator('.fr-rework');
    if (body) assert.equal(await dialog.locator('blockquote').textContent(), spec.selected);
    else assert.match(await dialog.locator('strong').innerText(), /bill\.csv.*第 2 行/);
    const send = dialog.locator('[data-submit-rework]');
    assert.ok(await send.isDisabled());
    await dialog.locator('textarea').fill(spec.note);
    await capture('04-selection');
    await send.dblclick();
    await dialog.waitFor({ state:'hidden' });
    await closeReader();
    second = await receipt(2);
    assert.deepEqual(second.item.previous, first.ref);
    assert.equal(second.item.matterId, first.item.matterId);
    assert.notEqual(second.ref.runId, first.ref.runId);
    assert.notEqual(second.report.delegationId, first.report.delegationId);
    assert.deepEqual(log.workerStarts.map(e => e.revision), [false, true]);
    assert.equal(log.inspected.length, 2);
    const work = (await view(first.item.sessionId)).messages;
    const inputs = work.filter(m => m.role === 'user');
    assert.equal(inputs.length, 2);
    assert.equal(inputs.filter(m => m.text.includes(spec.note)).length, 1);
    log.commands = commands();
    assert.equal(log.commands.length, 2);
    assert.ok(log.commands.every((cmd, i) => cmd.state === 'consumed' && cmd.entryId === inputs[i].id));
    log.applied = work.filter(m => m.role === 'tool' && m.applied).map(m => ({ path:m.file, hash:m.afterHash }));
    const expected = body ? {} : { ...spec.outputs, [log.revisedPath]:spec.after };
    assert.deepEqual(log.applied, Object.entries(expected).map(([path, contents]) => ({ path, hash:sha(contents) })));
    assert.deepEqual(readdirSync(project).sort(), [spec.source, ...Object.keys(expected)].sort());
    for (const [path, identity] of Object.entries(log.originals)) assert.deepEqual(identify(path), identity);
    assert.equal((await read(first.ref)).canRework, false);
    await assert.rejects(replay({ ...first.ref, target, note:spec.note }), /已更新|已变化|已在修订|已失效|最新交付/);
    save(join(out, 'work.json'), work);
  }
  async function compareVersions(label) {
    const current = second.item.body?.version ?? second.item.files[0].version;
    const previous = body ? first.item.body.version : first.item.files.find(f => f.path === 'bill.csv').version;
    assert.notEqual(current, previous);
    if (body) await published(current).locator('[data-preview-body]').click();
    else await openFile(second, log.revisedPath);
    const old = compare(previous);
    await old.locator('summary').click();
    if (body) {
      assert.equal(await old.locator('pre').textContent(), spec.before);
      assert.equal(await area().inputValue(), spec.after);
    } else {
      const cells = '[data-row-number="2"] td';
      assert.deepEqual(await old.locator(cells).allTextContents(), ['A','100','待确认']);
      assert.deepEqual(await pane().locator('.fr-paper').locator(cells).allTextContents(), ['A','100','已确认']);
    }
    await capture(label);
    await closeReader();
  }
  async function restart() {
    log.beforeRestart = { requests:model.requests.length, commands:commands() };
    await client.closeWindow();
    if (!body) {
      // Simulate user edits on disk after delivery. Do not touch the app database.
      writeFileSync(join(project, 'bill.csv'), '订单号,金额\nX,98765\n');
      writeFileSync(join(project, spec.source), '订单号,数量,单价\nX,98765,1\n');
      writeFileSync(join(project, 'pages.pdf'), '%PDF-1.4\nbroken\n');
      log.changed = Object.fromEntries(['bill.csv', spec.source, 'pages.pdf'].map(path => [path, identify(path)]));
    }
    await start();
    const reports = await until(async () => {
      const records = await history();
      return records.length >= 2 && records.map(m => m.personalDelivery);
    }, '重启没有恢复交付历史');
    assert.deepEqual(reports, [first.report, second.report]);
    for (const saved of [first, second]) {
      const frozen = await read(saved.ref);
      assert.deepEqual(frozen.body, saved.result.body);
      assert.deepEqual(frozen.documents, saved.result.documents);
      assert.deepEqual(frozen.previous, saved.result.previous);
    }
    await compareVersions('06-restart');
    if (!body) {
      await checkTable('bill.csv', 'matched', '07-frozen-source');
      await checkPdf('08-frozen-page');
      for (const [path, identity] of Object.entries(log.changed)) assert.deepEqual(identify(path), identity);
    }
    log.afterRestart = { requests:model.requests.length, commands:commands() };
    assert.deepEqual(log.afterRestart, log.beforeRestart);
    assert.deepEqual(log.commands, log.afterRestart.commands);
  }
  async function revoke() {
    const ref = second.ref;
    const live = await read(ref);
    assert.equal(live.canRework, true);
    const start = body ? spec.after.indexOf(spec.selected) : 0;
    const target = body
      ? { kind:'body', version:live.body.version, start, end:start + spec.selected.length, text:spec.selected }
      : { kind:'row', version:second.item.files[0].version, row:spec.row };
    await button('Work Agent').click();
    const session = page.locator('[data-session-id="' + first.item.sessionId + '"] > button[aria-current]').filter({ visible:true }).first();
    await session.click();
    await page.locator('[data-visible-session="' + first.item.sessionId + '"]').filter({ visible:true }).first().waitFor();
    await button('当前会话操作').click();
    await button('撤回本项目协作权限').click();
    await until(async () => !(await snapshot()).tasks.some(t => t.id === ref.taskId), '撤权后仍有执行入口');
    await assert.rejects(view(first.item.sessionId), /协作权限|不可见|无权|撤回|失效/);
    for (const saved of [first, second]) await assert.rejects(read(saved.ref), /不可查看|不可见|无权|撤回|失效|权限/);
    await assert.rejects(replay({ ...ref, target, note:spec.note }), /已更新|权限|已变化|已失效|最新交付/);
    await button('Personal Agent').click();
    await button('主对话').click();
    await until(async () => (await history()).length === 0, '撤权后仍可回读终报');
    await page.getByRole('textbox', { name:'输入消息', exact:true }).filter({ visible:true }).first().waitFor();
    assert.equal(await page.locator('[data-delivery-preview], [data-delivery-reader], [data-delivery-body]').count(), 0);
    await capture('09-revoked');
    assert.deepEqual(commands(), log.commands);
    assert.equal(model.requests.length, log.beforeRestart.requests);
  }
  try {
    stage('从 Personal 主对话选择合成目录，单次交办');
    client = await isolatedApp(model, executable, { hidden:true });
    project = join(client.root, spec.title);
    mkdirSync(project);
    writeFileSync(join(project, spec.source), spec.input);
    writeFileSync(join(out, spec.source), spec.input);
    await start();
    await submit();
    first = await receipt(1);
    log.originals = Object.fromEntries([spec.source, ...Object.keys(spec.outputs)].map(path => [path, identify(path)]));
    assert.equal(log.originals[spec.source].sha256, sha(spec.input));
    pass();
    if (body) {
      stage('核对五行全文与复制文本，区分摘要和正文');
      await checkCopy();
      pass();
    } else {
      stage('PDF 翻至第 2 页，确认页码后取消修改');
      await checkPdf('01-page-two');
      pass();
      stage('逐项复算，打开对应来源行并核对只读状态');
      await checkTable('bill.csv', 'matched', '02-matched');
      pass();
      stage('合计相同，两行金额错误仍有差异');
      await checkTable('sample.csv', 'mismatch', '03-mismatch');
      pass();
    }
    stage((body ? '正文选段' : '第 2 行') + '双击返工，保持原事项、会话和文件');
    await change(body ? await selectBody() : await selectRow());
    pass();
    stage('新旧两版可在同一预览对照');
    await compareVersions('05-compare');
    pass();
    stage('重启后按原始快照回读，零新增请求及写入');
    await restart();
    pass();
    stage('撤回项目协作后，拒绝旧链接与过期修改');
    await revoke();
    pass();
    healthy();
    log.passed = true;
  } catch (err) {
    log.error = String(err.stack ?? err);
    if (page && !page.isClosed()) {
      log.visible = await page.locator('body').innerText().catch(() => '');
      await capture('failure').catch(() => {});
      log.tasks = await snapshot().then(s => s.tasks).catch(() => undefined);
      if (owner) log.history = await history().catch(() => undefined);
    }
  } finally {
    await client?.close().catch(e => log.errors.push(String(e)));
    await model.close().catch(e => log.errors.push(String(e)));
    log.errors.push(...model.errors);
    if (log.errors.length) log.passed = false;
    log.requests = Object.fromEntries(['requests','titles','reviews','visualReviews','suggestions','blocked']
      .map(key => [key, model[key].length]));
    // Raw synthetic requests are kept locally. Do not persist transport headers.
    save(join(out, 'requests.json'), model.requests.map(({ headers:_, ...request }) => request));
    save(join(out, 'result.json'), log);
    const { passed, stage:step, error, errors, checks, screens, requests, launches } = log;
    proof.cases[name] = { passed, step, error, errors, checks, screens, requests, launches };
    console.log(JSON.stringify({ name, passed, step, error, errors, out }));
  }
}

for (const [name, spec] of Object.entries(cases)) await run(name, spec);
proof.passed = Object.values(proof.cases).every(row => row.passed);
save(join(output, 'result.json'), proof);
if (!proof.passed) process.exitCode = 1;
