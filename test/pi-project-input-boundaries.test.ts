import test from 'node:test';
import assert from 'node:assert/strict';
import { mentionedReadReceipts, requestedSourceFiles } from '../src/pi/project-inputs';

test('a restriction on unrelated tools must not discard an explicit input requirement', () => {
  const file = '出库单.csv',
    goal = '读取 ' + file + '，合计后写入数量.txt';
  for (const text of [
    '请读取出库单.csv，把数量列相加，将结果保存到数量.txt。只用内置文件工具，不用终端、网络或外发。',
    '不用命令行，读取 出库单.csv，将结果写入数量.txt。',
    '读取本项目的出库单.csv，将结果写入数量.txt。',
    '读取当前项目根目录里的出库单.csv，核对后给我。',
  ])
    assert.deepEqual(requestedSourceFiles(text, goal, ['数量.txt']), [file], text);
  for (const text of [
    '如果需要就读取出库单.csv，不用终端',
    '不要读取出库单.csv，不用终端',
    '不用读取出库单.csv',
    '不用终端或出库单.csv，读取出库单.csv',
    '例如读取出库单.csv',
    '用现有数据，没有就读取出库单.csv',
    '不用网络，读取「本项目的出库单.csv」',
  ]) {
    assert.deepEqual(requestedSourceFiles(text, goal, ['数量.txt']), [], text);
  }
  assert.deepEqual(requestedSourceFiles('读取出库单.csv，不用终端', '只要结果'), []);
});

test('display-only read labels cannot turn a named receipt into a new admission requirement', () => {
  const input = '请用内置工具读全库存.csv，列出数量，不创建文件。无需询问我。';
  const goal = '请读取库存.csv，合计库存。';
  assert.deepEqual(mentionedReadReceipts(input, goal), ['库存.csv']);
  assert.deepEqual(requestedSourceFiles(input, goal), []);
  assert.deepEqual(mentionedReadReceipts(input, goal, ['库存.csv']), []);
  assert.deepEqual(mentionedReadReceipts(input, '读取采购.csv'), []);
  for (const label of ['不要读全库存.csv', '例如读取库存.csv', '如果有就读完库存.csv', '仅创建库存.csv',
    '禁止读取库存.csv', '附件里给的是示例，查阅库存.csv', '读取../库存.csv', '读全库存.csv，另有替代文件']) {
    assert.deepEqual(mentionedReadReceipts(label,goal), [], label);
  }
});

test('a compact output clause repeated verbatim by Work does not create a second input wait', () => {
  const original = '请读取取货清单.csv，把数量列相加，将结果保存到统计.txt，只写十进制数字。';
  assert.deepEqual(requestedSourceFiles(original,original,['统计.txt']),['取货清单.csv']);
  for (const clause of ['把合计写入合计.txt','将汇总另存为报表.xlsx','把结论输出到目录/摘要.md']) {
    const request = '读取数据.csv，' + clause;
    assert.deepEqual(requestedSourceFiles(request,request),['数据.csv'],clause);
  }
  for (const request of ['读取结果保存到统计.txt','将《结果保存到统计.txt》按行汇总','把目录/原始数据.csv按金额汇总'])
    assert.deepEqual(requestedSourceFiles(request,request),[request.includes('原始') ? '目录/原始数据.csv' : '结果保存到统计.txt']);
});
