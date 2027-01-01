import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BotFile } from '../src/pi/bots-contract';
import { botError, fileVersions, latestFiles } from '../src/pi/renderer/BotsWorkspace-model';

const file = (id: string, name: string, version: number, at: number): BotFile => ({
  id, name, version, at, groupId: 'room', botId: 'bot', format: 'html', bytes: 10, digest: id,
});

test('group files keep one tab per document and open exact earlier versions from history', () => {
  const first = file('page-v1', '报名页.html', 1, 10);
  const second = { ...file('page-v2', first.name, 2, 11), basedOn: first.id };
  const third = { ...file('page-v3', first.name, 3, 12), basedOn: second.id };
  const receipt = { ...file('table-v1', '费用表.xlsx', 1, 11), format: 'xlsx' as const };
  const files = [first, receipt, third, second];

  assert.deepEqual(latestFiles(files), [third, receipt]);
  assert.deepEqual(fileVersions(files, second), [third, second, first]);
  assert.deepEqual(fileVersions(files, receipt), [receipt]);
  assert.deepEqual(files.map(item => item.id), ['page-v1', 'table-v1', 'page-v3', 'page-v2']);
});

test('user-facing errors retain the message without the Electron IPC envelope', () => {
  const error = new Error("Error invoking remote method 'pi:bots': Error: 请重新核对参考资料。");
  assert.equal(botError(error, '操作失败。'), '请重新核对参考资料。');
  assert.equal(botError(undefined, '操作失败。'), '操作失败。');
});
