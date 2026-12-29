import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { draftHost } from './fixtures/pi-draft-restore';
import { CaptureCache } from '../src/pi/capture-cache';
import { DraftAttachmentStore } from '../src/pi/draft-attachments';
import { archivedDraftPastes, preserveDraftPastes } from '../src/pi/archive-draft-images';

function setup(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-draft-images-')));
  const file = join(home, 'picks.json');
  const open = () => {
    const host = draftHost(home);
    const cache = new CaptureCache(home, host.catalog.db);
    const registry = new DraftAttachmentStore(file,
      (id, issue) => host.draftMaterials.scope(host.catalog.get(id), issue));
    host.preservePastes = session => preserveDraftPastes(host, cache, registry, session);
    return { host, cache, registry };
  };
  let f = open();
  t.after(async () => { await f.host.close(); rmSync(home, { recursive: true, force: true }); });
  const id = f.host.create({ kind: 'chat' }).id;
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSAAAAABJRU5ErkJggg==', 'base64');
  const image = f.cache.add(id, bytes, 'image/png', '粘贴图片');
  const external = join(home, '粘贴图片-external.png');
  writeFileSync(external, bytes);
  f.registry.remember(id, [image, external]);
  return {
    get live() { return f; }, id, image, external,
    async restart() { await f.host.close(); f = open(); },
    archive(value: boolean) { f.host.update(id, { archived: value }); },
    park() {
      const references = { [id]: [image, external] };
      const saved = archivedDraftPastes(f.host, f.cache, f.registry, references);
      f.cache.sync(saved);
      f.registry.retain(references, saved);
      return saved;
    },
  };
}

test('archive and two cold starts preserve only a verified pasted picture, never an external selection', async t => {
  const f = setup(t);
  const { id, image, external } = f;
  const old = f.live.host.draftMaterials.scope(f.live.host.catalog.get(id));
  f.archive(true);
  assert.throws(() => f.live.host.draftMaterials.scope(f.live.host.catalog.get(id), true));
  for (let i = 0; i < 2; i++) {
    await f.restart();
    assert.deepEqual(f.park(), { [id]: [image] });
    assert.equal(f.live.registry.allows(id, image), false);
    assert.equal(f.live.cache.clean(true).kept, 1);
  }
  f.archive(false);
  assert.notEqual(old, f.live.host.draftMaterials.scope(f.live.host.catalog.get(id)));
  assert.equal(f.live.registry.allows(id, image), true);
  assert.equal(f.live.registry.allows(id, external), false);
  assert.equal(f.live.host.freezeAttachments(f.live.host.catalog.get(id), [image])[0].kind, 'image');
  await f.restart();
  assert.equal(f.live.registry.allows(id, image), true);
  assert.equal(f.live.registry.allows(id, external), false);
});

for (const cause of ['revoke', 'permission', 'project', 'edited', 'removed'] as const) {
  test('archive cannot revive a pasted image after ' + cause, t => {
    const f = setup(t);
    const { host, registry } = f.live;
    const session = host.catalog.get(f.id);
    f.archive(true);
    if (cause === 'revoke') host.draftMaterials.revoke(f.id);
    if (cause === 'permission') {
      const old = session.permission;
      host.update(f.id, { permission: 'auto' });
      host.update(f.id, { permission: old });
    }
    if (cause === 'project') {
      const old = session.workspace;
      session.workspace = host.root;
      host.catalog.save(session);
      session.workspace = old;
      host.catalog.save(session);
    }
    if (cause === 'edited') writeFileSync(f.image, 'replaced');
    if (cause === 'removed') registry.retain({});
    f.archive(false);
    assert.equal(registry.allows(f.id, f.image), false);
    assert.equal(registry.allows(f.id, f.external), false);
  });
}
