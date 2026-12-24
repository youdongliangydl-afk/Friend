import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFile, chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DoroFolder } from '../src/pi/doro-folder';

async function make() {
  const root = await mkdtemp(join(tmpdir(), 'pi-doro-folder-'));
  const dir = join(root, 'inbox');
  await mkdir(dir);
  const dbPath = join(root, 'state.db');
  let db = new DatabaseSync(dbPath);
  let folder = new DoroFolder(db);
  const restart = () => {
    db.close();
    db = new DatabaseSync(dbPath);
    folder = new DoroFolder(db);
    return folder;
  };
  return {
    root,
    dir,
    dbPath,
    restart,
    get folder() {
      return folder;
    },
    async close() {
      try {
        db.close();
      } catch {
        // already closed by restart's replacement
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('connect builds a baseline only and new files need two stable polls', async () => {
  const s = await make();
  try {
    await writeFile(join(s.dir, 'a.txt'), 'a');
    await s.folder.connect('u', s.dir);
    assert.deepEqual(s.folder.state('u'), { folder: s.dir });
    assert.equal(await s.folder.poll('u', 1000), undefined);

    await writeFile(join(s.dir, 'b.txt'), 'b');
    assert.equal(await s.folder.poll('u', 1100), undefined);
    assert.deepEqual(await s.folder.poll('u', 1200), { count: 1, types: ['new'] });
    assert.deepEqual(s.folder.state('u'), { folder: s.dir, lastEvent: 1200 });
    assert.equal(await s.folder.poll('u', 1300), undefined);
  } finally {
    await s.close();
  }
});

test('modified files are reported as update after two stable polls', async () => {
  const s = await make();
  try {
    const file = join(s.dir, 'a.txt');
    await writeFile(file, 'one');
    await s.folder.connect('u', s.dir);

    await appendFile(file, 'two');
    assert.equal(await s.folder.poll('u', 1000), undefined);
    assert.deepEqual(await s.folder.poll('u', 1100), { count: 1, types: ['update'] });
    assert.equal(await s.folder.poll('u', 1200), undefined);

    // A change that is not yet stable is deferred until it settles.
    await appendFile(file, 'three');
    assert.equal(await s.folder.poll('u', 1300), undefined);
    await appendFile(file, 'four');
    assert.equal(await s.folder.poll('u', 1400), undefined);
    assert.deepEqual(await s.folder.poll('u', 1500), { count: 1, types: ['update'] });
  } finally {
    await s.close();
  }
});

test('new and updated files in one poll report both types with a capped count', async () => {
  const s = await make();
  try {
    await writeFile(join(s.dir, 'a.txt'), 'a');
    await s.folder.connect('u', s.dir);
    await appendFile(join(s.dir, 'a.txt'), 'changed');
    await writeFile(join(s.dir, 'b.txt'), 'b');
    assert.equal(await s.folder.poll('u', 1000), undefined);
    assert.deepEqual(await s.folder.poll('u', 1100), { count: 2, types: ['new', 'update'] });
  } finally {
    await s.close();
  }
});

test('restart keeps the durable baseline and reports a pending arrival once', async () => {
  const s = await make();
  try {
    await writeFile(join(s.dir, 'a.txt'), 'a');
    await s.folder.connect('u', s.dir);
    await writeFile(join(s.dir, 'r.txt'), 'r');
    assert.equal(await s.folder.poll('u', 1000), undefined);

    const restarted = s.restart();
    assert.deepEqual(await restarted.poll('u', 1100), { count: 1, types: ['new'] });
    assert.equal(await restarted.poll('u', 1200), undefined);

    // Another restart must not re-announce already confirmed files.
    const again = s.restart();
    assert.equal(await again.poll('u', 1300), undefined);
    assert.equal(again.state('u').lastEvent, 1100);
  } finally {
    await s.close();
  }
});

test('deletion clears the baseline so a recreated file counts as new', async () => {
  const s = await make();
  try {
    const file = join(s.dir, 'a.txt');
    await writeFile(file, 'a');
    await s.folder.connect('u', s.dir);
    assert.equal(await s.folder.poll('u', 1000), undefined);

    await rm(file);
    assert.equal(await s.folder.poll('u', 1100), undefined);
    await writeFile(file, 'again');
    assert.equal(await s.folder.poll('u', 1200), undefined);
    assert.deepEqual(await s.folder.poll('u', 1300), { count: 1, types: ['new'] });

    // A pending file removed before it stabilizes must never trigger.
    const pending = join(s.dir, 'p.txt');
    await writeFile(pending, 'p');
    assert.equal(await s.folder.poll('u', 1400), undefined);
    await rm(pending);
    assert.equal(await s.folder.poll('u', 1500), undefined);
    await writeFile(pending, 'p');
    assert.equal(await s.folder.poll('u', 1600), undefined);
    assert.deepEqual(await s.folder.poll('u', 1700), { count: 1, types: ['new'] });
  } finally {
    await s.close();
  }
});

test('disconnect cancels in-flight work and drops state', async () => {
  const s = await make();
  try {
    await writeFile(join(s.dir, 'a.txt'), 'a');
    await s.folder.connect('u', s.dir);
    const inflight = s.folder.poll('u', 1000);
    s.folder.disconnect('u');
    assert.equal(await inflight, undefined);
    assert.deepEqual(s.folder.state('u'), {});
    assert.equal(await s.folder.poll('u', 1010), undefined);
    s.folder.disconnect('missing');

    await s.folder.connect('u', s.dir);
    assert.deepEqual(s.folder.state('u'), { folder: s.dir });
    assert.equal(await s.folder.poll('u', 1020), undefined);
    assert.equal(s.folder.state('u').lastEvent, undefined);
  } finally {
    await s.close();
  }
});

test('permission failure surfaces an error and keeps the baseline intact', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root ignores directory permissions');
    return;
  }
  const s = await make();
  try {
    await writeFile(join(s.dir, 'a.txt'), 'a');
    await s.folder.connect('u', s.dir);
    await chmod(s.dir, 0o000);
    try {
      assert.equal(await s.folder.poll('u', 1000), undefined);
      assert.equal(s.folder.state('u').error, '无法读取文件夹。');
    } finally {
      await chmod(s.dir, 0o755);
    }
    assert.equal(await s.folder.poll('u', 1100), undefined);
    assert.equal(s.folder.state('u').error, undefined);

    await writeFile(join(s.dir, 'b.txt'), 'b');
    assert.equal(await s.folder.poll('u', 1200), undefined);
    assert.deepEqual(await s.folder.poll('u', 1300), { count: 1, types: ['new'] });
  } finally {
    await s.close();
  }
});

test('a replaced directory rebaselines without reporting its contents', async () => {
  const s = await make();
  try {
    await writeFile(join(s.dir, 'a.txt'), 'a');
    await s.folder.connect('u', s.dir);

    await rename(s.dir, join(s.root, 'old'));
    await mkdir(s.dir);
    await writeFile(join(s.dir, 'a.txt'), 'different');
    assert.equal(await s.folder.poll('u', 1000), undefined);
    assert.equal(await s.folder.poll('u', 1100), undefined);

    await writeFile(join(s.dir, 'b.txt'), 'b');
    assert.equal(await s.folder.poll('u', 1200), undefined);
    assert.deepEqual(await s.folder.poll('u', 1300), { count: 1, types: ['new'] });
  } finally {
    await s.close();
  }
});

test('symlinks and invalid locations are rejected and never followed', async () => {
  const s = await make();
  try {
    const external = join(s.root, 'external.txt');
    await writeFile(external, 'secret');
    await writeFile(join(s.dir, 'a.txt'), 'a');
    await symlink(s.dir, join(s.root, 'link'));
    await symlink(external, join(s.dir, 'link.txt'));

    await assert.rejects(s.folder.connect('u', 'relative'));
    await assert.rejects(s.folder.connect('u', '/'));
    await assert.rejects(s.folder.connect('u', homedir()));
    await assert.rejects(s.folder.connect('u', join(s.root, 'link')));
    await assert.rejects(s.folder.connect('u', external));
    assert.deepEqual(s.folder.state('u'), {});

    await s.folder.connect('u', s.dir);
    assert.equal(await s.folder.poll('u', 1000), undefined);
    await appendFile(external, 'changed');
    assert.equal(await s.folder.poll('u', 1100), undefined);
  } finally {
    await s.close();
  }
});

test('directories with too many files fail explicitly and recover when reduced', async () => {
  const s = await make();
  try {
    await s.folder.connect('u', s.dir);
    const names = Array.from({ length: 257 }, (_, i) => `f${i}.txt`);
    await Promise.all(names.map((name) => writeFile(join(s.dir, name), name)));

    assert.equal(await s.folder.poll('u', 1000), undefined);
    assert.equal(s.folder.state('u').error, '文件夹内文件过多。');

    await rm(join(s.dir, names[0]));
    await rm(join(s.dir, names[1]));
    assert.equal(await s.folder.poll('u', 1100), undefined);
    assert.equal(s.folder.state('u').error, undefined);
    assert.deepEqual(await s.folder.poll('u', 1200), { count: 255, types: ['new'] });
  } finally {
    await s.close();
  }
});
