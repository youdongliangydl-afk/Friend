import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { MAX_MATERIAL_BYTES } from '../src/contracts';
import { callableFromCodemode, programmaticToolScope } from '../src/pi/codemode';
import { createPiTools, permittedInPlan, type PiToolReceipt } from '../src/pi/tools';
import { WorkspaceFiles } from '../src/tools/files';

// A real 200x100 PNG: dark border, orange square, blue circle and a baseline.
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAMgAAABkCAIAAABM5OhcAAAB+klEQVR42u3dPU4CURSGYTDugcSVUE/saeip3IArYAVswMqeht6wHNZhYWKHRvmZ85153spCzXXuk3NHQJwvhuVMunYPLoHAUkyP3x8d9weXQxc2rFcmlhyFAksCS2AJLAksgSWwBJYElsASWBJYmkW9bOZPPb2/5v7Mp83OxptYmtLE0oW9bD9+/oS37TNYug6mc5+ciAyscqTOfXkWL7Dqejr33SKEuXnPUHWf72xiTZRU0OFoYgWPk8qjC6zsnS5rC6z4Pa5pC6wOu1vQFlhN9rWaLbD67GgpW2C1mhN11gNWt7vmIqsCS2AZDDlrA6vns3WjrxAsgSWwnIMTXydYAsu4ylktWAJLYAks9bzBGnfNYAksgSWwJLAElsCSwBJYAksCa6QS37JxrDWDJbAElsBS29usEVcLlsAytHLWCZbAElhOw4mvEKyGtiqsDSyBZTDkrAqsVrbqrAesPntZSjlYTXa02uwEq8O+FrzbAyt+d2v+DgFW9h6XfTgNrOCdrvwgrX/de6v9vun7B9V/TsnEytv7iNftmFj3sHWV6ZX14lWwAg7HxD87A2ucw/FXZImYwPJgvZt3TWpinTY7104mlsASWBJYAkuT/a3wq2G9cgV7d9wfTCw5CgWWdO97rH8fwDKxJLAElno3XwxLV0EmlsDShPsEkVaLVEBYNkoAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');
const PNG_SHA256 = createHash('sha256').update(PNG_BYTES).digest('hex');

type ImageBlock = { type: 'image'; data: string; mimeType: string };

function textOf(result: { content: unknown[] }): string {
  const first = result.content[0] as { type?: string; text?: string } | undefined;
  assert.equal(first?.type, 'text');
  return first.text ?? '';
}

async function invoke(tool: ToolDefinition, args: Record<string, unknown>) {
  const result = await tool.execute(`call-${tool.name}`, args, undefined, undefined as never, undefined as never);
  return {
    ...result,
    text: textOf(result),
    details: result.details as PiToolReceipt & Record<string, unknown>,
  };
}

async function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'friend-pi-read-image-')));
  const workspace = join(home, 'workspace');
  mkdirSync(workspace);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'outside.png'), PNG_BYTES);
  writeFileSync(join(workspace, 'sample.png'), PNG_BYTES);
  writeFileSync(join(workspace, 'notes.txt'), 'not an image\n');
  writeFileSync(join(workspace, 'fake.png'), 'not an image either\n');
  writeFileSync(join(workspace, 'picture.txt'), PNG_BYTES);
  mkdirSync(join(workspace, 'folder'));
  symlinkSync(join(workspace, 'sample.png'), join(workspace, 'link.png'));
  const tools = createPiTools({ workspace });
  async function call(name: string, args: Record<string, unknown> = {}) {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, name);
    return invoke(tool, args);
  }
  return { home, workspace, tools, call };
}

test('read_image returns JSON metadata plus the real PNG bytes and keeps base64 out of details', async (t) => {
  const { tools, call, workspace } = await fixture(t);
  assert.ok(tools.some((tool) => tool.name === 'show_image'), 'show_image must remain available');
  const result = await call('read_image', { path: 'sample.png' });
  assert.equal(result.isError, false);
  assert.equal(result.content.length, 2, 'the model receives one text block and one image block');
  assert.deepEqual(JSON.parse(result.text), {
    path: 'sample.png',
    mimeType: 'image/png',
    size: PNG_BYTES.length,
    sha256: PNG_SHA256,
  });
  const image = result.content[1] as ImageBlock;
  assert.equal(image.type, 'image');
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.data, PNG_BASE64);
  assert.deepEqual(Buffer.from(image.data, 'base64'), PNG_BYTES);
  assert.equal(result.details.status, 'ok');
  assert.equal(result.details.tool, 'read_image');
  assert.equal(result.details.file, 'sample.png');
  assert.equal(result.details.hash, PNG_SHA256);
  assert.equal(result.details.sha256, PNG_SHA256);
  assert.equal(result.details.size, PNG_BYTES.length);
  assert.equal(Object.hasOwn(result.details, 'data'), false, 'details must not carry the image payload');
  assert.equal(JSON.stringify(result.details).includes(PNG_BASE64), false);

  const preview = await call('show_image', { path: 'sample.png' });
  assert.equal(preview.isError, false);
  assert.equal(preview.details.mimeType, 'image/png');
  assert.equal(preview.details.hash, PNG_SHA256);

  // read_image is a direct model tool: scripts in codemode cannot call it.
  assert.equal(callableFromCodemode('read_image'), false);
  assert.equal(callableFromCodemode('read'), true);
  const scoped = programmaticToolScope(tools).find((tool) => tool.name === 'read_image');
  assert.equal(scoped?.exposure, 'model-only');

  // WorkspaceFiles.readPreviewSnapshot accepts a caller-supplied limit, including the exact size.
  const files = new WorkspaceFiles(workspace);
  assert.equal(files.readPreviewSnapshot('sample.png', PNG_BYTES.length).hash, PNG_SHA256);
  assert.throws(() => files.readPreviewSnapshot('sample.png', PNG_BYTES.length - 1), /超过/);
});

test('read_image accepts PNG, JPEG, GIF and WebP signatures and rejects unsupported rasters', async (t) => {
  const { workspace, call } = await fixture(t);
  const formats: [string, Buffer, string][] = [
    ['sample.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), 'image/jpeg'],
    ['sample.gif', Buffer.from('GIF89a', 'ascii'), 'image/gif'],
    [
      'sample.webp',
      Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP', 'ascii')]),
      'image/webp',
    ],
  ];
  for (const [name, bytes, mimeType] of formats) {
    writeFileSync(join(workspace, name), bytes);
    const result = await call('read_image', { path: name });
    assert.equal(result.isError, false, name);
    const metadata = JSON.parse(result.text) as { path: string; mimeType: string; size: number; sha256: string };
    assert.equal(metadata.mimeType, mimeType);
    assert.equal(metadata.size, bytes.length);
    assert.equal(metadata.sha256, createHash('sha256').update(bytes).digest('hex'));
    const image = result.content[1] as ImageBlock;
    assert.equal(image.type, 'image');
    assert.equal(image.mimeType, mimeType);
    assert.equal(image.data, bytes.toString('base64'));
  }
  writeFileSync(join(workspace, 'sample.bmp'), Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.alloc(32)]));
  const bmp = await call('read_image', { path: 'sample.bmp' });
  assert.equal(bmp.isError, true);
  assert.match(bmp.text, /只支持 PNG、JPEG、GIF 或 WebP/);
  assert.equal(bmp.content.length, 1, 'a rejected raster must not return an image block');
});

test('read_image rejects escapes, absolute paths, directories, symlinks, mismatches, bad paths and files over 10 MiB', async (t) => {
  const { workspace, call } = await fixture(t);
  const rejected: [Record<string, unknown>, RegExp][] = [
    [{ path: '../outside.png' }, /路径超出|工作区/],
    [{ path: join(workspace, 'sample.png') }, /相对路径/],
    [{ path: 'folder' }, /普通文件/],
    [{ path: 'link.png' }, /符号链接/],
    [{ path: 'notes.txt' }, /图像格式/],
    [{ path: 'fake.png' }, /图像格式/],
    [{ path: 'picture.txt' }, /图像格式/],
    [{ path: '   ' }, /相对路径/],
    [{ path: 'C:\\work\\sample.png' }, /相对路径/],
    [{ path: 'bad\0.png' }, /相对路径/],
    [{ path: '' }, /schema/],
    [{}, /schema/],
    [{ path: 12 }, /schema/],
  ];
  for (const [args, message] of rejected) {
    const result = await call('read_image', args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.text, message, JSON.stringify(args));
    assert.equal(result.content.some((block) => (block as { type?: string }).type === 'image'), false);
  }
  const mismatch = await call('read_image', { path: 'fake.png' });
  assert.equal(mismatch.details.status, 'error');
  assert.equal(mismatch.details.targetPath, 'fake.png');

  const huge = join(workspace, 'huge.png');
  writeFileSync(huge, PNG_BYTES.subarray(0, 8));
  truncateSync(huge, MAX_MATERIAL_BYTES + 1);
  assert.equal(statSync(huge).size, MAX_MATERIAL_BYTES + 1);
  const tooLarge = await call('read_image', { path: 'huge.png' });
  assert.equal(tooLarge.isError, true);
  assert.match(tooLarge.text, /超过 10 MiB/);
  assert.equal(tooLarge.content.length, 1);
  assert.equal(tooLarge.details.status, 'error');
});

test('read_image is available to plan-mode read-only investigation', async (t) => {
  const { workspace } = await fixture(t);
  assert.equal(permittedInPlan('read_image'), true);
  const planning = createPiTools({ workspace, planning: true });
  assert.ok(planning.some((tool) => tool.name === 'read_image'));
  for (const forbidden of ['edit', 'write', 'run_shell', 'run_tests']) {
    assert.equal(planning.some((tool) => tool.name === forbidden), false, forbidden);
  }
});
