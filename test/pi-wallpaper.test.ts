import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { NativeImage } from 'electron';
import { createWallpaperService } from '../src/pi/wallpaper';

function header(width: number, height: number) {
  const bytes = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.write('IHDR', 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function jpegHeader(width: number, height: number) {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0, 0xff, 0xd9]);
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes;
}

function decoder() {
  let decoded = 0;
  function image(width: number, height: number): NativeImage {
    return {
      getSize: () => ({ width, height }),
      isEmpty: () => false,
      resize: (size: { width: number; height: number }) => image(size.width, size.height),
      toJPEG: () => jpegHeader(width, height),
    } as unknown as NativeImage;
  }
  return {
    count: () => decoded,
    createFromBuffer(bytes: Buffer) {
      decoded++;
      return bytes[0] === 0xff
        ? image(bytes.readUInt16BE(9), bytes.readUInt16BE(7))
        : image(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    },
  };
}

test('wallpaper is private, saved atomically, and survives the original source disappearing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'friend-wallpaper-test-'));
  try {
    const source = join(root, 'source-private.jpg');
    writeFileSync(source, jpegHeader(1600, 900));
    const nativeImage = decoder();
    let choice: string | undefined = source;
    const service = createWallpaperService(root, nativeImage, async () => choice);
    assert.deepEqual(await service.handle(), { current: null, draft: null });
    const selected = await service.handle('pick');
    assert.ok(selected.draft);
    assert.equal(selected.current, null);
    assert.equal(selected.draft.x, 50);
    assert.match(selected.draft.dataUrl, /^data:image\/jpeg;base64,/);
    assert.ok(!JSON.stringify(selected).includes(source));
    assert.deepEqual(await service.handle('get'), { current: null, draft: null });
    await assert.rejects(service.handle('save', selected.draft));
    const draft = (await service.handle('pick')).draft!;
    await assert.rejects(service.handle('save', { token: draft.token, x: NaN, y: 40 }));
    const saved = await service.handle('save', { token: draft.token, x: 15, y: 64 });
    assert.equal(saved.current?.x, 15);
    assert.equal(saved.draft, null);
    const dir = join(root, 'wallpaper');
    assert.deepEqual(readdirSync(dir), ['image.json']);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'image.json')).mode & 0o777, 0o600);
    assert.ok(!readFileSync(join(dir, 'image.json'), 'utf8').includes(source));
    choice = undefined;
    assert.deepEqual(await service.handle('pick'), saved);
    rmSync(source);
    const reopened = createWallpaperService(root, nativeImage, async () => choice);
    assert.deepEqual(await reopened.handle(), saved);
    assert.deepEqual(await reopened.handle('remove'), { current: null, draft: null });
    assert.deepEqual(readdirSync(dir), []);
    assert.deepEqual(await createWallpaperService(root, nativeImage, async () => choice).handle(), {
      current: null,
      draft: null,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects spoofed, tiny, unsafe, and oversized images before decoding, preserves a saved image on failed replacement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'friend-wallpaper-validation-'));
  try {
    const source = join(root, 'fixture.png');
    writeFileSync(source, header(6000, 3000));
    const nativeImage = decoder();
    let choice = source;
    const service = createWallpaperService(root, nativeImage, async () => choice);
    const draft = (await service.handle('pick')).draft!;
    assert.equal(draft.width, 4096);
    assert.equal(draft.height, 2048);
    const current = (await service.handle('save', { token: draft.token, x: 50, y: 50 })).current;
    for (const [filename, contents] of [
      ['tiny.png', header(1023, 576)],
      ['huge.png', header(8000, 8000)],
      ['invalid.png', Buffer.from('not an image')],
      ['spoof.jpg', header(1024, 576)],
      ['large.png', Buffer.alloc(24 * 1024 * 1024 + 1)],
    ] as const) {
      choice = join(root, filename);
      writeFileSync(choice, contents);
      await assert.rejects(service.handle('pick'));
      assert.deepEqual(await service.handle(), { current, draft: null });
    }
    choice = join(root, 'directory.png');
    mkdirSync(choice);
    await assert.rejects(service.handle('pick'));
    choice = join(root, 'link.png');
    symlinkSync(source, choice);
    await assert.rejects(service.handle('pick'));
    assert.equal(nativeImage.count(), 1);
    assert.deepEqual(await service.handle(), { current, draft: null });
    writeFileSync(join(root, 'wallpaper', 'image.json'), '{invalid');
    assert.deepEqual(await createWallpaperService(root, nativeImage, async () => choice).handle(), {
      current: null,
      draft: null,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
