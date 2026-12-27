// Regression for stale numeric evidence in the delivery reader. The existing
// loopback fixture delivers both equal-total CSVs and a two-page PDF.
// node test/pi-receipt-switch-desktop.mjs [absolute candidate executable] [--xlsx]
// --xlsx uses one local copy of a bundled two-sheet fixture in a new profile.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, textOf, tool, toolNames } from './pi-desktop-fixture.mjs';
import { cases, receiptFixture, sha } from './pi-receipt-fixture.mjs';

const workbook = process.argv.includes('--xlsx');
const executable = process.argv.slice(2).find(arg => arg !== '--xlsx') ?? process.env.FRIEND_TEST_CANDIDATE;
const root = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright', String(Date.now())));
mkdirSync(root, { recursive:true, mode:0o700 });
const out = join(root, workbook ? 'receipt-sheet' : 'receipt-switch');
mkdirSync(out, { mode:0o700 });
const dist = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256, commit } = JSON.parse(readFileSync(join(dist, 'build-info.json')));
const long = '编号,读数\n' + Array.from({length:38}, (_, i) => 'P' + i + ',' + (7100 + i)).join('\n');
const sample = workbook && readFileSync(join(repo, 'test/fixtures/office-sample.xlsx'));
const spec = workbook ? {
  title:'工作簿预览', prompt:'请将 template.xlsx 原样复制到 report.xlsx，核验两张工作表，保留原件。',
  source:'template.xlsx', input:sample, outputs:{'report.xlsx':sample},
} : { ...cases.files, prompt:cases.files.prompt + '另外生成长表 readings.csv。',
  outputs:{ ...cases.files.outputs, 'readings.csv':long } };
const log = { sourceSha256, commit, passed:false, fixtureModel:true, liveModel:false, externalDelivery:false,
  events:[], inspected:[], workerStarts:[], errors:[], paths:[], failures:[] };
function workbookFixture() {
  return fixture((body, index) => {
    assert.ok(index < 15);
    const user = lastUser(body);
    const last = body.messages.at(-1);
    const key = last.role === 'tool' ? last.tool_call_id : undefined;
    const receipt = key && JSON.parse(textOf(last));
    log.events.push({ index, key, user, receipt });
    if (toolNames(body).includes('task_create')) {
      if (user.includes('[Friend 任务事件]')) {
        const event = JSON.parse(user.split('[Friend 任务事件]').at(-1)).find(e => e.eventKind === 'review');
        if (!event) return '等待本次交付。';
        if (!key) return tool('task_inspect', { taskId:event.taskId }, 'check');
        if (key === 'check') {
          assert.equal(receipt.status, 'review');
          assert.deepEqual(receipt.deliveryVersion.problems, []);
          assert.equal(receipt.deliveryVersion.files[0].sha256, sha(sample));
          return tool('task_review', { taskId:event.taskId, runId:receipt.runId, verdict:'done',
            summary:'已核对工作簿两个工作表。' }, 'done');
        }
        assert.equal(receipt.status, 'done');
        return '工作簿已核验。';
      }
      if (!key) return tool('task_create', { title:spec.title, goal:spec.prompt, agentMode:'standard',
        outputPaths:['report.xlsx'] }, 'create');
      assert.ok(receipt.taskId);
      return '已委派。';
    }
    assert.ok(user.includes(spec.prompt));
    if (!key) {
      log.workerStarts.push({ index });
      return tool('run_shell', { command:'cp template.xlsx report.xlsx' }, 'copy');
    }
    if (key === 'copy') {
      assert.equal(receipt.projectChange?.status, 'integrated');
      return tool('verify_deliverable', { path:'report.xlsx', expectedSha256:sha(sample),
        requiredText:['1200','交付清单'] }, 'verified');
    }
    assert.equal(receipt.verified, true);
    return '已生成并核验工作簿。';
  });
}
const model = workbook ? await workbookFixture() : await receiptFixture(spec, log);
let client, page, app;
const button = (name, root = page) => root.getByRole('button', { name, exact:true }).filter({visible:true}).first();
const pane = () => page.locator('[data-delivery-reader]');
const audit = () => pane().locator('[data-delivery-audit]');
const fileSelector = () => pane().getByLabel('查看交付及来源');
const table = path => pane().getByRole('table', {name:path, exact:true});
const save = (file, data) => writeFileSync(join(out, file), JSON.stringify(data,null,2)+'\n', { flag:'wx', mode:0o600 });
async function shot(id) {
  await page.mouse.move(5, 5);
  await page.screenshot({ path:join(out, id+'.png'), animations:'disabled', scale:'css' });
}
async function evidence(id) {
  await audit().waitFor();
  const state = await pane().evaluate(el => {
    const section = el.querySelector('[data-delivery-audit]');
    return {
      title: el.querySelector('.fr-title strong').textContent,
      file: el.querySelector('.fr-files select')?.selectedOptions[0].textContent,
      focus: section.querySelector(':scope > p')?.textContent,
      value: section.querySelector('input').value,
      status: section.dataset.status,
      verdict: section.querySelector('.fr-verdict')?.innerText,
      text: section.innerText,
    };
  });
  await shot(id);
  return state;
}
async function open(path) {
  await button('对照预览 ' + path).click();
  await table(path).waitFor();
}
async function clickNumber(value, row) {
  const target = pane().locator('[data-row-number="' + row + '"] [data-review-number="' + value + '"]');
  await target.first().click();
  await audit().waitFor();
}
async function run(id, from, value, row, navigate, to = from, expected) {
  await open(from);
  await clickNumber(value, row);
  const before = await evidence(id + '-before');
  assert.equal(before.title, from);
  assert.ok(before.focus?.includes(from));
  assert.equal(before.value, value);
  if (expected) assert.equal(before.status, expected);
  await navigate();
  await table(to).waitFor();
  await audit().waitFor({ state:'hidden' });
  const preview = {
    file:await fileSelector().count() ? await fileSelector().locator('option:checked').textContent() : to,
    position:await pane().locator('.fr-footer').innerText(),
    content:await table(to).innerText(),
  };
  await shot(id + '-preview');
  await button('核对数字', pane()).click();
  const after = await evidence(id + '-after');
  assert.equal(after.title, to);
  const stale = !!before.status && after.status === before.status && after.value === value &&
    after.focus === before.focus && after.verdict === before.verdict;
  log.paths.push({ id, from, to, before, preview, after, stale });
  if (stale) log.failures.push(id);
  assert.equal(after.value,'');
  assert.equal(after.status,undefined);
  assert.equal(after.verdict,undefined);
  assert.equal(await page.locator('[data-delivery-preview][aria-expanded="true"]').getAttribute('aria-label'), '对照预览 ' + to);
  await button('关闭交付预览', pane()).click();
  await pane().waitFor({ state:'hidden' });
}

async function testTables() {
  const selectFile = name => () => fileSelector().selectOption({ label:'交付 · ' + name });
  await run('01-dropdown', 'bill.csv', '208', 4, selectFile('sample.csv'), 'sample.csv', 'matched');
  await run('02-reverse', 'sample.csv', '208', 4, selectFile('bill.csv'), 'bill.csv', 'mismatch');
  await run('03-row', 'bill.csv', '100', 2, async () => {
    await button('预览', pane()).click();
    await pane().locator('[data-row-number="3"] th button').click();
    await pane().locator('[data-row-number="3"][aria-selected=true]').waitFor();
  }, 'bill.csv', 'matched');
  const nextPage = async () => {
    await button('预览', pane()).click();
    await button('下一页', pane()).click();
    await pane().locator('[data-page-number="2"]').waitFor();
  };
  await run('04-pdf', 'pages.pdf', '1', 1, nextPage);
  await run('05-csv-page', 'readings.csv', '7100', 2, nextPage);
  // Entry from the conversation remounts the reader; contrast the within-pane selector.
  await run('06-chat', 'bill.csv', '208', 4, () => open('sample.csv'), 'sample.csv', 'matched');
}

try {
  client = await isolatedApp(model, executable, { hidden:true });
  const project = join(client.root, spec.title);
  mkdirSync(project);
  writeFileSync(join(project, spec.source), spec.input);
  ({ app, page, launchMarks:log.launch } = await client.launch());
  page.on('pageerror', err => log.errors.push(err.message));
  await page.setViewportSize({width:1300, height:920});
  await button('Personal Agent').click();
  await button('主对话').click();
  await app.evaluate(({dialog}, path) => {
    const previous = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = previous;
      return {canceled:false, filePaths:[path]};
    };
  }, project);
  await button('委派项目').click();
  await button('选择项目文件夹').click();
  await eventually(async () => (await button('委派项目').getAttribute('title')) === project, '未绑定合成项目');
  const editor = page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true}).first();
  await editor.fill(spec.prompt);
  await editor.press('Enter');
  log.receipt = await eventually(async () => {
    assert.deepEqual([...model.errors,...log.errors], []);
    return page.evaluate(async () => {
      const { assistantId } = await window.friendPi.snapshot();
      const personal = await window.friendPi.view(assistantId);
      return personal.session.status === 'idle' && personal.messages.find(m => m.personalDelivery)?.personalDelivery;
    });
  }, '交付未完成', 45_000);
  const [item] = log.receipt.items;
  assert.equal(item.status ?? 'done', 'done');
  for (const [name, data] of Object.entries({[spec.source]:spec.input, ...spec.outputs})) {
    const bytes = readFileSync(join(project, name));
    assert.equal(sha(bytes), sha(data));
    writeFileSync(join(out, name), bytes, { flag:'wx' });
  }
  log.initialRequests = model.requests.length;
  if (workbook) {
    await run('07-sheet', 'report.xlsx', '1200', 2, async () => {
      await button('预览', pane()).click();
      const select = pane().getByLabel('工作表', { exact:true });
      assert.equal(await select.inputValue(), '概览');
      await select.selectOption({ label:'明细' });
      await table('report.xlsx').getByText('交付清单', { exact:true }).waitFor();
      assert.doesNotMatch(await table('report.xlsx').innerText(), /1200/);
    });
  } else await testTables();
  log.endingRequests = model.requests.length;
  assert.equal(log.initialRequests, log.endingRequests, '预览不应新增模型调用');
  assert.equal(log.workerStarts.length, 1);
  assert.deepEqual(log.failures, [], '切换定位后仍展示旧数字的核对记录');
  log.passed = true;
} catch (error) {
  log.error = String(error.stack ?? error);
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
} finally {
  await client?.close().catch(e => log.errors.push(String(e)));
  await model.close().catch(e => log.errors.push(String(e)));
  log.errors.push(...model.errors);
  if (log.errors.length) log.passed = false;
  save('requests.json', model.requests.map(({headers:_, ...request}) => request));
  save('result.json',log);
  console.log(JSON.stringify({out,passed:log.passed,paths:log.paths.map(r => [r.id,r.stale]),error:log.error,errors:log.errors}));
  if (!log.passed) process.exitCode = 1;
}
