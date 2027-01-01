import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { broadOverwriteTargetCount, criticalEffect } from '../src/pi/execution-approval';
import { inspectShell, shellEffects } from '../src/pi/execution-shell';
import { captureShellExecution, reviewShell } from '../src/pi/shell-review';

const fixtureRoot = process.env.FRIEND_SHELL_TEST_DIR ?? tmpdir();
mkdirSync(fixtureRoot, { recursive: true });
const workspace = realpathSync(mkdtempSync(join(fixtureRoot, 'friend-036-shell-')));
after(() => rmSync(workspace, { recursive: true, force: true }));

function targets(command: string, kind = 'remove'): string[] {
  return shellEffects(command, workspace).filter(effect => criticalEffect(effect) && effect.kind === kind)
    .map(effect => effect.target);
}

test('ordinary commands, arguments, comments, and heredoc content do not request approval', () => {
  for (const command of [
    'node --test test/unit.test.js',
    'git status --short && npm test',
    'echo "rm -rf reports" # rm -rf drafts',
    "echo '$(rm drafts)'",
    "printf '%s' 'chmod -R 777 exports; rm draft'",
    'chmod +x scripts/build.sh',
    'git clean -ndx && git push --dry-run --force origin main',
    'git restore --staged .',
    'rsync -avn --delete source/ destination/',
    'sed -i.bak s/a/b/g reports/*.txt',
    "cat <<'EOF'\nrm drafts\nEOF",
    "node -e \"console.log('fs.rmSync(\\\"draft\\\")')\"",
    "python3 -c \"print('os.unlink(\\\"draft\\\")')\"",
  ]) assert.deepEqual(shellEffects(command, workspace), [], command);
});

test('compound commands use their work directory and executable substitutions', () => {
  const folder = join(workspace, 'reports');
  mkdirSync(folder);
  assert.deepEqual(targets("echo ok && (cd reports; /bin/rm -- 'latest draft.pdf'); rm old"),
    [join(folder, 'latest draft.pdf'), join(workspace, 'old')]);
  assert.deepEqual(targets('echo "$(rm receipt)"'), [join(workspace, 'receipt')]);
  assert.deepEqual(targets('echo `rm receipt`'), [join(workspace, 'receipt')]);
  assert.deepEqual(targets('cat <<EOF\n$(rm receipt)\nEOF'), [join(workspace, 'receipt')]);
  assert.deepEqual(targets("ITEM='receipts 2026'; rm \"$ITEM\""), [join(workspace, 'receipts 2026')]);
  assert.deepEqual(targets('rm -- -flag'), [join(workspace, '-flag')]);
  assert.deepEqual(targets('true | cd reports; rm at-root'), [join(workspace, 'at-root')]);
  assert.deepEqual(targets('if test -e draft; then rm draft; fi'), [join(workspace, 'draft')]);
  assert.deepEqual(targets('find reports -type f -delete'), [folder]);
  assert.deepEqual(targets('find reports -type f -exec /bin/rm {} +'), [folder]);
});

test('shell wrappers, simple input pipelines and heredocs are inspected where executed', () => {
  for (const command of [
    "env CI=1 command sh -c 'rm draft'",
    "sh -c 'rm \"$1\"' shell draft",
    'exec bash -lc "rm draft"',
    "printf '%s' 'rm draft' | sh",
    "printf '%s' 'rm draft' > preview.sh; sh preview.sh",
    "sh <<'SCRIPT'\nrm draft\nSCRIPT",
    "cat > preview.sh <<'SCRIPT'\nrm draft\nSCRIPT\nsh preview.sh",
    "eval 'rm draft'",
    "printf '%s' draft | xargs /bin/rm",
    "node -e \"require('node:fs').rmSync('draft')\"",
    "python3 -c \"import os; os.unlink('draft')\"",
    "python3 -c \"from pathlib import Path; Path('draft').unlink()\"",
    "python3 -c \"import os; os.system('rm draft')\"",
    "node -e \"require('node:child_process').execSync('rm draft')\"",
  ]) assert.deepEqual(targets(command), [join(workspace, 'draft')], command);
});

test('known irreversible overwrites, important permissions, and remote deletions are critical', () => {
  mkdirSync(join(workspace, 'reports', 'archive'), { recursive: true });
  mkdirSync(join(workspace, 'reports', 'source'), { recursive: true });
  mkdirSync(join(workspace, 'source'), { recursive: true });
  mkdirSync(join(workspace, 'new-destination'), { recursive: true });
  writeFileSync(join(workspace, 'source', 'report.txt'), 'source record');
  writeFileSync(join(workspace, 'reports', 'report.txt'), 'existing record');
  writeFileSync(join(workspace, 'reports', 'source', 'report.txt'), 'existing record');
  assert.deepEqual(targets('rsync -a --delete source/ reports/', 'write'), [join(workspace, 'reports')]);
  assert.deepEqual(targets('cp -R source/ reports/', 'write'), [join(workspace, 'reports')]);
  assert.deepEqual(targets('cp -R source/ new-destination/', 'write'), []);
  assert.deepEqual(targets('rsync -a source/ new-destination/', 'write'), []);
  assert.deepEqual(targets('git -C reports restore .', 'write'), [join(workspace, 'reports')]);
  assert.deepEqual(targets('chmod -R 777 reports', 'permission'), [join(workspace, 'reports')]);
  assert.deepEqual(targets('chmod 644 ~/.ssh/id_ed25519', 'permission'), [join(process.env.HOME!, '.ssh/id_ed25519')]);
  assert.deepEqual(targets('printf text > /etc/sudoers', 'permission'), ['/etc/sudoers']);
  assert.deepEqual(targets('git push origin --delete review'), ['origin review']);
  assert.deepEqual(targets('gh repo edit demo/fixture --visibility public', 'publish'), ['demo/fixture']);
});

test('project scripts and observed targets are bound to the version', () => {
  const directory = join(workspace, 'package');
  mkdirSync(directory);
  const file = join(directory, 'test.sh');
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ scripts: {
    pretest: 'echo setup', test: 'sh test.sh', posttest: 'echo done',
  } }));
  writeFileSync(file, '#!/bin/sh\nnode --test test/smoke.js\n');
  const initial = inspectShell('npm --prefix package test', workspace);
  assert.deepEqual(initial.effects, []);
  writeFileSync(file, '#!/bin/sh\nnode --test test/smoke.js && rm draft\n');
  const changed = inspectShell('npm --prefix package test', workspace);
  assert.equal(changed.effects[0]?.target, join(directory, 'draft'));
  assert.notEqual(changed.version, initial.version);
  writeFileSync(join(directory, 'draft'), 'different version');
  assert.notEqual(inspectShell('npm --prefix package test', workspace).version, changed.version);
  assert.deepEqual(targets('sh package/test.sh'), [join(workspace, 'draft')]);
  assert.deepEqual(targets('sh < package/test.sh'), [join(workspace, 'draft')]);
  assert.deepEqual(targets('./package/test.sh'), [join(workspace, 'draft')]);
});

test('isolated drafts retain a portable content fingerprint and independent directory identity', () => {
  const roots = ['original', 'draft'].map(name => join(workspace, name));
  const snapshots = roots.map(root => {
    const cwd = join(root, 'sub');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, 'check.sh'), 'rm "$TMPDIR/output"; rm "$HOME/check-result"\n');
    return inspectShell('sh ../check.sh', cwd, {
      workspace: root, home: root, tmpdir: join(workspace, 'scratch-' + root.split('/').at(-1)), portableTemp: true,
    });
  });
  assert.equal(snapshots[0].effects.length, 2);
  assert.equal(snapshots[0].projectVersion, snapshots[1].projectVersion);
  assert.notEqual(snapshots[0].version, snapshots[1].version);
});

test('an unrelated shell can dispatch after another process renames a new file in its cwd', () => {
  const cwd = join(workspace, 'concurrent-jobs');
  mkdirSync(cwd);
  const command = 'sleep 30';
  const approval = captureShellExecution(command, workspace, reviewShell(workspace, command, 'concurrent-jobs'), { test: true });
  assert.equal(approval.verify(), 'concurrent-jobs');

  execFileSync(process.execPath, ['-e', `
    const { renameSync, writeFileSync } = require('node:fs');
    writeFileSync('child.pid.tmp', String(process.pid));
    renameSync('child.pid.tmp', 'child.pid');
  `], { cwd, timeout: 5000 });
  assert.match(readFileSync(join(cwd, 'child.pid'), 'utf8'), /^\d+$/);
  assert.equal(approval.verify(), 'concurrent-jobs');

  renameSync(cwd, join(workspace, 'previous-jobs'));
  mkdirSync(cwd);
  assert.throws(() => approval.verify(), { status: 'conflict', message: '工作目录已变化，请重新确认。' });
});

test('changing the cwd contents still invalidates approval when the directory is the operation target', () => {
  const cwd = join(workspace, 'cleanup-target');
  mkdirSync(cwd);
  const command = 'find . -type f -delete';
  const approval = captureShellExecution(command, workspace, reviewShell(workspace, command, 'cleanup-target'), { test: true });
  assert.equal(approval.criticalEffectObserved, true);
  assert.equal(approval.verify(), 'cleanup-target');

  writeFileSync(join(cwd, 'new-report'), 'new file that would be deleted');
  assert.throws(() => approval.verify(), { status: 'conflict', message: '命令或项目脚本已变化，请重新确认。' });
});

test('one shell call aggregates distinct existing replacements across redirections and commands', () => {
  const originals = Array.from({ length: broadOverwriteTargetCount }, (_, index) => 'original-' + index + '.txt');
  for (const file of originals) writeFileSync(join(workspace, file), 'original contents');
  const redirections = originals.slice(0, -2).map(file => 'printf changed > ' + file);
  const copy = 'cp ' + originals[0] + ' ' + originals.at(-2);
  const tee = 'printf changed | tee ' + originals.at(-1);
  const command = [...redirections, copy, tee].join('; ');
  assert.deepEqual(targets(command, 'write'), [originals.map(file => join(workspace, file)).sort().join('、')]);
  assert.deepEqual(targets([...redirections, copy, 'echo new > newly-created.txt'].join('; '), 'write'), []);
  assert.deepEqual(targets([...redirections, copy, 'printf changed | tee -a ' + originals.at(-1)].join('; '), 'write'), []);
  assert.deepEqual(targets(originals.map(file => 'printf changed > ' + file + '.new').join('; '), 'write'), []);
  assert.deepEqual(targets([...originals.map(() => 'printf changed > ' + originals[0]),
    'sed -i.bak s/a/b/ original-*.txt'].join('; '), 'write'), []);
});

test('wildcard targets bind the exact existing objects and their versions', () => {
  const folder = join(workspace, 'wildcard');
  mkdirSync(folder);
  const names = Array.from({ length: broadOverwriteTargetCount }, (_, index) => 'report-' + index + '.txt');
  for (const name of names) writeFileSync(join(folder, name), 'version one');
  writeFileSync(join(folder, '.report-hidden.txt'), 'hidden');
  writeFileSync(join(folder, 'excluded.csv'), 'other');

  const command = "sed -i '' s/one/two/g wildcard/*.txt";
  const existingTargets = names.map(name => join(folder, name)).sort();
  assert.deepEqual(targets(command, 'write'), [existingTargets.join('、')]);
  const before = inspectShell(command, workspace);
  writeFileSync(existingTargets[0], 'version two changed in place');
  assert.notEqual(inspectShell(command, workspace).version, before.version);

  const removal = inspectShell('rm wildcard/report-?.txt', workspace);
  assert.deepEqual(removal.effects.map(effect => effect.target), [existingTargets.join('、')]);
  writeFileSync(existingTargets[0], 'another change to an existing match');
  assert.notEqual(inspectShell('rm wildcard/report-?.txt', workspace).version, removal.version);

  const bounded = join(workspace, 'bounded');
  mkdirSync(bounded);
  for (let index = 0; index < 140; index++) writeFileSync(join(bounded, index + '.txt'), 'sample');
  assert.deepEqual(targets('rm bounded/*.txt'), [join(bounded, '*.txt')]);
});
