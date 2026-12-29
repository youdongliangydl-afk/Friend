import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopPrefs } from '../src/pi/preferences';
import type { Message, View } from '../src/pi/shared';
import { workFileError, workImagePath } from '../src/pi/renderer/work-file-preview';
import { rasterMime } from '../src/desktop/media';
import { WorkspaceFiles } from '../src/tools/files';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { Workbench } = await import('../src/pi/renderer/Workbench');
styles.deregister();

test('Workbench uses an image card only for current raster images, preserving text, document and snapshot readers', () => {
  const show = (path: string, row?: Message) => render(h(Workbench, {
    memory:{}, tree:{visible:false, folders:new Set<string>()}, prefs:desktopPrefs(), navigate:()=>{},
    selection:{tab:'files', path, messageId:row?.id},
    view:{session:{id:'workspace',workspace:'/synthetic'},messages:row?[row]:[], pending:[]} as unknown as View,
  }));
  for (const ext of ['PNG','jpeg','jpg','gif','webp','bmp','ico']) {
    const page = show('图片/蓝.' + ext);
    assert.match(page, /data-show-image-card/);
    assert.doesNotMatch(page, /正在读取文件|UTF-8|pi:read/);
  }
  assert.match(show('测试.txt'), /正在读取文件/);
  for (const path of ['蓝.png.txt', '报表.pdf', 'a.svg', 'unknown.bin'])
    assert.doesNotMatch(show(path), /data-show-image-card/);
  const snapshot: Message = {id:'previous', role:'tool', at:1, file:'蓝.png', text:'', applied:true, after:'冻结内容'};
  for (const priorWorkspace of [true, false]) {
    const html = show('蓝.png',{...snapshot,priorWorkspace});
    assert.match(html,/冻结内容/);
    assert.doesNotMatch(html,/data-show-image-card/);
  }
});

test('real local file readers keep raster validation, text decoding and workspace boundaries', t => {
  const root = mkdtempSync(join(tmpdir(),'friend-work-file-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ws = new WorkspaceFiles(root);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUAScY42YQAAAAASUVORK5CYII=', 'base64');
  writeFileSync(join(root,'蓝.png'),bytes);
  writeFileSync(join(root,'错.png'),'文本');
  writeFileSync(join(root,'正常.txt'),'正文');
  symlinkSync('蓝.png',join(root,'链接.png'));
  assert.throws(()=>ws.readText('蓝.png'), /UTF-8/);
  assert.ok(workImagePath('蓝.png'));
  assert.equal(rasterMime('蓝.png',ws.readPreviewSnapshot('蓝.png').bytes),'image/png');
  assert.throws(()=>rasterMime('错.png',ws.readPreviewSnapshot('错.png').bytes), /格式不匹配/);
  assert.equal(ws.readText('正常.txt').content,'正文');
  assert.throws(()=>ws.readPreviewSnapshot('链接.png'), /符号链接/);
  assert.throws(()=>ws.readPreviewSnapshot('../蓝.png'), /工作区/);
});

test('workbench read errors never display IPC, a native stack or an absolute location', () => {
  for (const [reason, expected] of [
    ['只支持 UTF-8 文本文件', /暂不支持.*UTF-8/],
    ['文件超过 2 MiB', /大小限制/],
    ['文件内容与支持的图像格式不匹配', /图片.*扩展名/],
    ['EACCES', /访问权限/],
    ['ENOENT', /无法预览/],
  ] as const) {
    const text = workFileError(new Error("Error invoking remote method 'pi:read': Error: " + reason + ' /private/demo\n at read'));
    assert.match(text,expected);
    assert.doesNotMatch(text,/Error|invoking|pi:|private|ENOENT|EACCES|at read/);
  }
});
