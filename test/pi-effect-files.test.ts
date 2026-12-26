import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  FileWriteNotApplied,
  WorkspaceFiles,
  withFileCommitLock,
  type FileEffectProof,
} from '../src/tools/files.js';

const create = {
  id: 'create',
  name: 'create_file',
  path: './notes/report.txt',
  content: '合成结果\r\n',
} as const;
const edit = {
  id: 'edit',
  name: 'edit_file',
  path: create.path,
  oldText: '合成输入',
  newText: '合成结果',
} as const;
const before = '合成输入\r\n';

function workspace(t: TestContext, existing = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-effect-files-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  const parent = join(root, 'notes');
  const path = join(parent, 'report.txt');
  mkdirSync(parent, { recursive: true });
  if (existing) writeFileSync(path, before);
  return { base, root, parent, path };
}

for (const call of [create, edit]) {
  const existing = call.name === 'edit_file';
  test(`${call.name} persists the staged file proof before publication and verifies it after receipt loss`, async (t) => {
    const { root, parent, path } = workspace(t, existing);
    let proof: FileEffectProof | undefined;
    let effects = 0;
    const cwd = process.cwd();
    const files = new WorkspaceFiles(root, {
      afterRename: () => {
        effects++;
        throw new Error('synthetic receipt loss');
      },
    });
    const approved = await files.propose(call);
    const original = existing ? files.readVersionedSnapshot(approved.path) : undefined;
    await assert.rejects(
      files.execute(approved, new AbortController().signal, async (staged) => {
        assert.equal(process.cwd(), cwd);
        await Promise.resolve();
        assert.equal(process.cwd(), cwd);
        assert.equal(
          withFileCommitLock(path, () => 'available'),
          'available',
        );
        assert.equal(effects, 0);
        assert.equal(existsSync(path), existing);
        if (existing) assert.equal(readFileSync(path, 'utf8'), before);
        const stageDirectories = readdirSync(parent).filter((name) => name.startsWith('.friend-save-'));
        assert.equal(stageDirectories.length, 1);
        assert.deepEqual(
          readFileSync(join(parent, stageDirectories[0], 'content')),
          Buffer.from(approved.after),
        );
        assert.equal(staged.path, 'notes/report.txt');
        assert(!isAbsolute(staged.path));
        assert.equal(staged.beforeHash, approved.beforeHash);
        assert.equal(staged.beforeIdentity, original?.identity ?? null);
        assert.equal(staged.afterHash, approved.afterHash);
        assert.ok(staged.workspaceIdentity && staged.parentIdentity && staged.stagedIdentity);
        const serialized = JSON.stringify(staged);
        assert(!serialized.includes(root) && !serialized.includes('合成'));
        assert.equal(files.verifyEffect(staged), undefined);
        proof = JSON.parse(serialized) as FileEffectProof;
      }),
      /synthetic receipt loss/,
    );
    assert.ok(proof, 'a proof must survive receipt loss');
    assert.equal(effects, 1);
    assert.deepEqual(readFileSync(path), Buffer.from(approved.after));
    assert.equal(statSync(path).nlink, 1);
    assert.deepEqual(readdirSync(parent), ['report.txt']);
    const recovered = new WorkspaceFiles(root);
    const written = recovered.readVersionedSnapshot(approved.path);
    assert.equal(recovered.verifyEffect(proof), written.identity);
    assert.equal(recovered.readVersionedSnapshot(approved.path).identity, written.identity);
  });

  test(`${call.name} publishes nothing if the proof callback fails or gets cancelled`, async (t) => {
    const { root, parent, path } = workspace(t, existing);
    let effects = 0;
    const files = new WorkspaceFiles(root, {
      afterRename: () => {
        effects++;
      },
    });
    const approved = await files.propose(call);
    await assert.rejects(
      files.execute(approved, new AbortController().signal, async () => {
        throw new Error('synthetic persistence failure');
      }),
      /synthetic persistence failure/,
    );
    const controller = new AbortController();
    await assert.rejects(
      files.execute(approved, controller.signal, async () => {
        await Promise.resolve();
        controller.abort();
      }),
      (error) => error instanceof FileWriteNotApplied && error.code === 'cancelled',
    );
    assert.equal(effects, 0);
    assert.deepEqual(readdirSync(parent), existing ? ['report.txt'] : []);
    if (existing) assert.equal(readFileSync(path, 'utf8'), before);
  });

  test(`${call.name} rejects a same-byte substitution of the staged object while the receipt is being saved`, async (t) => {
    const { root, parent, path } = workspace(t, existing);
    const files = new WorkspaceFiles(root);
    const approved = await files.propose(call);
    await assert.rejects(
      files.execute(approved, new AbortController().signal, async () => {
        const name = readdirSync(parent).find((entry) => entry.startsWith('.friend-save-'));
        assert.ok(name);
        const staged = join(parent, name, 'content');
        const displaced = join(parent, 'displaced');
        renameSync(staged, displaced);
        writeFileSync(staged, readFileSync(displaced));
      }),
      (error) => error instanceof FileWriteNotApplied && error.code === 'conflict',
    );
    assert.equal(existsSync(path), existing);
    if (existing) assert.equal(readFileSync(path, 'utf8'), before);
  });

  test(`${call.name} leaves a same-byte concurrent publication intact without confirming its proof`, async (t) => {
    const { root, parent, path } = workspace(t, existing);
    let publications = 0;
    let proof: FileEffectProof | undefined;
    let concurrentInode: bigint | undefined;
    const files = new WorkspaceFiles(root, {
      afterRename: () => {
        publications++;
      },
    });
    const approved = await files.propose(call);
    await assert.rejects(
      files.execute(approved, new AbortController().signal, async (staged) => {
        proof = staged;
        const concurrent = join(parent, 'concurrent');
        writeFileSync(concurrent, approved.after);
        renameSync(concurrent, path);
        concurrentInode = statSync(path, { bigint: true }).ino;
      }),
      (error) => error instanceof FileWriteNotApplied && error.code === 'conflict',
    );
    assert.ok(proof);
    assert.equal(publications, 0);
    assert.equal(statSync(path, { bigint: true }).ino, concurrentInode);
    assert.equal(readFileSync(path, 'utf8'), approved.after);
    assert.equal(files.verifyEffect(proof), undefined);
    assert.deepEqual(readdirSync(parent), ['report.txt']);
  });

  for (const phase of ['before', 'after'] as const) {
    test(`${call.name} can distinguish a killed worker ${phase} publication using only persisted proof`, (t) => {
      const { base, root, parent, path } = workspace(t, existing);
      const receipt = join(base, 'receipt.json');
      const module = new URL('../src/tools/files.ts', import.meta.url).href;
      const script = `
        import { writeFileSync } from 'node:fs';
        import { WorkspaceFiles } from ${JSON.stringify(module)};
        const [root, receipt, phase] = process.argv.slice(1);
        const stop = () => process.kill(process.pid, 'SIGKILL');
        const files = new WorkspaceFiles(root, { afterRename: () => { if (phase === 'after') stop(); } });
        const proposal = await files.propose(${JSON.stringify(call)});
        await files.execute(proposal, new AbortController().signal, async proof => {
          writeFileSync(receipt, JSON.stringify(proof), { flush: true });
          if (phase === 'before') stop();
        });
      `;
      const child = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script, root, receipt, phase],
        { encoding: 'utf8', timeout: 5000 },
      );
      assert.equal(child.signal, 'SIGKILL', child.stderr || child.error?.message);
      const proof = JSON.parse(readFileSync(receipt, 'utf8')) as FileEffectProof;
      const recovered = new WorkspaceFiles(root);
      if (phase === 'before') {
        assert.equal(existsSync(path), existing);
        if (existing) assert.equal(readFileSync(path, 'utf8'), before);
        assert.equal(recovered.verifyEffect(proof), undefined);
      } else {
        assert.deepEqual(readdirSync(parent), ['report.txt']);
        assert.equal(readFileSync(path, 'utf8'), create.content);
        const written = recovered.readVersionedSnapshot(proof.path);
        assert.equal(recovered.verifyEffect(proof), written.identity);
        assert.equal(written.hash, proof.afterHash);
      }
    });
  }
}

test('file proof refuses an identical-byte replacement, a changed target, links and noncanonical paths', async (t) => {
  const { root, parent, path } = workspace(t);
  const files = new WorkspaceFiles(root);
  const approved = await files.propose(create);
  let proof: FileEffectProof | undefined;
  await files.execute(approved, new AbortController().signal, async (staged) => {
    proof = staged;
  });
  assert.ok(proof);
  assert.ok(files.verifyEffect(proof));
  assert.equal(files.verifyEffect({ ...proof, path: './' + proof.path }), undefined);
  assert.equal(files.verifyEffect({ ...proof, path }), undefined);
  assert.equal(files.verifyEffect({ ...proof, afterHash: 'f'.repeat(64) }), undefined);

  const original = join(parent, 'original');
  const time = statSync(path).mtime;
  renameSync(path, original);
  writeFileSync(path, approved.after);
  utimesSync(path, time, time);
  assert.equal(files.verifyEffect(proof), undefined);
  rmSync(path);
  symlinkSync(original, path);
  assert.equal(files.verifyEffect(proof), undefined);
  rmSync(path);
  linkSync(original, path);
  assert.equal(files.verifyEffect(proof), undefined);
  rmSync(path);
  renameSync(original, path);
  writeFileSync(path, 'X'.repeat(Buffer.byteLength(approved.after)));
  utimesSync(path, time, time);
  assert.equal(files.verifyEffect(proof), undefined);
});

test('file proof refuses replacement workspaces and parent directories even with the exact written inode', async (t) => {
  const { base, root, parent, path } = workspace(t);
  const files = new WorkspaceFiles(root);
  const approved = await files.propose(create);
  let proof: FileEffectProof | undefined;
  await files.execute(approved, new AbortController().signal, async (staged) => {
    proof = staged;
  });
  assert.ok(proof);
  assert.ok(files.verifyEffect(proof));
  const written = statSync(path, { bigint: true });
  const sameFile = () => {
    assert.equal(statSync(path, { bigint: true }).ino, written.ino);
    assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), approved.afterHash);
    assert.equal(files.verifyEffect(proof!), undefined);
  };
  const displaced = join(root, 'original-parent');
  renameSync(parent, displaced);
  mkdirSync(parent);
  renameSync(join(displaced, 'report.txt'), path);
  sameFile();

  rmSync(parent, { recursive: true });
  renameSync(displaced, parent);
  const another = await files.propose(create);
  await files.execute(another, new AbortController().signal, async (staged) => {
    proof = staged;
  });
  assert.ok(files.verifyEffect(proof));
  const oldRoot = join(base, 'original-workspace');
  renameSync(root, oldRoot);
  mkdirSync(root);
  renameSync(join(oldRoot, 'notes'), parent);
  assert.equal(files.verifyEffect(proof), undefined);
});

for (const replaced of ['file', 'parent'] as const) {
  test(`an edit approved before same-byte ${replaced} replacement cannot modify the replacement`, async (t) => {
    const { root, parent, path } = workspace(t, true);
    let staged = 0;
    let publications = 0;
    const files = new WorkspaceFiles(root, {
      afterRename: () => {
        publications++;
      },
    });
    const proposal = JSON.parse(JSON.stringify(await files.propose(edit)));
    const originalFile = statSync(path, { bigint: true }).ino;
    const originalParent = statSync(parent, { bigint: true }).ino;
    if (replaced === 'file') {
      renameSync(path, join(parent, 'original'));
      writeFileSync(path, before);
      assert.notEqual(statSync(path, { bigint: true }).ino, originalFile);
    } else {
      const displaced = join(root, 'original-parent');
      renameSync(parent, displaced);
      mkdirSync(parent);
      renameSync(join(displaced, 'report.txt'), path);
      assert.notEqual(statSync(parent, { bigint: true }).ino, originalParent);
      assert.equal(statSync(path, { bigint: true }).ino, originalFile);
    }
    const replacement = statSync(path, { bigint: true }).ino;
    assert.equal(readFileSync(path, 'utf8'), before);
    await assert.rejects(
      files.execute(proposal, new AbortController().signal, async () => {
        staged++;
      }),
      (error) => error instanceof FileWriteNotApplied && error.code === 'conflict',
    );
    assert.equal((await files.checkWrite(proposal)).kind, 'unavailable');
    assert.equal(staged, 0);
    assert.equal(publications, 0);
    assert.equal(statSync(path, { bigint: true }).ino, replacement);
    assert.equal(readFileSync(path, 'utf8'), before);
  });
}

test('a legacy edit proposal without the saved identity still publishes and observes its result', async (t) => {
  const { root, path } = workspace(t, true);
  const files = new WorkspaceFiles(root);
  const proposal = await files.propose(edit);
  assert.ok(proposal.beforeHash);
  const legacy = {
    workspace: proposal.workspace,
    workspaceIdentity: proposal.workspaceIdentity,
    path: proposal.path,
    call: edit,
    before: proposal.before,
    beforeHash: proposal.beforeHash,
    after: proposal.after,
    afterHash: proposal.afterHash,
    diff: proposal.diff,
  };
  const restarted = new WorkspaceFiles(root);
  assert.deepEqual(await restarted.execute(legacy, new AbortController().signal), {
    hash: proposal.afterHash,
  });
  assert.deepEqual(await restarted.observe(legacy), { kind: 'after', hash: proposal.afterHash });
  assert.equal(readFileSync(path, 'utf8'), proposal.after);
});
