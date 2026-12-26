import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOutputPathWrapper, projectReplyMode } from '../src/pi/project-inputs';

test('presentation wrappers are reported without changing literal path punctuation', () => {
  for (const [path, input] of [
    ['《排班.md》', '保存为《排班.md》'],
    ['「交接/文档.md」', '保存为「交接/文档.md」'],
    ['"README"', 'Write to "README"'],
    ['《发布说明.pdf》', '将说明导出为《发布说明.pdf》'],
  ]) {
    assert.equal(hasOutputPathWrapper(path, input), true, input);
  }
  for (const [path, input] of [
    ['排班.md', '保存为《排班.md》'],
    ['交接/《文档》.md', '保存为「交接/《文档》.md」'],
    ['《排班.md》', '保存为「《排班.md》」'],
    ['《排班.md》', '文件名保留书名号，保存为《排班.md》'],
    ['「交接/文档.md」', '路径包含两侧的引号，保存为「交接/文档.md」'],
  ]) {
    assert.equal(hasOutputPathWrapper(path, input), false, input);
  }
});

test('explicit read-only and direct-chat instructions restrict delivery', () => {
  for (const input of [
    '全程只读，核对项目里的清单。',
    '核对哪些字段已被删除，只在对话里列出。',
    '对照交易记录，不要修改文件。',
    '核对现有资料，不要写到文件。',
    '结果回在这儿。',
    '直接在对话里回复结论。',
    '核对明细，在聊天告诉我总额就行。',
    '请在对话中回复最终时间就好。',
    '结论在这里列出即可。',
    'Please do not modify project files.',
  ]) {
    assert.equal(projectReplyMode(input), 'reply', input);
  }
});

test('an affirmative file write has a file or project destination', () => {
  for (const input of [
    '现在请把结果写到《结果.md》。',
    '整理交接内容并保存为 notes/approved.md。',
    '请生成一份 release.json。',
    '请在当前项目里创建一个文件。',
    '把记录写回项目原文件。',
    '把结果写入《结算表.md》，在聊天里回复文件名即可。',
    'Please save to report.md.',
  ]) {
    assert.equal(projectReplyMode(input), 'files', input);
  }
});

test('mixed requests, references, and discussion do not grant file writes', () => {
  for (const input of [
    '新建 plan.md，只在这里回复。',
    '不修改原件，另存为 report.md。',
    '核对哪些字段已被删除，整理结论。',
    '生成什么文件',
    '看看保存记录里的文件名。',
    '修改“审批”的表达方式。',
    '只给同事发送报告。',
    '生成两个方案并比较，不用考虑落盘。',
    '如果之后需要，生成 report.md。',
    '上次说过要另存为 report.md。',
    '转述「保存为 report.md」。',
    '拿现有登记做一份清单，存成《清单.md》，在聊天告诉我文件名就好。',
    '上次说在聊天告诉我最终时间就行。',
    '只是引用「在聊天里告诉我名字即可」。',
    '在聊天里回复下一步。',
    '查看下面的原文\n> 创建 report.md',
    '请核对资料。正文如下\n生成 report.md。',
    '请说明如何把结果写入 report.md？',
  ]) {
    assert.equal(projectReplyMode(input), undefined, input);
  }
});
