import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyPatch } from 'diff';
import { FileWriteNotApplied, WorkspaceFiles, withFileCommitLock } from '../src/tools/files.js';

const call = { id: 'readme-edit', name: 'edit_file', path: 'README.md', oldText: 'npm run dev', newText: 'pnpm dev' } as const;
const create = { id: 'create', name: 'create_file', path: 'result.txt', content: '结果\r\n第二行' } as const;
const checksum = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const signal = () => new AbortController().signal;
const failure = (code: FileWriteNotApplied['code']) => (error: unknown) => error instanceof FileWriteNotApplied && error.code === code;

function fixture(t: TestContext, before = '# Project\nnpm run dev\n') {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-files-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'workspace');
  const path = join(root, 'README.md');
  mkdirSync(root);
  writeFileSync(path, before);
  return { temp, root, path, before };
}

test('freezes the canonical target, exact patch and full byte hashes before replacement', async t => {
  const { root, path, before } = fixture(t, '\uFEFF# 示例\r\nnpm run dev\r\n尾行');
  chmodSync(path, 0o641);
  const original = statSync(path);
  let replacements = 0;
  const files = new WorkspaceFiles(root, {
    afterRename: async proposal => {
      assert.equal(readFileSync(path, 'utf8'), proposal.after);
      assert.notEqual(statSync(path).ino, original.ino);
      replacements++;
    },
  });
  const alternate = existsSync(join(root, 'readme.md')) ? './readme.md' : './README.md';
  const proposal = await files.propose({ ...call, path: alternate });
  assert.equal(proposal.workspace, root);
  assert.ok(proposal.workspaceIdentity);
  assert.equal(proposal.path, 'README.md');
  assert.equal(proposal.call.path, alternate);
  assert.equal(files.target(alternate), path);
  assert.equal(await files.read(alternate), before);
  assert.equal(proposal.after, '\uFEFF# 示例\r\npnpm dev\r\n尾行');
  assert.equal(proposal.beforeHash, checksum(before));
  assert.equal(proposal.afterHash, checksum(proposal.after));
  assert.equal(applyPatch(before, proposal.diff, { autoConvertLineEndings: false }), proposal.after);
  assert.deepEqual(await files.observe(proposal), { kind: 'before', hash: proposal.beforeHash });

  assert.deepEqual(await files.execute(JSON.parse(JSON.stringify(proposal)), signal()), { hash: proposal.afterHash });
  assert.deepEqual(await files.observe(proposal), { kind: 'after', hash: proposal.afterHash });
  assert.deepEqual(readFileSync(path), Buffer.from(proposal.after));
  const written = statSync(path);
  assert.deepEqual([written.mode, written.uid, written.gid], [original.mode, original.uid, original.gid]);
  await assert.rejects(files.execute(proposal, signal()), failure('conflict'));
  assert.equal(replacements, 1);
  assert.deepEqual(readdirSync(root), ['README.md']);
});

test('a commit lock is shared by worker processes and released even after a conflicting attempt', { timeout: 10000 }, async t => {
  const { root, path, before } = fixture(t);
  const module = new URL('../src/tools/files.ts', import.meta.url).href;
  const script = `
    import { FileWriteNotApplied, WorkspaceFiles } from ${JSON.stringify(module)};
    const [root, hash] = process.argv.slice(1);
    try {
      console.log(JSON.stringify(new WorkspaceFiles(root).save('README.md', hash, 'worker change')));
    } catch (error) {
      if (!(error instanceof FileWriteNotApplied)) throw error;
      console.log(JSON.stringify({ code: error.code }));
    }
  `;
  const result = withFileCommitLock(path, () => execFileSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', script, root, checksum(before),
  ], { encoding: 'utf8', timeout: 5000 }));
  assert.deepEqual(JSON.parse(result), { code: 'conflict' });
  assert.equal(readFileSync(path, 'utf8'), before);
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(call);
  assert.deepEqual(await files.execute(proposal, signal()), { hash: proposal.afterHash });
});

test('two workers with the same approved baseline cannot both publish edits', { timeout: 10000 }, async t => {
  const { temp, root, path, before } = fixture(t);
  const scriptPath = join(temp, 'worker.mjs');
  const module = new URL('../src/tools/files.ts', import.meta.url).href;
  writeFileSync(scriptPath, `
    import { FileWriteNotApplied, WorkspaceFiles } from ${JSON.stringify(module)};
    const [root, replacement] = process.argv.slice(2);
    const files = new WorkspaceFiles(root);
    const proposal = await files.propose({
      id: replacement, name: 'edit_file', path: 'README.md', oldText: 'npm run dev', newText: replacement,
    });
    process.send({ baseline: proposal.beforeHash });
    await new Promise(resolve => process.once('message', resolve));
    try {
      await files.execute(proposal, new AbortController().signal);
      process.send({ replacement, applied: true });
    } catch (error) {
      if (!(error instanceof FileWriteNotApplied)) throw error;
      process.send({ replacement, applied: false, code: error.code });
    }
    process.disconnect();
  `);
  const workers = ['pnpm dev', 'yarn dev'].map(replacement => {
    const child = fork(scriptPath, [root, replacement], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    return { child, ready: once(child, 'message'), exited: once(child, 'exit') };
  });
  for (const [ready] of await Promise.all(workers.map(worker => worker.ready))) {
    assert.deepEqual(ready, { baseline: checksum(before) });
  }
  const receipts = workers.map(worker => once(worker.child, 'message'));
  for (const worker of workers) worker.child.send('commit');
  const results = (await Promise.all(receipts)).map(([result]) => result as { replacement: string; applied: boolean; code?: string });
  const exits = await Promise.all(workers.map(worker => worker.exited));
  assert.deepEqual(exits, [[0, null], [0, null]]);
  const winner = results.filter(result => result.applied);
  assert.equal(winner.length, 1);
  assert.equal(results.find(result => !result.applied)?.code, 'conflict');
  assert.equal(readFileSync(path, 'utf8'), before.replace(call.oldText, winner[0].replacement));
  assert.deepEqual(readdirSync(root), ['README.md']);
});

test('a killed worker releases its publication lock without stale lock-file recovery', { timeout: 10000 }, async t => {
  const { temp, root, path } = fixture(t);
  const scriptPath = join(temp, 'lock-worker.mjs');
  const module = new URL('../src/tools/files.ts', import.meta.url).href;
  writeFileSync(scriptPath, `
    import { withFileCommitLock } from ${JSON.stringify(module)};
    withFileCommitLock(process.argv[2], () => {
      process.send('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    });
  `);
  const child = fork(scriptPath, [path], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const exited = once(child, 'exit');
  const [message] = await once(child, 'message');
  assert.equal(message, 'locked');
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(call);
  assert.deepEqual(await files.execute(proposal, signal()), { hash: proposal.afterHash });
});

test('checks path scope, regular file type, links and Git metadata', async t => {
  const { temp, root, path, before } = fixture(t);
  const outside = join(temp, 'outside.txt');
  writeFileSync(outside, before);
  linkSync(outside, join(root, 'hardlink'));
  symlinkSync(path, join(root, 'internal-link'));
  symlinkSync(outside, join(root, 'external-link'));
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'nested', 'README.md'), before);
  symlinkSync(join(root, 'nested'), join(root, 'dir-link'));
  symlinkSync(temp, join(root, 'outside-dir'));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), before);

  const files = new WorkspaceFiles(root);
  for (const invalid of [
    '', '../outside.txt', path, 'nested/../README.md', 'missing', 'nested', 'hardlink',
    'internal-link', 'external-link', 'dir-link/README.md', 'outside-dir/outside.txt', '.git/config', 'README.md\0',
  ]) {
    await assert.rejects(files.read(invalid), invalid);
    await assert.rejects(files.propose({ ...call, path: invalid }), invalid);
  }
  assert.throws(() => files.save('external-link', checksum(before), 'new'), /符号链接/);
  assert.equal(readFileSync(outside, 'utf8'), before);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('bounds reads and writes and accepts only one literal UTF-8 replacement', async t => {
  const { root, path } = fixture(t, 'aaa\n');
  const files = new WorkspaceFiles(root);
  for (const oldText of ['', 'aa', 'missing']) {
    await assert.rejects(files.propose({ ...call, oldText, newText: 'b' }));
  }
  await assert.rejects(files.propose({ ...call, oldText: 'aaa', newText: 'aaa' }));
  await assert.rejects(files.propose({ ...call, oldText: 'aaa', newText: '\uD800' }), /Unicode/);
  const deletion = await files.propose({ ...call, oldText: 'aaa\n', newText: '' });
  await files.execute(deletion, signal());
  assert.equal(await files.read(call.path), '');

  writeFileSync(path, Buffer.from([0x76, 0xff]));
  await assert.rejects(files.read(call.path), /UTF-8/);
  writeFileSync(path, Buffer.from([0x76, 0x00]));
  await assert.rejects(files.read(call.path), /UTF-8/);
  const limit = 2 * 1024 * 1024;
  const maxText = 'x'.repeat(limit - 1) + 'a';
  writeFileSync(path, maxText);
  assert.equal((await files.read(call.path)).length, limit);
  await assert.rejects(files.propose({ ...call, oldText: 'a', newText: 'ab' }), /2 MiB/);
  assert.throws(() => files.save(call.path, checksum(maxText), maxText + 'b'), /2 MiB/);
  truncateSync(path, limit + 1);
  await assert.rejects(files.read(call.path), /2 MiB/);
});

test('leaves other content in place when it changes after the first execution check', async t => {
  const { root, path } = fixture(t);
  const changed = Buffer.from([0x43, 0x00]);
  const files = new WorkspaceFiles(root, {
    beforeRename: async () => writeFileSync(path, changed),
    afterRename: () => assert.fail('the changed file must not be replaced'),
  });
  const proposal = await files.propose(call);
  await assert.rejects(files.execute(proposal, signal()), failure('conflict'));
  assert.deepEqual(readFileSync(path), changed);
  assert.deepEqual(await files.observe(proposal), { kind: 'other', hash: checksum(changed) });
  assert.deepEqual(readdirSync(root), ['README.md']);
});

test('recovery records unavailable when the same root path now refers to another workspace', async t => {
  const { temp, root, path, before } = fixture(t);
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(call);
  renameSync(root, join(temp, 'original'));
  assert.equal((await new WorkspaceFiles(root).observe(proposal)).kind, 'unavailable');
  mkdirSync(root);
  writeFileSync(path, before);
  assert.equal((await files.observe(proposal)).kind, 'unavailable');
  await assert.rejects(files.execute(proposal, signal()), failure('rejected'));
  assert.equal(readFileSync(path, 'utf8'), before);
  rmSync(root, { recursive: true });
  symlinkSync(join(temp, 'original'), root);
  assert.equal((await new WorkspaceFiles(root, { canonicalRoot: true }).observe(proposal)).kind, 'unavailable');
});

test('honors cancellation before the physical write and reports the completed write after it', async t => {
  const { root, path, before } = fixture(t);
  const stopBefore = new AbortController();
  const cancelled = new WorkspaceFiles(root, {
    beforeRename: () => stopBefore.abort(),
    afterRename: () => assert.fail('cancelled execution must not replace the file'),
  });
  const proposal = await cancelled.propose(call);
  await assert.rejects(cancelled.execute(proposal, stopBefore.signal), failure('cancelled'));
  assert.equal(readFileSync(path, 'utf8'), before);

  const stopAfter = new AbortController();
  const completes = new WorkspaceFiles(root, { afterRename: () => stopAfter.abort() });
  assert.deepEqual(await completes.execute(proposal, stopAfter.signal), { hash: proposal.afterHash });
  assert.equal(readFileSync(path, 'utf8'), proposal.after);
});

test('a failure after replacement leaves the operation available for read-only reconciliation', async t => {
  const { root, path } = fixture(t);
  const files = new WorkspaceFiles(root, {
    afterRename: () => { throw new FileWriteNotApplied('test receipt failure', 'cancelled'); },
  });
  const proposal = await files.propose(call);
  await assert.rejects(files.execute(proposal, signal()), error =>
    error instanceof Error && !(error instanceof FileWriteNotApplied) && error.message.includes('已替换文件'));
  const inode = statSync(path).ino;
  assert.deepEqual(await new WorkspaceFiles(root).observe(proposal), { kind: 'after', hash: proposal.afterHash });
  assert.equal(statSync(path).ino, inode);
});

test('the editor uses the same byte version checks and replacement rules as the tool', async t => {
  const { root, path, before } = fixture(t);
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(call);
  await assert.rejects(files.execute({ ...proposal, diff: 'tampered' }, signal()), failure('conflict'));
  const current = files.readText(call.path);
  const manual = before + 'Manual note\n';
  assert.deepEqual(files.save(call.path, current.hash, manual), {
    saved: true, path: 'README.md', hash: checksum(manual), size: Buffer.byteLength(manual),
  });
  assert.deepEqual(files.save(call.path, current.hash, 'stale'), {
    conflict: true, currentContent: manual, currentHash: checksum(manual),
  });
  await assert.rejects(files.execute(proposal, signal()), failure('conflict'));
  assert.equal(readFileSync(path, 'utf8'), manual);
});

test('new files freeze a missing destination and publish the complete approved bytes, including an empty file', async t => {
  const { root } = fixture(t);
  mkdirSync(join(root, 'notes'));
  const files = new WorkspaceFiles(root);
  const cwd = process.cwd();
  for (const content of [create.content, '']) {
    const path = content ? 'notes/结果.txt' : 'notes/empty.txt';
    const proposal = await files.propose({ ...create, path: './' + path, content });
    assert.equal(proposal.beforeHash, null);
    assert.equal(proposal.path, path);
    assert.equal(proposal.afterHash, checksum(content));
    assert.match(proposal.diff, /^--- \/dev\/null$/m);
    assert.equal(applyPatch('', proposal.diff, { autoConvertLineEndings: false }), content);
    assert.deepEqual(await files.checkWrite(proposal), { kind: 'missing' });
    assert(!existsSync(join(root, path)));
    await assert.rejects(files.execute({ ...proposal, diff: 'tampered' }, signal()), failure('conflict'));
    assert.deepEqual(await files.execute(JSON.parse(JSON.stringify(proposal)), signal()), { hash: checksum(content) });
    assert.deepEqual(readFileSync(join(root, path)), Buffer.from(content));
    assert.equal(process.cwd(), cwd);
    assert.deepEqual(await files.observe(proposal), { kind: 'after', hash: checksum(content) });
    await assert.rejects(files.execute(proposal, signal()), failure('conflict'));
    await assert.rejects(files.propose({ ...create, path, content }), failure('conflict'));
  }
  assert.deepEqual(readdirSync(join(root, 'notes')).sort(), ['empty.txt', '结果.txt']);
});

test('a fresh destination must be inside an existing workspace directory and contain bounded UTF-8', async t => {
  const { root, temp, path } = fixture(t);
  symlinkSync(temp, join(root, 'link'));
  symlinkSync(join(temp, 'absent'), join(root, 'dangling'));
  mkdirSync(join(root, '.git'));
  const files = new WorkspaceFiles(root);
  for (const badPath of [path, 'README.md', '../out.txt', '.git/out.txt', 'link/out.txt', 'dangling', 'missing/out.txt', 'bad\0name']) {
    await assert.rejects(files.propose({ ...create, path: badPath }), badPath);
  }
  for (const content of ['\u0000', '\uD800', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
    await assert.rejects(files.propose({ ...create, content }));
  }

  mkdirSync(join(root, 'notes'));
  const movedParent = new WorkspaceFiles(root, {
    beforeRename: () => {
      renameSync(join(root, 'notes'), join(root, 'old-notes'));
      symlinkSync(temp, join(root, 'notes'));
    },
  });
  const proposal = await movedParent.propose({ ...create, path: 'notes/result.txt' });
  await assert.rejects(movedParent.execute(proposal, signal()), failure('conflict'));
  assert(!existsSync(join(temp, 'result.txt')));
  assert(!existsSync(join(root, 'old-notes', 'result.txt')));
  assert.equal((await files.observe(proposal)).kind, 'unavailable');
});

test('competing create operations and cancellation preserve the existing destination', async t => {
  const { root } = fixture(t);
  const files = new WorkspaceFiles(root);
  const one = await files.propose(create);
  const two = await files.propose({ ...create, id: 'other', content: 'different' });
  const stop = new AbortController();
  const cancelled = new WorkspaceFiles(root, { beforeRename: () => stop.abort() });
  await assert.rejects(cancelled.execute(one, stop.signal), failure('cancelled'));
  assert.deepEqual(await files.observe(one), { kind: 'missing' });

  const receipts = await Promise.allSettled([files.execute(one, signal()), files.execute(two, signal())]);
  assert.equal(receipts.filter(receipt => receipt.status === 'fulfilled').length, 1);
  const failed = receipts.find(receipt => receipt.status === 'rejected');
  assert.ok(failure('conflict')(failed?.reason));
  const winner = receipts[0].status === 'fulfilled' ? one : two;
  const written = join(root, create.path);
  assert.equal(readFileSync(written, 'utf8'), winner.after);
  assert.equal(statSync(written).nlink, 1);
  assert.deepEqual(readdirSync(root).sort(), ['README.md', create.path]);
});

test('creation recovery leaves alone a hard link outside this proposal’s private staging directory', async t => {
  const { root, path } = fixture(t);
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(create);
  assert.equal(proposal.beforeHash, null);
  const target = join(root, proposal.path);
  const stage = join(root, `.friend-save-${proposal.stagingId}`);
  const temporary = join(stage, 'content');
  linkSync(path, target);
  mkdirSync(stage, { mode: 0o700 });
  writeFileSync(temporary, create.content);

  files.cleanupCreateStaging(proposal);

  assert.equal(readFileSync(temporary, 'utf8'), create.content);
  assert.equal(statSync(target).nlink, 2);
  await assert.rejects(files.read(proposal.path), /硬链接/);
  assert.equal((await files.observe(proposal)).kind, 'unavailable');
});

test('macOS replacements preserve ACLs, binary attributes, quarantine and file flags', { skip: process.platform !== 'darwin' }, async t => {
  const { root, path } = fixture(t);
  execFileSync('/bin/chmod', ['+a', 'everyone allow readattr', path]);
  execFileSync('/usr/bin/xattr', ['-wx', 'user.friend-test', '41000DFF', path]);
  execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0081;00000000;friend-test', path]);
  execFileSync('/usr/bin/chflags', ['hidden,nodump', path]);
  const metadata = () => {
    const acl = execFileSync('/bin/ls', ['-lbdne', path], { encoding: 'utf8' }).split('\n').slice(1).join('\n');
    assert.match(acl, /allow readattr/);
    return {
      acl: checksum(acl),
      extended: checksum(execFileSync('/usr/bin/xattr', ['-lsx', path])),
      flags: execFileSync('/usr/bin/stat', ['-f', '%f', path], { encoding: 'utf8' }).trim(),
    };
  };
  const original = metadata();
  assert.equal(original.flags, '32769');
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(call);
  await files.execute(proposal, signal());
  assert.equal(readFileSync(path, 'utf8'), proposal.after);
  assert.deepEqual(metadata(), original);

  const manual = proposal.after + 'Editor change\n';
  files.save(call.path, proposal.afterHash, manual);
  assert.equal(readFileSync(path, 'utf8'), manual);
  assert.deepEqual(metadata(), original);
  assert.deepEqual(readdirSync(root), ['README.md']);
});

test('macOS protection changes block proposal, save and claim checks while recovery remains read-only', { skip: process.platform !== 'darwin' }, async t => {
  const { root, path, before } = fixture(t);
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(call);
  execFileSync('/usr/bin/chflags', ['uchg', path]);
  try {
    assert.deepEqual(await files.observe(proposal), { kind: 'before', hash: proposal.beforeHash });
    assert.equal((await files.checkWrite(proposal)).kind, 'unavailable');
    await assert.rejects(files.propose(call), /macOS 特殊标志/);
    assert.throws(() => files.save(call.path, checksum(before), 'manual'), /macOS 特殊标志/);
    await assert.rejects(files.execute(proposal, signal()), error => failure('rejected')(error) && /macOS 特殊标志/.test(String(error)));
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.deepEqual(readdirSync(root), ['README.md']);
  } finally {
    execFileSync('/usr/bin/chflags', ['nouchg', path]);
  }
});

test('readback proof is issued only for the staged object, with all bytes intact after rename', async t => {
  for (const mode of ['untouched','last byte changed','identical replacement'] as const) {
    const {root,path}=fixture(t,'npm run dev\n'+'全量'.repeat(10000)+'end');
    const files=new WorkspaceFiles(root,{
      afterRename(proposal) {
        if (mode==='last byte changed')writeFileSync(path,proposal.after.slice(0,-1)+'X');
        if (mode==='identical replacement'){
          renameSync(path,path+'.original');
          writeFileSync(path,proposal.after);
        }
      }
    });
    const proposal=await files.propose(call);
    const identities:string[]=[];
    const result=files.execute(proposal,signal(),undefined,identity=>identities.push(identity));
    if (mode==='untouched') {
      assert.equal((await result).hash,checksum(readFileSync(path)));
      assert.equal(identities.length,1);
      assert(identities[0].length>0);
    } else {
      await assert.rejects(result,/无法确认执行回执/);
      assert.deepEqual(identities,[]);
    }
  }
});
