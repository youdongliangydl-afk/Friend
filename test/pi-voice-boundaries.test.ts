import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, joinText, planSegment } from '../src/pi/sensevoice';

describe('sensevoice 分段边界', () => {
  test('cleanText 清理特殊 token，合并中文间无意义空格与中文标点两侧空格', () => {
    assert.equal(cleanText('<|zh|><|NEUTRAL|><|Speech|>你<|BGM|>好<|woitn|>'), '你好');
    assert.equal(cleanText('你 好 ， 世 界 。'), '你好，世界。');
    assert.equal(cleanText('Hello <|en|> world .'), 'Hello world.');
    assert.equal(cleanText('Hello  ,  world'), 'Hello, world');
    assert.equal(cleanText('AI 技术， 2024 年'), 'AI 技术，2024 年');
  });

  test('joinText 中英文与英文词之间保留空格，中文标点附近不插空格', () => {
    assert.equal(joinText('你好', '世界'), '你好世界');
    assert.equal(joinText('你好', 'world'), '你好 world');
    assert.equal(joinText('hello', '世界'), 'hello 世界');
    assert.equal(joinText('hello', 'world'), 'hello world');
    assert.equal(joinText('你好。', 'Hello'), '你好。Hello');
    assert.equal(joinText('你好，', 'world'), '你好，world');
    assert.equal(joinText('Hello.', '你好'), 'Hello.你好');
    assert.equal(joinText('Hello,', 'world'), 'Hello, world');
    assert.equal(joinText('Hello', ', world'), 'Hello, world');
    assert.equal(joinText('“你好”', '世界'), '“你好”世界');
    assert.equal(joinText('(AI)', '技术'), '(AI)技术');
    assert.equal(joinText('(AI)', 'works'), '(AI) works');
    assert.equal(joinText('Hello.', '"World"'), 'Hello. "World"');
    assert.equal(joinText('hello', '(world)'), 'hello (world)');
    assert.equal(joinText('50%', 'growth'), '50% growth');
  });

  test('joinText 不拆开跨段的数字小数或千分位', () => {
    assert.equal(joinText('3.', '14'), '3.14');
    assert.equal(joinText('1,', '000'), '1,000');
  });

  test('joinText 处理空片段与首尾空白', () => {
    assert.equal(joinText('', '你好'), '你好');
    assert.equal(joinText('你好', '  '), '你好');
    assert.equal(joinText('Hello ', ' world'), 'Hello world');
  });
});

describe('sensevoice 解码区间', () => {
  test('尾部短片段会被完整保留，并补充前导上下文', () => {
    // 5120 samples = 0.32s 前导上下文
    assert.deepEqual(planSegment(158000, 1600, 0, 160000), {
      start: 158000 - 5120,
      end: 159600,
    });
    const tail = planSegment(159000, 800, 0, 160000);
    assert.equal(tail?.end, 159800);
  });

  test('区间不会与上一段重叠，也不会越过 PCM 末尾', () => {
    assert.deepEqual(planSegment(20000, 1600, 19500, 100000), {
      start: 19500,
      end: 21600,
    });
    assert.deepEqual(planSegment(159000, 5000, 157000, 160000), {
      start: 157000,
      end: 160000,
    });
    assert.deepEqual(planSegment(-100, 500, 0, 100000), { start: 0, end: 400 });
  });

  test('空片段或已完全覆盖的片段返回 null，避免无意义解码', () => {
    assert.equal(planSegment(1000, 0, 0, 100000), null);
    assert.equal(planSegment(1000, 500, 2000, 100000), null);
    assert.equal(planSegment(1000, 500, 0, 0), null);
  });
});
