// Imported only by pi-029-repo-desktop.mjs --writes, after an isolated hidden launch.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export async function runWrites({ app, client, project, proof, panel, open, button, check, shot, snapshot, owner }) {
  const { cwd, git, state, initial } = project;
  assert.equal(cwd, join(client.root, 'repo-029'));
  assert.equal(realpathSync.native(cwd), cwd);
  assert.equal(git(['rev-parse', '--show-toplevel']), cwd);
  assert.equal(git(['rev-parse', '--absolute-git-dir']), join(cwd, '.git'));
  assert.equal(git(['remote']), '');
  assert.equal(existsSync(join(cwd, '.git', 'hooks')), false);
  for (const [key, value] of Object.entries({
    'user.name': 'Friend Synthetic QA', 'user.email': 'qa-029@example.invalid',
    'commit.gpgSign': 'false', 'tag.gpgSign': 'false', 'protocol.allow': 'never',
  })) git(['config', '--local', key, value]);
  const before = git(['rev-parse', 'HEAD']);
  const tree = join(client.root, 'new-tree-029');
  const branch = 'new-branch-029';
  const subject = 'G03 synthetic staged files only';
  const review = panel.locator('.pwr-review');
  const ready = () => panel.locator('xpath=self::*[@aria-busy="false"]').waitFor();
  const read = file => readFileSync(join(cwd, file), 'utf8');
  const title = name => button(name, panel);
  const actions = [];
  proof.native = actions;
  proof.boundary = 'Hidden isolated Electron. Native dialog and window focused/visible readings simulated for confirmation only.';
  proof.startHead = before;
  await open('Git');
  await title('暂存 fresh.txt').waitFor();
  await ready();
  const proceed = () => proof.checks.at(-1)?.passed;
  await check('G02-stage', async () => {
    await title('暂存 fresh.txt').click();
    await title('取消暂存 fresh.txt').waitFor();
    await ready();
    const staged = state();
    assert.equal(staged.status, 'MM both.txt\nA  fresh.txt\nM  index.txt');
    assert.equal(git(['show', ':fresh.txt']), 'UNTRACKED_501');
    assert.equal(read('fresh.txt'), 'UNTRACKED_501\n');
    assert.equal(staged.index.split('\n').filter(line => !line.endsWith('\tfresh.txt')).join('\n'), initial.index);
    assert.equal(staged.refs, initial.refs);
    assert.equal(staged.branch, initial.branch);
    proof.staged = staged;
    await shot('G02-staged');
  });
  if (!proceed()) return;
  await check('G02-unstage', async () => {
    await title('取消暂存 fresh.txt').click();
    await title('暂存 fresh.txt').waitFor();
    await ready();
    assert.deepEqual(state(), initial);
    assert.equal(read('fresh.txt'), 'UNTRACKED_501\n');
    assert.equal(git(['ls-files', '--stage', '--', 'fresh.txt']), '');
    assert.equal(git(['show', ':both.txt']), 'STAGED_370');
    assert.equal(read('both.txt'), 'UNSTAGED_370\n');
    proof.afterUnstage = state();
    await shot('G02-unstaged');
  });
  if (!proceed()) return;

  // Simulate one native confirmation at a time, matching the exact operation,
  // destination and message. Restore the hidden window's own methods immediately.
  async function respond(buttonToClick, message, detail, response) {
    await app.evaluate(({ BrowserWindow, dialog }, expected) => {
      const windows = BrowserWindow.getAllWindows();
      if (process.env.FRIEND_ISOLATED_TEST !== '1' || !process.argv.includes('--friend-hidden-test') ||
        windows.length !== 1 || windows[0].isVisible() || windows[0].isFocused()) throw Error('需要独立隐藏窗口');
      const win = windows[0];
      const visible = win.isVisible, focused = win.isFocused, show = dialog.showMessageBox;
      const receipt = [];
      const reset = () => { win.isVisible = visible; win.isFocused = focused; };
      win.isVisible = win.isFocused = () => true;
      dialog.showMessageBox = async (parent, options) => {
        reset();
        const accepted = parent === win && options?.type === 'question' &&
          options.message === expected.message && options.detail === expected.detail &&
          options.buttons?.join('/') === '取消/继续' && options.defaultId === 0 && options.cancelId === 0 &&
          receipt.length === 0;
        receipt.push({ message: options?.message, detail: options?.detail, matched: accepted, response: accepted ? expected.response : 0 });
        return { response: accepted ? expected.response : 0 };
      };
      win.finish029 = () => {
        reset();
        dialog.showMessageBox = show;
        delete win.finish029;
        return receipt;
      };
    }, { message, detail, response });
    let report;
    try {
      await buttonToClick.click();
      await ready();
    } finally {
      report = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].finish029());
      actions.push(...report);
    }
    assert.deepEqual(report, [{ message, detail, matched: true, response }]);
    assert.equal(await panel.getByRole('alert').count(), 0, await panel.innerText());
  }

  const commit = title('仅提交已暂存的 2 个文件');
  await check('G03-cancel-native', async () => {
    await title('提交').click();
    await review.getByLabel('提交说明').fill(subject);
    assert.equal(await review.locator('.pwr-hook').count(), 0);
    await respond(commit, '提交当前暂存区？', cwd + '\n' + subject, 0);
    assert.deepEqual(state(), initial);
    assert.equal(await review.getByLabel('提交说明').inputValue(), subject);
    await shot('G03-native-cancel');
  });
  if (!proceed()) return;
  await check('G03-commit', async () => {
    await respond(commit, '提交当前暂存区？', cwd + '\n' + subject, 1);
    await panel.getByText('已提交到本机', { exact: true }).waitFor();
    const head = git(['rev-parse', 'HEAD']);
    assert.notEqual(head, before);
    assert.equal(git(['log', '-1', '--format=%P']), before);
    assert.equal(git(['log', '-1', '--format=%s']), subject);
    assert.equal(git(['log', '-1', '--format=%an <%ae> / %cn <%ce>']),
      'Friend Synthetic QA <qa-029@example.invalid> / Friend Synthetic QA <qa-029@example.invalid>');
    assert.doesNotMatch(git(['cat-file', 'commit', head]), /^gpgsig /m);
    assert.equal(git(['diff', '--name-only', before, head]), 'both.txt\nindex.txt');
    assert.equal(git(['show', 'HEAD:both.txt']), 'STAGED_370');
    assert.equal(git(['show', 'HEAD:index.txt']), 'STAGED_511');
    assert.equal(git(['diff', '--cached', '--name-only']), '');
    assert.equal(read('both.txt'), 'UNSTAGED_370\n');
    const committed = state();
    assert.equal(committed.status, ' M both.txt\n?? fresh.txt');
    assert.equal(committed.refs, initial.refs.replace(before, head));
    assert.equal(committed.index, initial.index);
    assert.equal(committed.branch, initial.branch);
    proof.head = head;
    proof.afterCommit = committed;
    await shot('G03-local-commit');
  });
  if (!proceed()) return;
  await check('G06-create', async () => {
    assert.equal(existsSync(tree), false);
    await title('main').click();
    await title('新建工作树').click();
    await review.getByLabel('新目录').fill(tree);
    await review.getByLabel('新分支', { exact: true }).fill(branch);
    assert.equal(await review.locator('.pwr-hook').count(), 0);
    await review.getByLabel('创建后作为新项目打开').uncheck();
    await respond(title('创建工作树'), '新建工作树？', [cwd, tree, '新分支 ' + branch, '起点 ' + proof.head].join('\n'), 1);
    await panel.getByText('已创建工作树', { exact: true }).waitFor();
    assert.equal(realpathSync.native(tree), tree);
    const linked = (...args) => git(['-C', tree, ...args]);
    assert.equal(linked('symbolic-ref', 'HEAD'), 'refs/heads/' + branch);
    assert.equal(linked('rev-parse', 'HEAD'), proof.head);
    assert.equal(linked('rev-parse', '--path-format=absolute', '--git-common-dir'), join(cwd, '.git'));
    assert.equal(linked('status', '--porcelain'), '');
    assert.equal(readFileSync(join(tree, 'both.txt'), 'utf8'), 'STAGED_370\n');
    assert.equal(existsSync(join(tree, 'fresh.txt')), false);
    assert.equal(read('both.txt'), 'UNSTAGED_370\n');
    const final = state();
    const newRef = proof.head + ' refs/heads/' + branch;
    assert.equal(final.refs.split('\n').filter(line => line === newRef).length, 1);
    assert.deepEqual({ ...final, refs: final.refs.split('\n').filter(line => line !== newRef).join('\n') }, proof.afterCommit);
    proof.trees = git(['worktree', 'list', '--porcelain']);
    assert.equal(proof.trees.match(/^worktree /gm)?.length, 2);
    assert.equal((await snapshot()).sessions.find(s => s.id === owner)?.workspace, cwd);
    assert.equal(git(['remote']), '');
    await shot('G06-linked-tree');
  });
}
