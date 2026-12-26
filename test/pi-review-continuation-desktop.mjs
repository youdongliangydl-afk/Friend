// Controlled Electron acceptance. Run from Friend after building the candidate.
// node test/pi-review-continuation-desktop.mjs [absolute packaged executable]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, textOf, tool, toolNames } from './pi-desktop-fixture.mjs';

const candidate = process.argv[2] ?? process.env.FRIEND_TEST_CANDIDATE;
const executable = candidate === 'dev' ? undefined : candidate;
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'review-continuation');
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
assert.ok(sourceSha256, '候选缺少源码指纹');
mkdirSync(output, { recursive: true });
const proof = { sourceSha256, passed: false, usesRealServices: false, scenarios: [] };

// The fixture's JSON errors carry a different SDK display string. Fault this one
// request at the HTTP boundary with a bodyless, upstream-style Bad Gateway.
async function faultGateway(origin, shouldFail) {
  const errors = [];
  const blocked = [];
  const target = new URL('/v1/chat/completions', origin);
  assert.equal(target.hostname, '127.0.0.1');
  const server = createServer(async (incoming, outgoing) => {
    outgoing.on('error', () => {});
    if (incoming.method !== 'POST' || incoming.url !== target.pathname) {
      blocked.push(incoming.method);
      return outgoing.writeHead(403).end();
    }
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (shouldFail(JSON.parse(bytes.toString('utf8')))) {
        outgoing.writeHead(502, { 'content-length': 0 }).end();
        return;
      }
      const upstream = request(target, {
        method: 'POST',
        headers: {
          authorization: incoming.headers.authorization ?? '',
          'content-type': 'application/json',
          'content-length': bytes.length,
        },
      }, (reply) => {
        outgoing.writeHead(reply.statusCode, reply.headers);
        reply.pipe(outgoing);
      });
      upstream.on('error', (error) => {
        if (outgoing.destroyed) return;
        errors.push(error.message);
        if (!outgoing.headersSent) outgoing.writeHead(500);
        outgoing.end();
      });
      outgoing.once('close', () => {
        if (!outgoing.writableFinished) upstream.destroy();
      });
      upstream.end(bytes);
    } catch (error) {
      errors.push(String(error));
      if (!outgoing.destroyed) outgoing.writeHead(500).end();
    }
  });
  server.on('connect', (_incoming, socket) => {
    blocked.push('CONNECT');
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`, errors, blocked,
    close: () => new Promise((done) => {
      server.close(done);
      server.closeAllConnections();
    }),
  };
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const transport = '交付核验时服务连接中断。';
const onlyReviewTools = ['task_inspect', 'task_review'];
const decisionTitle = '交付核验中断 · 普通报表核验';
const completedSummary = '已核对原工作成果和本轮写入回执。';
const actionLabels = { resume:'继续只读核验', finish:'保留结果并结束' };
const quietSampleMs = 1000;
const decisionTimeout = 90_000;

async function scenario(action) {
  const evidence = {
    action, passed:false, stage:'准备', inspections:[], workStarts:0, writes:0, screenshots:[], errors:[],
  };
  proof.scenarios.push(evidence);
  const marker = `R1_REVIEW_CONTINUATION_${action.toUpperCase()}`;
  const matterTitle = '普通委托核验断线 ' + action;
  const filename = 'review-source.md';
  const contents = `# 合成报表\n\n核验值 ${marker}\n`;
  const goal = `请在本事项的授权项目中只派一个普通任务，用内置写文件工具生成 ${filename}，写入核验值 ${marker}。不用终端，不联网，不外发。完成后核对原文件并汇报一次。`;
  const workGoal = `只用写文件工具在当前项目中生成 ${filename}，写入核验值 ${marker}，不用终端，不联网，不外发。`;
  const callId = (kind) => `${marker}_${kind}`;
  const attempts = new Map();
  const faults = new Map();
  let submitted = false;
  let created, owner, page, app, client, gateway;

  const server = await fixture((body) => {
    const user = lastUser(body);
    const last = body.messages.at(-1);
    const responseId = last?.role === 'tool' ? last.tool_call_id : undefined;
    const names = toolNames(body);
    if (user.startsWith('[Friend 任务事件] ')) {
      const [task] = JSON.parse(user.slice('[Friend 任务事件] '.length));
      assert.ok(created && task?.taskId === created.taskId, '核验须指向原执行');
      if (responseId === callId('review')) {
        assert.equal(JSON.parse(textOf(last)).status, 'done');
        return '原执行已核对。';
      }
      if (responseId && attempts.has(responseId)) {
        assert.ok(submitted && action === 'resume', '此轮工具回执之后应收到故障');
        const detail = JSON.parse(textOf(last));
        const observation = attempts.get(responseId);
        assert.equal(observation.number, 3);
        assert.equal(detail.runId, observation.runId);
        const candidate = detail.deliveryFiles.find((entry) => entry.path === filename);
        assert.equal(candidate?.version, observation.version);
        assert.equal(candidate?.version, evidence.version);
        return tool('task_review', {
          taskId: task.taskId, runId: detail.runId, verdict:'done', summary:completedSummary,
        }, callId('review'));
      }
      assert.equal(last?.role, 'user', '只接受新核验或对应工具回执');
      const number = attempts.size + 1;
      if (number === 1) assert.ok(names.includes('task_create'), '首次应走普通后台协调');
      else assert.deepEqual([...names].sort(), onlyReviewTools, '续核只允许检查现有成果和提交核验');
      assert.ok(number <= 2 || (number === 3 && submitted && action === 'resume'), '发生意外核验重发');
      const id = callId('inspect_' + number);
      const observation = { number, id, tools:[...names].sort() };
      attempts.set(id, observation);
      evidence.inspections.push(observation);
      return tool('task_inspect', { taskId:task.taskId }, id);
    }
    assert.ok(user.includes(marker), '收到其他模型请求');
    if (names.includes('task_create')) {
      if (responseId === callId('dispatch')) {
        assert.equal(created, undefined, '同一次委托出现第二份派工回执');
        created = JSON.parse(textOf(last));
        assert.ok(created.taskId && created.sessionId);
        return '工作已安排。';
      }
      assert.equal(last?.role, 'user');
      return tool('task_create', {
        title:'普通报表核验', goal:workGoal, agentMode:'standard', projectIndex:1, noTerminal:true,
        outputPaths:[filename],
      }, callId('dispatch'));
    }
    assert.ok(user.includes(workGoal), '执行会话没有收到原委派');
    if (responseId === callId('write')) return '原报表已写入工作目录。';
    assert.equal(last?.role, 'user');
    evidence.workStarts++;
    evidence.writes++;
    assert.equal(evidence.workStarts, 1, 'Work 收到重复执行输入');
    return tool('write', { path:filename, content:contents }, callId('write'));
  });

  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((session) => window.friendPi.view(session), id);
  const board = (query) => page.evaluate((input) => window.friendPi.personalTasks(input), { ownerId:owner, ...query });
  const visible = (locator) => locator.filter({ visible:true }).first();
  const button = (name, root = page) => visible(root.getByRole('button', { name, exact:typeof name === 'string' }));
  const decision = () => page.locator('.pi-board-decision').filter({
    has:page.getByRole('heading', { name:decisionTitle, exact:true }),
  });
  const reports = async () => (await view(owner)).messages.filter((message) => message.personalDelivery);
  const task = async () => (await snapshot()).tasks.find((item) => item.id === created?.taskId);
  const file = () => {
    const path = join(client.workspace, filename);
    const info = statSync(path, { bigint:true });
    const bytes = readFileSync(path);
    assert.equal(bytes.toString('utf8'), contents);
    return { sha256:sha(bytes), identity:[info.dev, info.ino, info.mtimeNs].map(String).join('/') };
  };
  async function start() {
    ({ app, page } = await client.launch());
    page.on('pageerror', (error) => evidence.errors.push(error.message));
    await page.setViewportSize({ width:1200, height:900 });
  }
  async function screenshot(label) {
    const path = action + '-' + label + '.png';
    await page.screenshot({ path:join(output, path), animations:'disabled', scale:'css' });
    evidence.screenshots.push(path);
  }
  async function assertWorkUnchanged() {
    const current = await task();
    assert.equal(current.sessionId, created.sessionId);
    assert.equal(current.currentRunId, evidence.runId);
    assert.deepEqual(current.runs.map(({ id }) => id), [evidence.runId]);
    assert.deepEqual(current.files.map(({ version }) => version), [evidence.version]);
    assert.deepEqual(file(), evidence.file);
    const messages = (await view(current.sessionId)).messages;
    assert.equal(messages.filter(({ role }) => role === 'user').length, 1);
    const writes = messages.filter((entry) => entry.role === 'tool' && entry.tool === 'write' && entry.applied === true);
    assert.deepEqual(writes.map(({ id }) => id), [evidence.version]);
    assert.equal(writes[0].after, contents);
    assert.equal(evidence.workStarts, 1);
    assert.equal(evidence.writes, 1);
  }
  async function assertBlocked() {
    assert.equal(await page.locator('.pi-board-decision').count(), 1);
    await decision().getByText(transport, { exact:false }).waitFor();
    await decision().getByRole('radio', { name:/^继续只读核验/ }).waitFor();
    await decision().getByRole('radio', { name:/^保留结果并结束/ }).waitFor();
    await page.getByRole('heading', { name:'待我处理 1', exact:true }).waitFor();
    assert.equal((await board({ op:'decisionCount' })).count, 1);
    assert.deepEqual(await reports(), [], '决定未处理前不得发终报');
    assert.equal((await view(owner)).messages.filter(({ role }) => role === 'assistant').length, 0);
    assert.equal((await task()).status, 'review');
    await assertWorkUnchanged();
  }

  try {
    gateway = await faultGateway(server.origin, (body) => {
      const last = body.messages.at(-1);
      if (last?.role !== 'tool' || !attempts.has(last.tool_call_id)) return false;
      if (!lastUser(body).startsWith('[Friend 任务事件] ')) return false;
      const observation = attempts.get(last.tool_call_id);
      const detail = JSON.parse(textOf(last));
      assert.equal(detail.status, 'review');
      const file = detail.deliveryFiles.find((entry) => entry.path === filename);
      assert.ok(file?.version && detail.runId, '故障必须发生在取得真实 Work 回执之后');
      const checked = detail.deliveryVersion?.files.find((entry) => entry.path === filename);
      assert.equal(checked?.sha256, sha(contents), '核验必须读回本轮项目文件');
      Object.assign(observation, { taskId:created.taskId, runId:detail.runId, version:file.version, sha256:checked.sha256 });
      if (observation.number > 2) return false;
      faults.set(observation.id, (faults.get(observation.id) ?? 0) + 1);
      return true;
    });
    client = await isolatedApp(gateway, executable, { hidden:true });
    await start();
    await button('Personal Agent').click();
    owner = await eventually(async () => (await snapshot()).assistantId, '个人助理尚未初始化');
    await button('任务面板').click();
    await page.getByRole('heading', { name:'任务面板', exact:true }).waitFor();
    // The OS directory chooser selects only the fixture workspace. The product
    // still sees a normal user selection and checks the actual project path.
    await app.evaluate(({ dialog }, directory) => {
      const open = dialog.showOpenDialog.bind(dialog);
      dialog.showOpenDialog = async (...args) => {
        const options = args.at(-1);
        if (options?.title !== '关联本地项目') return open(...args);
        dialog.showOpenDialog = open;
        return { canceled:false, filePaths:[directory] };
      };
    }, client.workspace);
    evidence.stage = '在 Personal 面板发起普通委托';
    await button('新建事项', page.locator('.pi-board')).click();
    const editor = page.getByRole('dialog', { name:'新建事项', exact:true });
    await editor.getByLabel('事项名称').fill(matterTitle);
    await editor.getByLabel('事项目标').fill(goal);
    await button('添加文件夹', editor).click();
    await editor.getByLabel('已关联项目').getByText('workspace', { exact:true }).waitFor();
    await button('交给助理', editor).click();
    await editor.waitFor({ state:'hidden' });

    const badge = () => button('Personal Agent · 待我处理 1');
    evidence.stage = '在面板确认本次委托的项目';
    const projectCard = page.locator('.pi-board-decision').filter({
      has:page.getByRole('heading', { name:'选择委派项目 · 本事项的授权', exact:true }),
    });
    await badge().waitFor();
    await badge().click();
    await projectCard.getByText(client.workspace, { exact:true }).waitFor();
    await projectCard.getByRole('radio', { name:/^workspace/ }).check();
    await button('提交决定', projectCard).click();
    await projectCard.waitFor({ state:'hidden' });

    evidence.stage = '已完成 Work 后耗尽两轮核验';
    await eventually(async () => (await task())?.status === 'review', '原 Work 未进入实际核验', decisionTimeout);
    await eventually(() => faults.size === 2, '原核验和自动续核尚未收到两轮故障', decisionTimeout);
    await badge().waitFor({ timeout:decisionTimeout });
    await badge().click();
    await decision().waitFor();
    assert.equal(attempts.size, 2);
    assert.equal(faults.size, 2, '原核验和自动续核都应实际收到 502');
    const blocked = await task();
    const matter = (await snapshot()).matters.find((item) => item.title === matterTitle);
    assert.ok(matter?.id && matter.projects.length === 1);
    assert.equal(matter.projects[0], client.workspace);
    assert.equal(blocked.matterId, matter.id);
    assert.equal(blocked.workspace, client.workspace);
    assert.equal(blocked.deliveryScoped, undefined, '必须使用普通委托');
    evidence.matterId = matter.id;
    evidence.taskId = blocked.id;
    evidence.sessionId = blocked.sessionId;
    evidence.runId = blocked.currentRunId;
    evidence.version = blocked.files[0].version;
    evidence.file = file();
    assert.ok(evidence.inspections.every((entry) => entry.runId === evidence.runId && entry.version === evidence.version));
    await assertBlocked();
    await screenshot('01-before-restart');

    evidence.stage = '重启后恢复同一待处理事项';
    await client.closeWindow();
    await start();
    assert.equal(await eventually(async () => (await snapshot()).assistantId, '重启后助理尚未加载'), owner);
    await badge().waitFor();
    await badge().click();
    await decision().waitFor();
    await assertBlocked();
    await new Promise((done) => setTimeout(done, quietSampleMs));
    assert.equal(attempts.size, 2, '重启不得自动续核');
    await screenshot('02-after-restart');

    evidence.stage = actionLabels[action];
    await decision().getByRole('radio', { name:new RegExp('^' + actionLabels[action]) }).check();
    submitted = true;
    await button('提交决定', decision()).click();
    const expected = action === 'resume' ? 'done' : 'failed';
    const report = await eventually(async () => {
      const current = await reports();
      assert.ok(current.length <= 1, '同一委托重复终报');
      return current[0];
    }, '选择后的终报缺失', 40_000);
    const data = report.personalDelivery;
    assert.equal(data.items.length, 1);
    const [item] = data.items;
    assert.equal(item.taskId, evidence.taskId);
    assert.equal(item.sessionId, evidence.sessionId);
    assert.equal(item.runId, evidence.runId);
    assert.equal(item.status ?? 'done', expected);
    assert.equal((await task()).status, expected);
    assert.equal((await board({ op:'decisionCount' })).count, 0);
    if (action === 'resume') {
      assert.equal(attempts.size, 3);
      assert.equal(item.summary, completedSummary);
      assert.equal(item.files.length, 1);
      assert.equal(item.files[0].path, filename);
      assert.equal(item.files[0].version, evidence.version);
      assert.equal(item.files[0].snapshotAvailable, true);
      assert.equal(evidence.inspections.at(-1).sha256, evidence.file.sha256);
    } else {
      assert.equal(attempts.size, 2, '保留并结束不得启动核验');
      assert.match(item.summary, /尚未通过验收/);
      assert.deepEqual(item.files, [], '未验收的原件不能列为已交付');
      assert.deepEqual(item.effects, [{ path:filename, kind:'write' }]);
    }
    await assertWorkUnchanged();
    const detail = await board({ op:'detail', itemId:evidence.matterId });
    assert.deepEqual(detail.reports.map(({ id }) => id), [report.id]);
    assert.equal(detail.reports[0].outcome ?? 'done', expected);
    const matterRow = button('查看任务详情：' + matterTitle, page.locator('.pi-board-list'));
    await matterRow.click();
    await button(/^查看交付汇报/, page.locator('.pi-board-reports')).click();
    const summary = action === 'resume' ? completedSummary : '本次成果尚未通过验收。';
    await page.locator('.pi-manager-chat').getByText(summary, { exact:false }).first().waitFor();
    await screenshot('03-report');
    evidence.report = { id:report.id, outcome:expected, summary:item.summary };

    evidence.stage = '再重启核对终报和 Work 次数';
    await client.closeWindow();
    await start();
    await eventually(async () => (await snapshot()).assistantId === owner, '重启后助理尚未加载');
    await new Promise((done) => setTimeout(done, quietSampleMs));
    assert.deepEqual((await reports()).map(({ id }) => id), [report.id]);
    assert.equal((await view(owner)).messages.filter(({ role }) => role === 'assistant').length, 1);
    assert.equal((await board({ op:'decisionCount' })).count, 0);
    assert.equal(attempts.size, action === 'resume' ? 3 : 2);
    await assertWorkUnchanged();
    assert.deepEqual([...gateway.errors, ...gateway.blocked, ...server.errors, ...server.blocked, ...evidence.errors], []);
    evidence.passed = true;
  } catch (error) {
    evidence.errors.push(error.stack ?? String(error), ...server.errors, ...(gateway?.errors ?? []));
    if (page && !page.isClosed()) {
      const finalOwner = owner && await view(owner).catch(() => undefined);
      const finalTask = created && await task().catch(() => undefined);
      evidence.lastObserved = {
        ownerStatus:finalOwner?.session.status, ownerError:finalOwner?.session.error,
        taskStatus:finalTask?.status, runId:finalTask?.currentRunId,
      };
      await screenshot('failure').catch(() => {});
    }
    throw error;
  } finally {
    evidence.faults = [...faults].map(([inspection, httpResponses]) => ({ inspection, httpStatus:502, httpResponses }));
    try {
      await client?.close();
    } finally {
      try { await gateway?.close(); } finally { await server.close(); }
    }
  }
}

try {
  const failures = [];
  for (const action of ['resume', 'finish']) {
    try {
      await scenario(action);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, '桌面核验续接未通过');
  proof.passed = true;
  console.log('PASS resume and finish', join(output, 'result.json'));
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
}
