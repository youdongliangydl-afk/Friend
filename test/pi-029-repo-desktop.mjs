// Run after the coordinated Pi build: node test/pi-029-repo-desktop.mjs
// --writes runs only G02/G03/G06 with a new disposable repository and mocked native dialogs.
// --seed-only checks the synthetic Git fixture offline without starting Electron.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, model, repo } from './pi-desktop-fixture.mjs';

const qa = resolve(repo, '../qa/repo-client');
mkdirSync(qa, { recursive: true });
const snippet = ['  const key = "榆树_725";', '  const value = key.trim();', '  return value;'].join('\n');
const contents = [
  '// OUTSIDE_BEFORE_405', 'export function join() {',
  ...Array.from({ length: 20 }, (_, i) => '  // step ' + (i + 1)), snippet, '}', '// OUTSIDE_AFTER_904', '',
].join('\n');
const path = 'src/join.ts';
const prompt = '解释这段代码，保留我写的这句草稿。';
const answer = '已收到所选片段。';
const digest = data => createHash('sha256').update(data).digest('hex');

function synthetic(root) {
  const cwd = join(root, 'repo-029');
  mkdirSync(cwd);
  // No inherited user Git configuration, hooks, remote URLs or credentials.
  const git = (args, input) => execFileSync('/usr/bin/git', args, {
    cwd, input, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, LANG: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '' },
  }).trimEnd();
  git(['init', '--quiet', '--initial-branch=main', '--template=']);
  // Manufacture a local DAG. All four references share the root, and each tip is unique.
  let stream = '';
  const data = text => 'data ' + Buffer.byteLength(text) + '\n' + text + '\n';
  function revision(n, ref, parent, subject, files) {
    stream += 'commit refs/' + ref + '\nmark :' + n + '\ncommitter QA_029 <qa@example.invalid> ' +
      (1700000000 + n * 60) + ' +0000\n' + data(subject + '\n');
    if (parent) stream += 'from :' + parent + '\n';
    for (const [name, text] of Object.entries(files)) stream += 'M 100644 inline ' + name + '\n' + data(text);
    stream += '\n';
  }
  revision(1, 'heads/main', 0, '共同起点', { [path]: contents, 'both.txt': 'BASE_370\n', 'index.txt': 'HEAD_511\n' });
  for (let i = 2; i <= 42; i++)
    revision(i, 'heads/main', i - 1, '主线记录 ' + i, { 'counter.txt': i + '\n' });
  revision(43, 'heads/topic', 1, '仅本地分支', { 'a.txt': 'LOCAL_A_115\n', 'z.txt': 'LOCAL_Z_116\n' });
  revision(44, 'remotes/mock/topic', 1, '仅远程跟踪引用', { 'r.txt': 'REMOTE_224\n' });
  revision(45, 'tags/preview', 1, '仅标签可达', { 't.txt': 'TAG_885\n' });
  git(['fast-import', '--quiet'], stream + 'done\n');
  git(['read-tree', 'HEAD']);
  git(['checkout-index', '--all']);
  writeFileSync(join(cwd, 'both.txt'), 'STAGED_370\n');
  writeFileSync(join(cwd, 'index.txt'), 'STAGED_511\n');
  git(['update-index', 'both.txt', 'index.txt']);
  writeFileSync(join(cwd, 'both.txt'), 'UNSTAGED_370\n');
  writeFileSync(join(cwd, 'fresh.txt'), 'UNTRACKED_501\n');
  const state = () => ({
    branch: git(['symbolic-ref', 'HEAD']), refs: git(['show-ref']), index: git(['ls-files','--stage']),
    status: git(['status', '--porcelain=v1', '-uall']),
    files: git(['ls-files', '--cached', '--others']).split('\n').map(file => [file, digest(readFileSync(join(cwd, file)))]),
  });
  const initial = state();
  assert.equal(initial.status, 'MM both.txt\nM  index.txt\n?? fresh.txt');
  assert.equal(git(['remote']), '');
  const commits = git(['log', '--all', '--format=%H']).split('\n');
  assert.equal(commits.length, 45);
  return { cwd, commits, initial, state, git };
}

if (process.argv.includes('--seed-only')) {
  const tmp = mkdtempSync(join(qa, 'seed-'));
  try {
    const s = synthetic(tmp);
    assert.deepEqual(s.initial, s.state());
    console.log({ commits: s.commits.length, branch: s.initial.branch, status: s.initial.status });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
} else {
  await run();
}

async function run() {
  const writes = process.argv[2] === '--writes';
  assert.equal(process.argv.length, writes ? 3 : 2, '本脚本仅使用当前隔离工作树的桌面构建');
  assert.ok(!process.env.FRIEND_TEST_CANDIDATE);
  const build = join(repo, 'dist-pi');
  const version = () => ({
    source: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
    main: digest(readFileSync(join(build, 'main.cjs'))),
  });
  const proof = { suite: writes ? 'synthetic-writes' : 'read-only', build: version(), checks: [], errors: [], screenshots: [] };
  assert.ok(proof.build.source);
  assert.ok(existsSync(join(repo, 'node_modules/electron/dist', readFileSync(join(repo,'node_modules/electron/path.txt'),'utf8').trim())));
  const out = mkdtempSync(join(qa, writes ? 'writes-' : 'run-'));
  console.log(out);
  const endpoint = await fixture(() => answer);
  let client, page, project;
  const save = () => writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  const shot = async name => {
    await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css', timeout: 6000 });
    proof.screenshots.push(name + '.png');
  };
  const button = (name, target = page) => target.getByRole('button', { name, exact: true });
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const view = id => page.evaluate(id => window.friendPi.view(id), id);
  const row = id => page.locator('.pi-session-row[data-session-id="' + id + '"]');
  const choose = async id => {
    await row(id).locator('button').first().click();
    await row(id).locator('button[aria-current="true"]').waitFor();
    await page.locator('.pi-ordinary-chat[data-visible-session="' + id + '"]').waitFor();
    await editor.waitFor();
  };
  const open = async name => {
    if (await button('工作台').isVisible()) await button('工作台').click();
    const landing = page.locator('.studio-home');
    if (!await landing.isVisible()) await button('新标签页').click();
    await button(name, landing).click();
  };
  const check = async (name, action) => {
    try {
      await action();
      if (!writes) assert.deepEqual(project.state(), project.initial, '工作树或索引、引用发生改变');
      else assert.deepEqual(project.state().files.slice().sort(), project.initial.files.slice().sort(), '原工作区文件被改动');
      proof.checks.push({ name, passed: true });
      console.log('PASS', name);
    } catch (error) {
      const msg = String(error.stack || error);
      proof.checks.push({ name, passed: false, error: msg });
      console.error('FAIL', name, msg);
      await shot(name + '-failed').catch(() => {});
      writeFileSync(join(out, name + '-failure.txt'), await page.locator('body').innerText().catch(() => ''));
    } finally { save(); }
  };
  let editor;
  try {
    client = await isolatedApp(endpoint, undefined, { hidden: true, profileName: 'repo029-' + process.pid });
    project = synthetic(client.root);
    proof.repo = project.initial;
    const { app, page: win } = await client.launch();
    page = win;
    page.on('pageerror', e => proof.errors.push(e.message));
    await app.evaluate(({ BrowserWindow, dialog }, cwd) => {
      if (process.env.FRIEND_ISOLATED_TEST !== '1') throw Error('需隔离启动');
      const windows = BrowserWindow.getAllWindows();
      if (windows.length !== 1 || windows[0].isVisible()) throw Error('需单独隐藏窗口');
      windows[0].setContentSize(1480, 940);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [cwd] });
    }, project.cwd);
    const intro = page.locator('dialog.companion-intro[open]');
    await intro.or(page.locator('.pi-product-mode[data-selected="work"]')).first().waitFor();
    if (await intro.isVisible()) await button('跳过', intro).click();
    await button('Work Agent').click();
    await page.locator('.pi-product-mode[data-selected="work"]').waitFor();
    assert.ok((await snapshot()).settings.profiles.some(p => p.active && p.model === model));
    const create = async title => {
      const { id } = await page.evaluate(title => window.friendPi.act({ type: 'new', choose: true, title }), title);
      const session = await eventually(async () => (await snapshot()).sessions.find(s => s.id === id), '项目会话未创建');
      assert.equal(session.workspace, project.cwd);
      return id;
    };
    const other = await create('对照会话');
    const owner = await create('代码讨论');
    const chat = page.locator('.pi-ordinary-chat:visible').first();
    editor = chat.getByRole('textbox', { name: '输入消息', exact: true });
    await choose(owner);
    const panel = page.locator('.pwb-repository');
    if (writes) {
      const { runWrites } = await import('./pi-029-repo-writes.mjs');
      await runWrites({ app, client, project, proof, panel, open, button, check, shot, snapshot, owner });
      assert.deepEqual(proof.build, version());
      assert.equal(endpoint.requests.length, 0);
      assert.deepEqual(endpoint.errors, []);
      assert.deepEqual(endpoint.blocked, []);
      return;
    }
    const diff = panel.locator('.pwr-diff');
    const pending = panel.getByRole('button', { name: /^未提交/ });
    const history = button('提交历史', panel);
    await check('G01-uncommitted', async () => {
      await open('Git');
      await pending.waitFor();
      assert.equal(await pending.getAttribute('aria-pressed'), 'true');
      assert.equal(await panel.locator('nav[aria-label="仓库视图"] button').count(), 2);
      assert.doesNotMatch(await panel.innerText(), /快照/);
      const files = group => panel.locator('section[aria-label="' + group + '"] .pwr-file .pwr-name');
      for (const [group, names] of [['未暂存', ['both.txt', 'fresh.txt']], ['已暂存', ['both.txt', 'index.txt']]]) {
        const rows = files(group);
        await rows.first().waitFor();
        assert.deepEqual((await rows.locator(':scope > span:not(.pwr-count)').allTextContents()).sort(), names);
        if (group === '未暂存') await rows.filter({ hasText: 'fresh.txt' }).getByText('未跟踪').waitFor();
      }
      for (const [group, file, marker] of [['未暂存', 'both.txt', 'UNSTAGED_370'], ['已暂存', 'both.txt', 'STAGED_370'],
        ['已暂存', 'index.txt', 'STAGED_511'], ['未暂存', 'fresh.txt', 'UNTRACKED_501']]) {
        await files(group).filter({ hasText: file }).click();
        await diff.locator('[data-mark="+"] code').filter({ hasText: marker }).waitFor();
        assert.equal(await diff.locator('header strong').textContent(), file);
      }
      await shot('G01-files');
    });
    await check('G03-review-cancel', async () => {
      await button('提交', panel).click();
      const review = panel.locator('.pwr-review');
      await button('查看差异', review).click();
      await review.locator('.pwr-diff code').filter({ hasText: /^STAGED_370$/ }).waitFor();
      assert.deepEqual(await review.locator('.pwr-name > span:not(.pwr-count)').allTextContents(),
        ['both.txt', 'index.txt']);
      await review.getByLabel('提交说明').fill('仅核对，不执行');
      await shot('G03-review');
      await button('返回', review).click();
      await review.waitFor({ state: 'hidden' });
    });
    await check('G04-no-remote', async () => {
      await button('推送', panel).click();
      const review = panel.locator('.pwr-review');
      await review.getByText('请先配置远程仓库。', { exact: true }).waitFor();
      assert.equal(await review.getByRole('button', { name: /^确认推送/ }).count(), 0);
      await shot('G04-no-remote');
      await pending.click();
    });
    await check('G05-G06-guard-cancel', async () => {
      await button('main', panel).click();
      const review = panel.locator('.pwr-review');
      assert.ok(await button('切换到 topic', review).isDisabled());
      assert.ok(await button('创建并切换', review).isDisabled());
      await shot('G05-dirty');
      await button('新建工作树', review).click();
      const target = join(client.root, 'never-created');
      await review.getByLabel('新目录').fill(target);
      await review.getByLabel('新分支', { exact: true }).fill('topic');
      await review.getByText('同名分支已存在，请换一个名称。').waitFor();
      assert.ok(await button('创建并打开', review).isDisabled());
      await review.getByLabel('新分支', { exact: true }).fill('cancel-029');
      await review.getByLabel('创建后作为新项目打开').uncheck();
      assert.ok(await button('创建工作树', review).isEnabled());
      await shot('G06-before-cancel');
      await button('取消', review).click();
      await review.waitFor({ state: 'hidden' });
      assert.equal(existsSync(target), false);
    });
    await check('G01-history', async () => {
      if (!await panel.isVisible()) await open('Git');
      await history.click();
      const list = panel.locator('.pwr-log .pwr-commit');
      await list.first().waitFor();
      assert.equal(await diff.count(), 0);
      await shot('G01-history');
      await list.nth(project.commits.length - 1).waitFor();
      assert.equal(await panel.locator('.pwr-log .pwr-commit[aria-pressed=true]').count(), 0);
      const received = await list.locator('code').evaluateAll(codes => codes.map(c => c.title));
      assert.deepEqual(received, project.commits, '历史必须按顺序覆盖所有提交且无重复');
      proof.commits = received.length;
      for (const [subject, file, marker] of [['仅标签可达', 't.txt', 'TAG_885'], ['仅远程跟踪引用', 'r.txt', 'REMOTE_224'],
        ['仅本地分支', 'z.txt', 'LOCAL_Z_116']]) {
        const entry = list.filter({ hasText: subject });
        await entry.click();
        await panel.getByRole('heading', { name: subject, exact: true }).waitFor();
        assert.equal(await list.count(), 0);
        const heading = panel.locator('.pwr-commit-heading');
        assert.match(await heading.innerText(), /QA_029/);
        assert.ok(await heading.locator('time').getAttribute('datetime'));
        if (file === 'z.txt') await diff.getByLabel('查看提交文件').selectOption(file);
        else await diff.locator('header strong').filter({ hasText: file }).waitFor();
        await diff.locator('code').filter({ hasText: marker }).waitFor();
        if (file === 'z.txt') await shot('G01-branch');
        await button('返回提交历史', panel).click();
        await entry.waitFor();
        assert.equal(await diff.count(), 0);
      }
      await pending.click();
      await panel.locator('.pwr-file').first().waitFor();
      assert.equal(await list.count(), 0);
    });
    await check('G01-tab', async () => {
      const gitTab = page.locator('[data-work-tool="repository"]');
      assert.equal(await gitTab.count(), 1);
      assert.equal(await gitTab.getAttribute('aria-label'), 'Git');
      assert.equal(await gitTab.getAttribute('aria-pressed'), 'true');
    });
    const raw = page.locator('pre.file-source');
    const quote = button('引用到会话');
    const chip = chat.locator('.pi-code-reference');
    const preview = chat.locator('.pi-code-reference-preview');
    const label = path + ':23–25';
    const select = async (first, start, last, end) => {
      const line = n => raw.locator('.pi-code-line[data-n="' + n + '"]');
      await line(last).scrollIntoViewIfNeeded();
      const point = (n, offset) => line(n).evaluate((el, i) => {
        const range = document.createRange();
        range.setStart(el.firstChild, i);
        range.collapse(true);
        const rect = range.getBoundingClientRect();
        return { x: rect.x + 1, y: rect.y + rect.height / 2 };
      }, offset);
      const from = await point(first, start), to = await point(last, end);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 10 });
      await page.mouse.up();
      const selected = await page.evaluate(() => document.getSelection()?.getRangeAt(0).toString());
      const lines = contents.split('\n');
      const expected = lines.slice(first - 1, last).join('\n');
      assert.equal(selected, expected.slice(start, expected.length - lines[last - 1].length + end));
      await quote.waitFor();
    };
    await check('R01-whole-file', async () => {
      await editor.fill('@src/join');
      const picker = chat.getByRole('listbox', { name: '选择引用' });
      await picker.getByRole('option').filter({ hasText: 'join.ts' }).click();
      const fullFile = chat.locator('.pi-draft-chip');
      await fullFile.waitFor();
      assert.equal(await fullFile.getAttribute('title'), path);
      assert.equal(await chip.count(), 0);
      await fullFile.locator('button.pi-chip-close').click();
      await fullFile.waitFor({ state: 'hidden' });
      assert.equal(endpoint.requests.length, 0);
    });
    await check('R01-draft', async () => {
      await editor.fill(prompt);
      await open('文件');
      const files = page.locator('.desk-files');
      await button('项目文件', files).click();
      await files.locator('button[title="src/"]').click();
      await files.locator('button[title="src/join.ts"]').click();
      await raw.waitFor();
      assert.equal(await raw.textContent(), contents);
      assert.equal(await quote.count(), 0);
      await select(23, 8, 23, 11);
      await raw.locator('.pi-code-line[data-n="23"]').click();
      await quote.waitFor({ state: 'hidden' });
      assert.equal(await chip.count(), 0);
      await select(23, 8, 23, 11);
      await quote.click();
      await chip.locator('button[title="src/join.ts:23"]').click();
      assert.equal(await preview.locator('pre').textContent(), 'key');
      await button('移除代码引用 src/join.ts:23').click();
      assert.equal(await chip.count(), 0);
      assert.equal(await editor.inputValue(), prompt);
      await select(23, 0, 25, '  return value;'.length);
      await shot('R01-selection');
      await quote.click();
      await quote.waitFor({ state: 'hidden' });
      const tag = chip.locator('button[title="' + label + '"]');
      await tag.click();
      assert.equal(await chip.count(), 1);
      assert.equal(await preview.locator('pre').textContent(), snippet);
      assert.equal(await preview.locator('.pi-code-reference-source > span').textContent(), '23\n24\n25');
      assert.equal(await editor.inputValue(), prompt);
      await shot('R01-original');
      await button('关闭引用预览').click();
      await preview.waitFor({ state: 'hidden' });
      assert.equal(await chip.count(), 1);
      assert.equal(endpoint.requests.length, 0);
      await choose(other);
      assert.equal(await editor.inputValue(), '');
      assert.equal(await chip.count(), 0);
      await choose(owner);
      await tag.waitFor();
      assert.equal(await editor.inputValue(), prompt);
      assert.equal(endpoint.requests.length, 0);
    });
    if (proof.checks.at(-1).passed) await check('R01-send', async () => {
      await button('发送', chat).click();
      await endpoint.waitFor(body => lastUser(body).includes(prompt), '回环模型未收到问题');
      await chat.locator('.pi-message-assistant').filter({hasText: answer}).waitFor();
      const sent = lastUser(endpoint.requests[0].body);
      assert.ok(sent.includes(label));
      assert.equal(sent.split(snippet).length, 2);
      assert.doesNotMatch(sent, /OUTSIDE_BEFORE_|OUTSIDE_AFTER_|step 20/);
      assert.equal(endpoint.requests.length, 1);
      assert.equal((await view(owner)).messages.filter(m => m.role === 'user').length, 1);
      assert.equal((await view(other)).messages.filter(m => m.role === 'user').length, 0);
      assert.equal(await chip.count(), 0);
      proof.transmitted = sent;
      await shot('R01-sent');
    });
    assert.deepEqual(proof.build, version());
    assert.deepEqual(project.state(), project.initial);
    assert.deepEqual(endpoint.errors, []);
    assert.deepEqual(endpoint.blocked, []);
  } catch (e) {
    proof.errors.push(String(e.stack || e));
    if (page) {
      await shot('setup-failed').catch(() => {});
      writeFileSync(join(out, 'setup-failure.txt'), await page.locator('body').innerText().catch(() => ''));
    }
    console.error(e);
  } finally {
    proof.requests = endpoint.requests.length;
    proof.blocked = endpoint.blocked.length;
    proof.passed = proof.errors.length === 0 && proof.checks.length === (writes ? 5 : 9) && proof.checks.every(c => c.passed);
    save();
    if (!proof.passed) process.exitCode = 1;
    try { await client?.close(); } finally { await endpoint.close(); }
  }
}
