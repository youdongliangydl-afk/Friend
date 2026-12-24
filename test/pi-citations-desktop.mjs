// Controlled history-render acceptance for the shared ordinary/assistant source browser.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo, tool } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'citations');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = {
  kind: 'controlled-history-render',
  passed: false,
  sourceSha256,
  checks: [],
  errors: [],
  screenshots: [],
  copies: {},
};
const A = 'https://192.0.2.1/abs/2401.00001';
const B = 'https://example.org/long/' + 'a'.repeat(240) + '?token=' + 'b'.repeat(90);
const C = 'https://crossref.example/doi/10.1234/cite-proof';
const longTitle = '超长标题：' + '逐项核验可追溯来源并保留原始回执。'.repeat(8);
const fetchedTitle = '成功抓取：Alpha 论文原文',
  draft = '来源核查草稿保留，不随来源筛选改变',
  prompt = 'CITE-PROOF 读取三次';
const server = await fixture((body) => {
  const last = body.messages.at(-1),
    receipt = last.role === 'tool' ? last.tool_call_id : undefined;
  if (!receipt) return tool('read', { path: 'fixture.txt' }, 'cite_read_1');
  if (receipt !== 'cite_read_3')
    return tool('read', { path: 'fixture.txt' }, receipt === 'cite_read_1' ? 'cite_read_2' : 'cite_read_3');
  return '三次读取完成，来源已核查。';
});
const client = await isolatedApp(server, executable, { hidden: true });
let app, page, transcript;
const chat = () => page.locator('.pi-ordinary-chat').first(),
  composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot()),
  view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const citations = () => chat().locator('.pi-citations').first(),
  list = () => citations().locator('.pi-source-list');
const rows = () => list().locator('.pi-source:visible'),
  textOf = (locator) => locator.evaluate((el) => el.textContent);
const filter = (name) => citations().locator(`button[aria-label="${name}"]`);
const search = () => citations().locator('input[type="search"][aria-label="搜索来源"]');
const copyList = () => citations().getByRole('button', { name: '复制来源清单', exact: true }),
  copyLinks = () => list().getByRole('button', { name: '复制来源链接', exact: true });
const reset = () => citations().getByRole('button', { name: '清除来源筛选', exact: true });
const opened = () => app.evaluate(() => globalThis.__friendOpened.splice(0)),
  takeWrites = () => page.evaluate(() => window.__friendCopyProbe.writes.splice(0));
const waitRows = (count, message) => eventually(async () => (await rows().count()) === count, message);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
const waitWrite = async (message) => {
  let copied;
  await eventually(async () => {
    const writes = await takeWrites();
    if (!writes.length) return false;
    assert.equal(writes.length, 1, message + '产生多余写入');
    copied = writes[0];
    return true;
  }, message + '未写入剪贴板');
  return copied;
};
const installSpies = async () => {
  await page.evaluate(() => {
    const probe = (window.__friendCopyProbe = { writes: [], reject: false });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      get: () => ({
        writeText: async (value) => {
          if (probe.reject) {
            probe.reject = false;
            throw new DOMException('模拟剪贴板写入被拒绝', 'NotAllowedError');
          }
          probe.writes.push(String(value));
        },
      }),
    });
  });
  await app.evaluate(({ shell }) => {
    globalThis.__friendOpened = [];
    const stub = async (target) => {
      globalThis.__friendOpened.push(String(target));
    };
    for (const key of ['openExternal', 'openPath']) {
      try {
        shell[key] = stub;
      } catch {
        Object.defineProperty(shell, key, { configurable: true, value: stub });
      }
      if (shell[key] !== stub) throw new Error('无法拦截 ' + key);
    }
  });
};
try {
  let launched = await client.launch();
  app = launched.app;
  page = launched.page;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await composer().waitFor();
  const { id: sessionId, workspace } = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  assert.ok(workspace.startsWith(client.root + '/'));
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'fixture.txt'), '受控回放用的资料。\n');
  await composer().fill(prompt);
  await composer().press('Enter');
  await chat().getByText('三次读取完成，来源已核查。', { exact: true }).waitFor();
  await eventually(async () => (await view(sessionId)).session.status === 'idle', '受控会话未完成');
  assert.equal(server.requests.length, 4, '应为三次 read 加一次收尾请求');
  await composer().fill(draft);
  await eventually(async () => (await view(sessionId)).session.draft === draft, '草稿未保存');
  await client.closeWindow();
  const dir = join(client.data, 'pi-sessions', sessionId),
    files = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  assert.equal(files.length, 1, '隔离会话目录应只有一个 JSONL');
  transcript = join(dir, files[0]);
  const [headerLine, ...rest] = readFileSync(transcript, 'utf8').trimEnd().split('\n');
  assert.ok(files[0].endsWith('_' + JSON.parse(headerLine).id + '.jsonl'), '仅编辑隔离会话对应的 Pi 记录');
  const names = { cite_read_1: 'academic_search', cite_read_2: 'fetch_url', cite_read_3: 'academic_search' };
  const entries = rest.map((line) => JSON.parse(line)),
    receipts = new Map();
  let assistantCalls = 0;
  for (const entry of entries) {
    const message = entry.type === 'message' ? entry.message : undefined;
    if (!message) continue;
    if (message.role === 'assistant' && Array.isArray(message.content))
      for (const block of message.content)
        if (block.type === 'toolCall' && names[block.id]) {
          block.name = names[block.id];
          assistantCalls++;
        }
    if (message.role === 'toolResult' && names[message.toolCallId]) receipts.set(message.toolCallId, message);
  }
  assert.equal(assistantCalls, 3, '未找到三次 assistant toolCall');
  assert.equal(receipts.size, 3, '未找到三次受控 read 回执');
  const [r1, r2, r3] = ['cite_read_1', 'cite_read_2', 'cite_read_3'].map((id) => receipts.get(id));
  assert.ok([r1, r2, r3].every((r) => !r.isError));
  r1.toolName = 'academic_search';
  r1.details = {
    status: 'ok',
    tool: r1.toolName,
    searchAttempts: [
      { source: 'arxiv_web', state: 'error', reason: 'verification' },
      { source: 'crossref', state: 'matched' },
    ],
    sources: [
      { title: '候选重复标题应被成功抓取覆盖', url: A },
      { title: '候选重复标题应被成功抓取覆盖', url: A },
      { title: 'Crossref DOI 匹配来源', url: C },
      { title: longTitle, url: B },
    ],
  };
  r2.toolName = 'fetch_url';
  r2.content = [{ type: 'text', text: JSON.stringify({ finalUrl: A, text: '已读取文章正文。' }) }];
  r1.content = [{ type: 'text', text: JSON.stringify(r1.details) }];
  r2.details = { status: 'ok', tool: r2.toolName, sources: [{ title: fetchedTitle, url: A }] };
  r3.toolName = 'academic_search';
  r3.isError = true;
  r3.content = [{ type: 'text', text: '索引服务暂时不可用。' }];
  r3.details = {
    status: 'error',
    tool: r3.toolName,
    sources: [{ title: '失败来源不可展示 FAILED_SOURCE', url: 'https://failed.invalid/secret' }],
  };
  writeFileSync(transcript, [headerLine, ...entries.map((entry) => JSON.stringify(entry))].join('\n') + '\n');
  const fixtureBytes = readFileSync(transcript);
  launched = await client.launch();
  app = launched.app;
  page = launched.page;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await installSpies();
  await chat().waitFor();
  await page.evaluate(() => window.friendPi.browserSettingsUpdate({ linkMode: 'system' }));
  if (!(await chat().getByText('三次读取完成，来源已核查。', { exact: true }).count()))
    await page
      .locator('[data-session-id="' + sessionId + '"]')
      .first()
      .click();
  await citations().waitFor();
  const details = citations(),
    summary = details.locator(':scope > summary');
  await summary.waitFor();
  assert.match(await summary.innerText(), /3 个来源 · 已读取 1 页/, '来源摘要数量或已读取数');
  assert.equal(await details.evaluate((el) => el.open), false, '来源详情默认折叠');
  const history = await view(sessionId);
  assert.equal(history.messages.filter((m) => m.role === 'tool').length, 3, '回放工具回执数量');
  assert.equal(history.messages.filter((m) => m.role === 'tool').at(-1).error, true, '第三次失败回执');
  assert.equal(await composer().inputValue(), draft, '重启后草稿保留');
  proof.checks.push('replay-summary-and-draft');
  if (!(await details.evaluate((el) => el.open))) await summary.click();
  await eventually(() => details.evaluate((el) => el.open), '来源详情未展开');
  assert.equal(await rows().count(), 3, '来源按 URL 精确去重');
  for (const domain of ['192.0.2.1', 'example.org', 'crossref.example'])
    await list().getByText(domain, { exact: true }).waitFor();
  const listText = await textOf(list());
  for (const value of [fetchedTitle, longTitle, 'Crossref DOI 匹配来源', '已读取', '搜索候选'])
    assert.ok(listText.includes(value), '来源列表缺少 ' + value);
  assert.equal((listText.match(/已读取/g) ?? []).length, 1, '仅成功抓取计入已读取');
  assert.equal((listText.match(/搜索候选/g) ?? []).length, 2, '候选状态数量');
  assert.ok(!listText.includes('候选重复标题应被成功抓取覆盖'), '成功抓取应优先于候选标题');
  assert.ok(!listText.includes('FAILED_SOURCE') && !listText.includes('failed.invalid'), '失败来源不得展示');
  assert.deepEqual(await opened(), [], '展开来源不得自动 openUrl');
  assert.match(
    await chat().locator('.pi-tool-trace').first().innerText(),
    /arXiv 网页要求验证，已改用 Crossref/,
    '缺少搜索回退提示',
  );
  proof.checks.push('expanded-dedupe-domain-status-fallback');
  const scope = citations().locator('[aria-label="来源范围"]');
  await scope.waitFor();
  assert.equal(await scope.isVisible(), true, '多条来源应显示筛选范围');
  for (const [name, pressed] of [
    ['全部来源', 'true'],
    ['已读取', 'false'],
    ['搜索候选', 'false'],
  ]) {
    assert.equal(await filter(name).getAttribute('aria-label'), name);
    assert.equal(await filter(name).getAttribute('aria-pressed'), pressed);
  }
  assert.equal(await search().getAttribute('type'), 'search');
  assert.equal(await search().getAttribute('aria-label'), '搜索来源');
  proof.checks.push('filter-controls-aria');
  await copyList().click();
  const allCopied = await waitWrite('复制来源清单'),
    blocks = allCopied.split('\n\n');
  assert.equal(blocks.length, 3, '来源清单按空行分隔');
  const seen = new Map(
    blocks.map((block) => {
      const pair = block.split('\n');
      assert.equal(pair.length, 2, '来源清单每项为标题与 URL 两行');
      return [pair[1], pair[0]];
    }),
  );
  assert.deepEqual([...seen.keys()].sort(), [A, B, C].sort(), '复制来源清单覆盖所见来源');
  assert.equal(seen.get(A), fetchedTitle);
  assert.equal(seen.get(B), longTitle);
  assert.equal(seen.get(C), 'Crossref DOI 匹配来源');
  proof.copies.list = allCopied;
  const links = copyLinks();
  assert.equal(await links.count(), 3, '每行应有复制来源链接按钮');
  const copiedUrls = [];
  for (let index = 0; index < 3; index++) {
    await links.nth(index).click();
    copiedUrls.push(await waitWrite('复制来源链接'));
  }
  assert.deepEqual([...copiedUrls].sort(), [A, B, C].sort(), '复制链接为纯 URL');
  assert.ok(copiedUrls.includes(B), '长 URL 复制不得截断');
  proof.copies.links = copiedUrls;
  await page.evaluate(() => {
    window.__friendCopyProbe.reject = true;
  });
  await links.nth(0).click();
  const failureFeedback = await eventually(async () => {
    const status = chat()
      .locator('[role="status"], [aria-live]')
      .filter({ hasText: /复制失败/ });
    if (await status.count()) return (await status.first().innerText()).trim();
    const titled = chat().locator('[title*="复制失败"]');
    return (await titled.count()) ? await titled.first().getAttribute('title') : false;
  }, '剪贴板失败未反馈');
  assert.match(failureFeedback, /复制失败/);
  assert.deepEqual(await takeWrites(), [], '拒绝写入不应记录文本');
  proof.copies.failed = failureFeedback;
  proof.checks.push('copy-list-link-and-failure');
  const trace = chat().locator('.pi-execution-trace').first(),
    outer = trace.locator('.pi-tool-trace-collapse');
  if (!(await outer.evaluate((el) => el.open))) await outer.locator(':scope > summary').click();
  await eventually(() => outer.evaluate((el) => el.open), '执行过程未展开');
  const chronology = trace.locator('.pi-trace-steps');
  if (!(await chronology.evaluate((el) => el.open))) await chronology.locator(':scope > summary').click();
  const firstCard = trace.locator('.pi-trace-chronology > .pi-tool-card').first();
  await firstCard.locator(':scope > details > summary').click();
  const rawButton = firstCard.getByRole('button', { name: '复制原始工具回执', exact: true });
  await rawButton.waitFor();
  await rawButton.click();
  assert.equal(
    await waitWrite('复制原始工具回执'),
    history.messages.filter((m) => m.role === 'tool')[0].text,
    '复制原始工具回执保持一致',
  );
  proof.checks.push('raw-receipt-preserved');
  await outer.locator(':scope > summary').click();
  const matchOne = async (value, message) => {
    await search().fill(value);
    await eventually(
      async () => (await rows().count()) === 1 && (await textOf(list())).includes('Crossref DOI 匹配来源'),
      message,
    );
  };
  await matchOne('Crossref DOI', '标题搜索未生效');
  await matchOne('crossref.example', '域名搜索未生效');
  await matchOne('10.1234/cite-proof', 'URL 搜索未生效');
  await search().fill('');
  await filter('搜索候选').click();
  await waitRows(2, '候选取值筛选未生效');
  assert.equal(await filter('搜索候选').getAttribute('aria-pressed'), 'true');
  await filter('已读取').click();
  await waitRows(1, '已读取筛选未生效');
  await copyList().click();
  assert.equal(await waitWrite('复制单条来源清单'), fetchedTitle + '\n' + A, '单条所见列表也可复制');
  await filter('全部来源').click();
  await search().fill('no-such-source-zzz');
  await waitRows(0, '无命中仍显示来源');
  const emptyList = await list().evaluateAll((els) =>
    els.some((el) => el.children.length === 0 && !el.textContent.trim()),
  );
  assert.equal(emptyList, false, '无命中不应渲染空来源卡片');
  assert.match(
    await textOf(citations()),
    /没有.*?(匹配|符合|找到)|未找到|无匹配|无符合|无结果/,
    '无命中缺少提示',
  );
  await reset().waitFor();
  await shot('03-controlled-history-empty');
  await reset().click();
  await waitRows(3, '清除来源筛选未恢复列表');
  assert.equal(await search().inputValue(), '');
  assert.equal(await filter('全部来源').getAttribute('aria-pressed'), 'true');
  await filter('已读取').click();
  await search().fill('Alpha');
  await waitRows(1, '组合筛选未生效');
  await search().press('Escape');
  await eventually(async () => (await search().inputValue()) === '', '首次 Esc 未清空搜索词');
  assert.equal(await filter('已读取').getAttribute('aria-pressed'), 'true', '首次 Esc 不应清除范围');
  await search().press('Escape');
  await eventually(
    async () => (await filter('全部来源').getAttribute('aria-pressed')) === 'true',
    '二次 Esc 未清除来源范围',
  );
  await waitRows(3, '二次 Esc 未恢复全部来源');
  proof.checks.push('search-title-domain-url-empty-reset-esc');
  assert.equal(await composer().inputValue(), draft, '来源筛选搜索不改变草稿');
  const afterView = await view(sessionId);
  assert.equal(afterView.session.draft, draft);
  assert.deepEqual(
    afterView.messages.map((m) => m.id),
    history.messages.map((m) => m.id),
    '来源筛选搜索不改变历史',
  );
  proof.checks.push('draft-history-untouched');
  assert.deepEqual(await opened(), [], '点击前不应有自动打开');
  await rows().first().click();
  await eventually(
    async () => await app.evaluate(() => globalThis.__friendOpened.length === 1),
    '系统入口未收到链接',
  );
  assert.deepEqual(await opened(), [A], '点击来源按钮应通过 openUrl 打开一次');
  proof.checks.push('source-open-url-only');
  await citations().evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await shot('01-controlled-history-sources');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '外观', exact: true })
    .click();
  await page.getByRole('button', { name: '深色模式', exact: true }).click();
  await eventually(async () => (await snapshot()).settings.desktop.theme === 'dark', '深色模式未保存');
  await page.getByRole('button', { name: '返回会话', exact: true }).click();
  await citations().waitFor();
  if (!(await citations().evaluate((el) => el.open))) await citations().locator(':scope > summary').click();
  await eventually(() => citations().evaluate((el) => el.open), '返回会话后来源未展开');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 720));
  await eventually(() => page.evaluate(() => innerWidth <= 640), '窄窗未生效');
  const layout = await citations().evaluate((el) => {
    const right = el.getBoundingClientRect().right;
    return (
      el.scrollWidth <= el.clientWidth + 2 &&
      Array.from(el.querySelectorAll('.pi-source')).every((b) => b.getBoundingClientRect().right <= right + 2)
    );
  });
  assert.ok(layout, '窄栏来源横向溢出');
  const longBtn = list().locator('.pi-source').filter({ hasText: '超长标题' });
  assert.equal(await longBtn.count(), 1, '长标题来源应渲染');
  const narrowText = await textOf(list());
  assert.ok(
    narrowText.includes(longTitle) && narrowText.includes('Crossref DOI 匹配来源'),
    '长标题不得截断文本',
  );
  const longAttr = (await longBtn.getAttribute('title')) ?? '';
  assert.ok(longAttr === B || longAttr.includes(B) || longAttr.includes(longTitle), '长 URL 应保留完整提示');
  await search().evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await eventually(
    async () =>
      await search().evaluate((el) => {
        const b = el.getBoundingClientRect();
        return b.top > 20 && b.bottom < innerHeight - 130;
      }),
    '窄窗中应能看见来源搜索',
  );
  await shot('04-controlled-history-dark-narrow');
  assert.deepEqual(await takeWrites(), [], '没有多余剪贴板写入');
  assert.deepEqual(await opened(), [], '没有额外打开来源');
  assert.equal(server.requests.length, 4, '不得发送后续消息');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  assert.ok(readFileSync(transcript).equals(fixtureBytes), '回放不得改写会话记录');
  proof.checks.push('no-side-effects');
  proof.passed = true;
  console.log('PASS 受控历史渲染来源筛选、搜索、Esc、复制与窄窗深色');
} catch (error) {
  proof.errors.push(error instanceof Error ? error.message : String(error));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
