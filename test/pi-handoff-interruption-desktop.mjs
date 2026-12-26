// R3 client acceptance with controlled model replies and real desktop state and files.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const executable = process.argv[2] ?? process.env.FRIEND_TEST_CANDIDATE;
const buildDir = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { commit, sourceSha256 } = JSON.parse(readFileSync(join(buildDir, 'build-info.json'), 'utf8'));
const parent = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'));
const out = join(parent, 'project-handoff-interruption');
mkdirSync(parent, { recursive: true });
mkdirSync(out);
const proof = { commit, sourceSha256, fixtureModel: true, passed: false, cases: {} };

const sourcePath = 'contracts/contract.json';
const secondPath = 'approval.json';
const consumerPath = 'page.md';
const sourceBody = '{"field":"listPrice","currency":"CNY"}';
const secondBody = '{"approval":"internal-review-47","approved":true}';
const conflict = '{"field":"wrongField","userEdit":true}';
const inputBody = '{"field":null,"note":"字段尚未签发"}';
const failedSummary = '原始资料未签发接口字段，无法生成可验收的契约。';
const pageBody = '# 价格接口\n\n采用 listPrice，币种 CNY，引用审批 internal-review-47。\n';
const cardTitle = '前置版本需要核对，后续分工尚未开始';
const cardCheck = '重新核对原版本，匹配后继续';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const fileProof = (path) => {
  const { dev, ino, ctimeNs, mtimeNs, size } = lstatSync(path, { bigint: true });
  return { identity: [dev, ino, ctimeNs, mtimeNs, size].map(String), sha256: sha(readFileSync(path)) };
};

async function runCase(kind) {
  const isFailure = kind === 'failed';
  const matter = isFailure ? '接口缺字段后的交接' : '接口版本变化后的交接';
  const goal = isFailure
    ? '请在第一个项目根据 schema-input.json 生成并验收 contracts/contract.json，再由第二个项目按契约编写 page.md。'
    : kind === 'rewritten'
      ? '请在第一个项目分别生成并验收 contracts/contract.json 和 approval.json，再用这两份资料在第二个项目编写 page.md。'
      : '先生成 contracts/contract.json 和 approval.json 并核验，另一个项目用这两份资料编写 page.md。';
  const jobs = {
    source: { title: '输出接口契约', goal: isFailure ? '用 schema-input.json 编写契约' : '编写价格字段契约', path: sourcePath },
    approval: { title: '输出审批记录', goal: '编写价格接入审批记录', path: secondPath },
    consumer: { title: '接入价格字段', goal: '使用前置数据编写页面说明', path: consumerPath },
  };
  const order = isFailure ? ['source', 'consumer'] : ['source', 'approval', 'consumer'];
  const upstream = order.slice(0, -1);
  const ids = {};
  const ready = deferred();
  const accepted = {};
  const evidence = proof.cases[kind] = {
    passed: false, checks: [], screenshots: [], errors: [], events: [], stages: [],
  };
  let paths, swapped, earlyRead, page, owner, profile, stage = '初始化';
  const caseDir = join(out, kind);
  mkdirSync(caseDir);

  function substituteSource() {
    assert.equal(swapped, undefined);
    swapped = fileProof(paths.contract);
    assert.equal(swapped.sha256, sha(sourceBody));
    renameSync(paths.contracts, paths.saved);
    renameSync(paths.incoming, paths.contracts);
    assert.deepEqual(fileProof(join(paths.saved, 'contract.json')), swapped);
    assert.equal(readFileSync(paths.contract, 'utf8'), conflict);
  }

  const endpoint = await fixture((body, index) => {
    const input = lastUser(body);
    const tail = body.messages.slice(body.messages.findLastIndex((message) => message.role === 'user') + 1).at(-1);
    const key = tail?.role === 'tool' ? (tail.tool_call_id ?? '').replace(/_\d+$/u, '') : '';
    const reply = (name, args, tag) => tool(name, args, tag + '_' + index);
    function taskResult() {
      const text = toolText(body).at(-1);
      try { return JSON.parse(text); }
      catch { assert.fail('工具回执 ' + key + '：' + text); }
    }
    const eventMarker = '[Friend 任务事件]';
    const eventAt = input.indexOf(eventMarker);
    if (eventAt >= 0) {
      const events = JSON.parse(input.slice(eventAt + eventMarker.length).trim());
      const inspect = (job) => reply('task_inspect', { taskId: ids[job] }, 'inspect-' + job);
      if (!key) {
        const roles = order.filter((job) => events.some((event) => event.eventKind === 'review' && event.taskId === ids[job]));
        assert.ok(roles.length, '缺少真实待验收事件');
        if (!isFailure && !accepted.source) assert.deepEqual(roles, ['source', 'approval']);
        return inspect(roles[0]);
      }
      const [op, job] = key.split('-');
      const result = taskResult();
      assert.equal(result.taskId, ids[job], '核验必须绑定原任务');
      const reject = isFailure && job === 'source';
      if (op === 'inspect') {
        assert.equal(result.status, 'review');
        assert.ok(result.runId);
        if (reject) assert.deepEqual(result.missingOutputPaths, [sourcePath]);
        else assert.ok(result.deliveryFiles?.some((file) => file.path === jobs[job].path && file.snapshotAvailable));
        return reply('task_review', {
          taskId: result.taskId, runId: result.runId, verdict: reject ? 'failed' : 'done',
          summary: reject ? failedSummary : '已核对 ' + jobs[job].path + ' 的内容和版本。',
        }, 'review-' + job);
      }
      assert.equal(op, 'review');
      assert.ok(reject ? ['review', 'failed'].includes(result.status) : result.status === 'done');
      evidence.events.push({ index, role: job, stage: reject ? '拒收回执' : '通过回执', runId: result.runId });
      if (!reject) {
        const file = result.deliveryFiles.find((item) => item.path === jobs[job].path);
        assert.ok(file?.version && file.runId === result.runId);
        accepted[job] = { runId: file.runId, version: file.version };
      }
      if (!isFailure && job === 'source') {
        assert.equal(accepted.approval, undefined);
        substituteSource();
        return inspect('approval');
      }
      return '本轮内部协调结束。';
    }

    if (toolNames(body).includes('task_create')) {
      assert.ok(input.includes(goal), '必须是实际事项委托');
      const create = (job) => reply('task_create', {
        title: jobs[job].title, goal: jobs[job].goal, projectIndex: job === 'consumer' ? 2 : 1,
        outputPaths: [jobs[job].path], noTerminal: true,
        ...(job === 'consumer' && { dependsOn: upstream.map((name) => ({ taskId: ids[name], path: jobs[name].path })) }),
      }, 'create-' + job);
      if (!key) return create(order[0]);
      const job = key.slice('create-'.length);
      const result = taskResult();
      assert.ok(result.taskId && result.sessionId, '派工须收到实际客户端回执');
      ids[job] = result.taskId;
      if (job === 'consumer') {
        assert.equal(result.dependencyState, 'waiting');
        return '已登记本轮分工。';
      }
      return create(order[order.indexOf(job) + 1]);
    }

    const job = order.find((name) => input.includes(jobs[name].goal));
    assert.ok(job, '收到无法归属的 Work 请求');
    evidence.events.push({ index, role: job, stage: key ? '工具回执' : 'Work 输入' });
    if (job === 'consumer') {
      assert.equal(isFailure, false, '上游拒收后的下游禁止启动');
      assert.ok(input.includes(sourceBody) && input.includes(secondBody), '必须收到两份已验收的材料');
      assert.doesNotMatch(input, /wrongField|未授权旁路内容/);
    }
    if (!key) {
      const step = isFailure && job === 'source'
        ? reply('read', { path: 'schema-input.json' }, 'read')
        : reply('write', { path: jobs[job].path, content: { source: sourceBody, approval: secondBody, consumer: pageBody }[job] }, 'write');
      return { ...step, hold: ready.promise };
    }
    if (isFailure && job === 'source') {
      assert.match(toolText(body).at(-1), /字段尚未签发/);
      earlyRead = true;
      return '资料缺少已签发的字段，无法提供契约。';
    }
    return '已写入指定成果。';
  });

  const visible = (loc) => loc.filter({ visible: true }).first();
  const button = (name, scope = page) => visible(scope.getByRole('button', { name, exact: typeof name === 'string' }));
  const act = (action) => page.evaluate((arg) => window.friendPi.act(arg), action);
  const snap = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((sessionId) => window.friendPi.view(sessionId), id);
  const board = (request) => page.evaluate((arg) => window.friendPi.personalTasks(arg), { ...request, ownerId: owner });
  const wait = (read, label) => eventually(() => {
    assert.deepEqual([...endpoint.errors, ...evidence.errors], []);
    return read();
  }, label, 35_000);
  const capture = async (name) => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(caseDir, name + '.png'), animations: 'disabled', scale: 'css' });
    evidence.screenshots.push(name + '.png');
  };
  const reports = async () => (await view(owner)).messages.filter((message) => message.personalDelivery);
  const readTask = async (job) => (await snap()).tasks.find((task) => task.id === ids[job]);
  const studio = (count) => page.getByRole('region', { name: '待我处理 ' + count, exact: true });
  const commands = (id) => {
    const db = new DatabaseSync(join(profile.data, 'friend-pi.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT id,state FROM commands WHERE sid=? ORDER BY rowid').all(id); }
    finally { db.close(); }
  };
  const hasStarted = () => evidence.events.some((event) => event.role === 'consumer' && event.stage === 'Work 输入');
  async function assertUnstarted(status) {
    const task = await readTask('consumer');
    assert.equal(task.dependencyState, status);
    assert.equal(task.currentRunId, undefined);
    assert.deepEqual(task.runs, []);
    assert.deepEqual(commands(task.sessionId), []);
    assert.deepEqual((await view(task.sessionId)).messages, []);
    assert.equal(hasStarted(), false);
    assert.deepEqual(readdirSync(paths.destination).sort(), ['keep.txt']);
    evidence.stages.push({ state: status, taskId: task.id, runCount: 0, commands: 0, modelStarts: 0 });
  }
  async function launch() {
    const desktop = await profile.launch();
    const identity = desktop.launchMarks.identity;
    (evidence.launches ??= []).push(identity ? { packaged: identity.packaged, product: identity.name } : { packaged: false });
    page = desktop.page;
    page.on('pageerror', (error) => evidence.errors.push(String(error)));
    await page.setViewportSize({ width: 1200, height: 880 });
    await button('Work Agent').waitFor();
    return desktop;
  }
  async function openBoard() {
    await button(/^Personal Agent(?: · 待我处理 \d+)?$/).click();
    await button('任务面板').click();
  }
  const reportDetail = (itemId) => board({ op: 'detail', itemId });
  async function restart() {
    await profile.closeWindow();
    await launch();
    assert.equal(await wait(async () => (await snap()).assistantId, '原助理未恢复'), owner);
  }

  try {
    profile = await isolatedApp(endpoint, executable, { hidden: true });
    const source = join(profile.root, 'source', '工作台');
    const destination = join(profile.root, 'destination', '工作台');
    const contracts = join(source, 'contracts');
    const incoming = join(source, 'contracts-incoming');
    paths = { source, destination, contracts, incoming, saved: join(source, 'contracts-reviewed'), contract: join(source, sourcePath) };
    for (const path of [contracts, incoming, destination]) mkdirSync(path, { recursive: true });
    writeFileSync(join(source, 'schema-input.json'), inputBody);
    writeFileSync(join(source, 'other.txt'), '未授权旁路内容');
    writeFileSync(join(destination, 'keep.txt'), '原目录对照文件');
    writeFileSync(join(incoming, 'contract.json'), conflict);

    stage = '两项目登记并核对尚未启动';
    const desktop = await launch();
    await desktop.app.evaluate(({ dialog }, folders) => {
      if (process.env.FRIEND_ISOLATED_TEST !== '1') throw Error('仅允许隔离夹具选目录');
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folders.shift()] });
    }, [source, destination]);
    await button('Work Agent').click();
    for (const title of ['接口项目', '前端项目']) await act({ type: 'new', choose: true, fromWork: true, title });
    await button('Personal Agent').click();
    await button('主对话').click();
    owner = await wait(async () => (await snap()).assistantId, '无法取得 Personal 会话');
    await act({ type: 'createMatter', id: owner, requestId: randomUUID(), title: matter,
      goal, projects: [source, destination], files: [], dispatch: true });
    const consumer = await wait(() => ids.consumer && readTask('consumer'), '下游分工未登记');
    const producer = await readTask('source');
    assert.equal(producer.workspace, source);
    assert.equal(consumer.workspace, destination);
    assert.equal(producer.matterId, consumer.matterId);
    assert.equal((await board({ op: 'decisionCount' })).count, 0);
    assert.deepEqual(await reports(), []);
    await assertUnstarted('waiting');
    await openBoard();
    await button('查看任务详情：' + matter).click();
    await page.getByText('等待前置成果', { exact: true }).first().waitFor();
    await capture('01-waiting');
    ready.resolve();

    if (isFailure) {
      stage = '真实缺字段，唯一失败终报';
      const done = await wait(async () => {
        const messages = await reports();
        return messages.length && messages;
      }, '上游拒收后缺少终报');
      assert.equal(earlyRead, true);
      assert.equal(done.length, 1);
      const [message] = done;
      assert.match(message.text, /^本次交付未完成[\s\S]*接入价格字段[\s\S]*未开工/);
      assert.ok(message.text.includes(failedSummary));
      const report = message.personalDelivery;
      assert.deepEqual(report.items.map((item) => [item.taskId, item.status, item.files]), [[producer.id, 'failed', []]]);
      assert.deepEqual(report.unstarted.map((item) => [item.taskId, item.sessionId, item.reason]),
        [[consumer.id, consumer.sessionId, 'failed']]);
      assert.equal((await readTask('source')).status, 'failed');
      assert.equal((await readTask('source')).runs.length, 1);
      assert.equal((await board({ op: 'decisionCount' })).count, 0);
      await assertUnstarted('blocked');
      assert.deepEqual(readdirSync(contracts), []);
      assert.equal(readFileSync(join(source, 'schema-input.json'), 'utf8'), inputBody);
      await button(/查看交付汇报.*未完成/).click();
      await page.getByText(/接入价格字段.*未开工/).first().waitFor();
      await capture('02-one-failed-report');
      await restart();
      await assertUnstarted('blocked');
      assert.deepEqual(await reports(), done);
      assert.equal((await view(owner)).messages.filter((entry) => entry.role === 'assistant').length, 1);
      evidence.reportId = message.id;
      evidence.checks.push('上游已读取真实输入并被拒收，下游零命令零执行，仅一次失败终报，重启保留同一报告');
    } else {
      stage = '变更文件被真实面板拦截';
      const card = await wait(async () => {
        const cards = (await board({ op: 'decisions' })).decisions;
        return cards.length && cards;
      }, '替换后的文件未产生待核对决定');
      assert.deepEqual(card.map((item) => [item.title, item.matterId]), [[cardTitle, consumer.matterId]]);
      assert.equal((await board({ op: 'decisionCount' })).count, 1);
      assert.equal((await readTask('approval')).status, 'done');
      await assertUnstarted('blocked');
      assert.deepEqual(await reports(), []);
      await openBoard();
      const cardRows = () => studio(1).getByRole('listitem');
      const row = () => cardRows().filter({ hasText: cardTitle });
      await row().waitFor();
      assert.equal(await cardRows().count(), 1);
      const selectCheck = async () => {
        const choice = row().getByRole('radio', { name: cardCheck, exact: true });
        await choice.check();
        assert.equal(await choice.isChecked(), true);
        await button('提交决定', row()).click();
      };
      await selectCheck();
      const alert = row().getByRole('alert').filter({ hasText: /尚未恢复到已验收版本/ });
      try {
        await alert.waitFor();
        evidence.conflictFeedbackVisible = true;
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        evidence.conflictFeedbackVisible = false;
        evidence.feedbackError = { stage, message: String(error.stack ?? error).slice(0, 2500) };
      }
      assert.equal(readFileSync(paths.contract, 'utf8'), conflict);
      await assertUnstarted('blocked');
      const remaining = (await board({ op: 'decisions' })).decisions;
      assert.deepEqual(remaining.map(({ id, state }) => [id, state]), [[card[0].id, 'pending']]);
      assert.deepEqual(await reports(), []);
      await capture('02-conflict-blocked');

      stage = '恢复真实原版本后由用户重核';
      const keepConflict = join(source, 'contracts-conflict-retained');
      renameSync(contracts, keepConflict);
      if (kind === 'rewritten') {
        mkdirSync(contracts);
        writeFileSync(paths.contract,sourceBody,{flag:'wx'});
        assert.deepEqual(fileProof(join(paths.saved,'contract.json')),swapped);
        assert.notDeepEqual(fileProof(paths.contract),swapped);
        assert.equal(fileProof(paths.contract).sha256,swapped.sha256);
      } else {
        renameSync(paths.saved, contracts);
        assert.deepEqual(fileProof(paths.contract),swapped,'须恢复原文件的字节、身份和时间戳');
      }
      const restored = fileProof(paths.contract);
      assert.equal(readFileSync(join(keepConflict, 'contract.json'), 'utf8'), conflict);
      await restart();
      await openBoard();
      await row().waitFor();
      assert.equal(await cardRows().count(), 1);
      await assertUnstarted('blocked');
      assert.deepEqual(await reports(), []);
      await capture('03-restored-awaiting-review');
      await selectCheck();

      const done = await wait(async () => {
        const messages = await reports();
        return messages.length && messages;
      }, '重核后未能完成原交接');
      assert.equal(done.length, 1);
      const [message] = done;
      assert.match(message.text, /^已完成并核对本次交付/);
      const report = message.personalDelivery;
      assert.equal(report.unstarted, undefined);
      assert.deepEqual(report.items.map((item) => [item.taskId, item.status ?? 'done']).sort(),
        order.map((job) => [ids[job], 'done']).sort());
      const pins = report.items.find((item) => item.taskId === consumer.id).receivedInputs;
      assert.deepEqual(pins, upstream.map((job) => ({
        taskId: ids[job], ...accepted[job], path: jobs[job].path, sha256: sha(job === 'source' ? sourceBody : secondBody),
      })));
      const task = await readTask('consumer');
      assert.equal(task.dependencyState, 'pinned');
      assert.equal(task.runs.length, 1);
      assert.deepEqual(commands(task.sessionId).map(({ state }) => state), ['consumed']);
      const inserts = (await view(task.sessionId)).messages.filter((entry) => entry.role === 'user');
      assert.equal(inserts.length, 1);
      assert.deepEqual(inserts[0].materials?.map(({ name, text }) => [name, text]),
        [['contract.json', sourceBody], ['approval.json', secondBody]]);
      assert.equal(evidence.events.filter((event) => event.role === 'consumer' && event.stage === 'Work 输入').length, 1);
      assert.equal(readFileSync(join(destination, consumerPath), 'utf8'), pageBody);
      assert.deepEqual(readdirSync(destination).sort(), ['keep.txt', consumerPath].sort());
      assert.deepEqual(fileProof(paths.contract), restored);
      assert.equal(readFileSync(join(source, secondPath), 'utf8'), secondBody);
      assert.equal(readFileSync(join(keepConflict, 'contract.json'), 'utf8'), conflict);
      assert.equal((await board({ op: 'decisionCount' })).count, 0);
      assert.equal((await view(owner)).messages.filter((entry) => entry.role === 'assistant').length, 1);
      const detail = await reportDetail(consumer.matterId);
      assert.deepEqual(detail.reports.map((item) => item.id), [message.id]);
      assert.deepEqual(detail.reports[0].transfers.map((pin) => pin.path), [sourcePath, secondPath]);
      await button('查看任务详情：' + matter).click();
      await button(/查看交付汇报/).waitFor();
      await capture('04-reviewed-and-transferred');
      evidence.reportId = message.id;
      evidence.pins = pins;
      evidence.checks.push('冲突版被面板拒绝且始终保留，复原后仍须本人重核，原下游仅启动一次并收到两份已验收快照');
    }
    evidence.safetyAndHandoffPassed = true;
    evidence.passed = isFailure || evidence.conflictFeedbackVisible === true;
    if (!evidence.passed) evidence.error = evidence.feedbackError;
  } catch (error) {
    evidence.error = { stage, message: String(error.stack ?? error).slice(0, 2500) };
    if (page && !page.isClosed()) {
      evidence.visible = (await page.locator('body').innerText().catch(() => '')).slice(0, 1400);
      await capture('diagnostic').catch(() => {});
    }
  } finally {
    ready.resolve();
    await profile?.close().catch((error) => evidence.errors.push(String(error)));
    await endpoint.close().catch((error) => evidence.errors.push(String(error)));
    evidence.errors.push(...endpoint.errors);
    evidence.fixtureRequests = endpoint.requests.length;
    if (evidence.errors.length) evidence.passed = false;
  }
}

for (const kind of ['failed', 'changed', 'rewritten']) await runCase(kind);
proof.passed = Object.values(proof.cases).every((result) => result.passed);
if (!proof.passed) process.exitCode = 1;
writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ passed: proof.passed, result: join(out, 'result.json') }));
