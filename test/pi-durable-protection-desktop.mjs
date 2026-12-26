// Run only in the disposable profile created by the desktop test harness.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2] ?? process.env.FRIEND_TEST_CANDIDATE;
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const output = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'check-' + Date.now()),
  'durable-protection',
);
const sourceSha256 = JSON.parse(readFileSync(join(dist, 'build-info.json'))).sourceSha256;
const result = {
  sourceSha256,
  fixtureModel: true,
  passed: false,
  checks: [],
  launches: [],
  errors: [],
  screens: [],
};
mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
mkdirSync(output, { mode: 0o700 });
const server = await fixture(() => {
  throw Error('no network calls expected');
});
let client;
try {
  client = await isolatedApp(server.origin, exe, { hidden: true });
  const file = join(client.data, 'friend-pi.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE pi_execution_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL, fingerprint TEXT NOT NULL) STRICT;
    INSERT INTO pi_execution_migrations VALUES(500,1,'new-client');
    CREATE TABLE commands(id TEXT PRIMARY KEY, sid TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, payload TEXT) STRICT;
    INSERT INTO commands VALUES('do-not-release','session',1,'queued','untrusted-test-data');`);
  db.close();
  const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  result.before = hash();
  for (let n = 0; n < 3; n++) {
    const { app, page } = await client.launch();
    const identity = await app.evaluate(({ app, BrowserWindow }) => ({
      pid: process.pid,
      packaged: app.isPackaged,
      visible: BrowserWindow.getAllWindows().some((w) => w.isVisible()),
      profile: app.getPath('userData'),
    }));
    assert.equal(identity.profile, client.data);
    assert.equal(identity.visible, false);
    assert.equal(identity.packaged, !!exe);
    result.launches.push({ pid: identity.pid, packaged: identity.packaged });
    const heading = page.getByRole('heading', { name: '执行记录已按只读方式保护' });
    await heading.waitFor({ timeout: 12000 });
    assert.equal(await page.locator('input,textarea,button,a').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /untrusted-test-data/);
    const name = 'blocked-' + n + '.png';
    await page.screenshot({ path: join(output, name), animations: 'disabled' });
    result.screens.push(name);
    await client.closeWindow();
    assert.equal(hash(), result.before);
    const check = new DatabaseSync(file, { readOnly: true });
    try {
      const row = check.prepare('SELECT * FROM commands').get();
      assert.equal(row.state, 'queued');
      assert.equal(row.payload, 'untrusted-test-data');
      assert.equal(check.prepare('SELECT version FROM pi_execution_migrations').get().version, 500);
      assert.equal(check.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='sessions'").get().n, 0);
    } finally {
      check.close();
    }
  }
  assert.equal(new Set(result.launches.map((v) => v.pid)).size, 3);
  result.calls = server.requests.length;
  assert.equal(result.calls + server.titles.length + server.suggestions.length + server.reviews.length, 0);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  result.checks.push('不支持的记录版本在三次启动中均保留原库、命令和正文，不发起请求或打开执行入口。');
  result.passed = true;
} catch (e) {
  result.errors.push(String(e.stack || e).slice(0, 1200));
  process.exitCode = 1;
} finally {
  await client?.close();
  await server.close();
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify({ passed: result.passed, errors: result.errors, calls: result.calls }));
}
