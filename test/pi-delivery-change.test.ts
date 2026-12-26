import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyDeliveryChange, contractItems, planRevision } from '../src/pi/delivery-change';

const original = ['PDF', 'Excel'];
const intent = (text: string, items = original, active = items) => classifyDeliveryChange(text, items, active);

test('A03/A04/A05/A09 · use a grounded target and the whole authored instruction', () => {
  for (const text of ['这版只做 PDF', '本次只交付 PDF。', '只保留PDF导出', '请把范围改成只做 PDF', 'Only deliver PDF this release.'])
    assert.deepEqual(intent(text), { kind: 'scope', items: ['PDF'] }, text);
  for (const text of ['先把 PDF 做出来', '先做 PDF', 'PDF 优先交付，Excel 保留', '优先交付 PDF。', 'PDF first'])
    assert.deepEqual(intent(text), { kind: 'priority', items: ['PDF'] }, text);
  for (const text of ['这版恢复两种', '恢复 PDF 和 Excel', '本版恢复全部格式', 'PDF 和 Excel 都做'])
    assert.deepEqual(intent(text, original, ['PDF']), { kind: 'scope', items: original }, text);
  assert.deepEqual(intent('这版取消 Excel'), { kind: 'scope', items: ['PDF'] });
  assert.deepEqual(intent('先完成周报', ['周报', '月报']), { kind: 'priority', items: ['周报'] });
  assert.deepEqual(intent('本次只做移动端、网页端', ['移动端', '网页端', '桌面端']), { kind: 'scope', items: ['移动端','网页端'] });
  assert.deepEqual(intent('只做 A，B，C',['A','B','C','D']), {kind:'scope',items:['A','B','C']});
  assert.deepEqual(intent('只做 DOC', ['DOC', 'DOCX']), { kind: 'scope', items: ['DOC'] });
  assert.deepEqual(intent('只做 DOCX', ['DOC', 'DOCX']), { kind: 'scope', items: ['DOCX'] });
});

test('A07 · weak, negative, quoted, hypothetical, local or future text does not reroute a delivery', () => {
  for (const text of [
    '现在 Excel 做到哪了', '这版只做 PDF？', '这版只做 PDF 吗', '这版只做 PDF 可不可以', '是不是先做 PDF',
    '如果这版只做 PDF', '别只做 PDF', '不只做 PDF', '请不要取消 Excel', '不是只做 PDF', '假如取消 Excel，能省多久',
    '文档写着「只做 PDF」', '他说这版只做 PDF', '引用：取消 Excel', '> 取消 Excel', '“取消 Excel”',
    '下个版本只做 PDF', '下一轮再取消 Excel', '先做 PDF，下一版取消 Excel', '这版只做 PDF\n发布到线上',
    '先做 PDF 然后发邮件', '先点 PDF 按钮', '这版只做 PDF 页脚换行', '把按钮左移', 'PDF 第二页怎么没页脚',
    '先做 DOCX', '取消 PDF 并删除所有文件', 'Only deliver PDF?', 'do not cancel Excel', 'cancel Excel if needed',
    '先做 excel-1', '这版只做 PDF 和 PNG', '恢复全部', '取消 Excel 只是举例',
  ]) assert.equal(intent(text), undefined, text);
  assert.equal(intent('只做 Excel', ['PDF']), undefined);
  assert.equal(intent('取消 PDF', ['PDF']), undefined);
  assert.equal(intent('先交付 Excel', original, ['PDF']), undefined);
  assert.equal(intent('这版恢复两种', ['A','B','C'], ['A']), undefined);
});

test('A04/A05 · priority preserves every check, scope changes only the current manifest', () => {
  const first = planRevision(original, original, intent('先把 PDF 做出来')!);
  assert.deepEqual(first, { required: original, priority: ['PDF'], excluded: [] });
  const second = planRevision(original, first.required, intent('这版只做 PDF')!);
  assert.deepEqual(second, { required: ['PDF'], excluded: ['Excel'], priority: [] });
  assert.deepEqual(original, ['PDF','Excel']);
  assert.deepEqual(planRevision(original, second.required, intent('这版恢复两种', original, second.required)!), {
    required: original, priority: [], excluded: [],
  });
});

test('A01/A07 · deliverables are concrete names grounded in this request, not tools or instructions', () => {
  assert.deepEqual(contractItems(['PDF','Excel'], '做 PDF 和 Excel 导出'), original);
  assert.deepEqual(contractItems(undefined, '做 PDF 和 Excel 导出'), undefined);
  assert.deepEqual(contractItems(['C++','Word 2.0'],'做C++和Word 2.0'),['C++','Word 2.0']);
  assert.throws(()=>contractItems(['DOC'],'做 DOCX'),/交付项/);
  assert.throws(()=>contractItems(['PC'],'做 RPC'),/交付项/);
  for (const labels of [['PDF','内网'], ['PDF','pdf'], ['PDF',''], ['PDF','Excel\n发布'], [], ['../x'], ['PDF', 1], 'PDF'])
    assert.throws(() => contractItems(labels, '做 PDF、pdf 和 Excel 导出，../x'), /交付项/);
});

import { inquiryOnly, matchesRequestedFormat } from '../src/pi/delivery-change';

test('A04/A10 · a filename cannot claim mutually incompatible output formats', () => {
  assert.equal(matchesRequestedFormat('PDF','doc/实际.pdf'),true);
  assert.equal(matchesRequestedFormat('Excel','doc/实际.pdf'),false);
  assert.equal(matchesRequestedFormat('Excel 导出','doc/实际.xlsx'),true);
  assert.equal(matchesRequestedFormat('PDF','doc/实际.pdf.txt'),false);
  assert.equal(matchesRequestedFormat('移动端','src/screens.tsx'),true);
  assert.equal(matchesRequestedFormat('constructor','src/screens.tsx'),true);
});

test('A07 · an idle query, quote or future request is not a replacement run', () => {
  for (const text of ['Excel 做到哪了','下一轮再做 PDF','只做 PDF 吗？','如果取消 Excel','引用：这版只做 PDF','what about Excel?'])
    assert.ok(inquiryOnly(text), text);
  for (const text of ['这版只做 PDF','先把 PDF 做出来','第二页页脚被截断，再修一下'])
    assert.equal(inquiryOnly(text),false,text);
});

test('A04/A05 · accept consistent restatements without guessing at mixed scope', () => {
  assert.deepEqual(intent('先把 PDF 做出来，Excel 后续继续做'), { kind:'priority',items:['PDF'] });
  assert.deepEqual(intent('先交 PDF，保留 Excel'), { kind:'priority',items:['PDF'] });
  assert.deepEqual(intent('这版只做 PDF，Excel 这版先不做'), { kind:'scope',items:['PDF'] });
  for (const input of ['先做 PDF，取消 Excel','先交 PDF，PDF 保留','先交 PDF，Excel 下次做',
    '这版只做 PDF，PDF 先不做','这版只做 PDF，Excel 先不做，转发文件'])
    assert.equal(intent(input),undefined,input);
});

test('A07 · a question without punctuation still keeps the current candidate intact', () => {
  for (const text of ['PDF 第二页怎么没页脚','PDF 是不是已经修好了','请问修改完了没有','帮我看下为什么页脚被截断',
    '能不能说下你改了哪里','第二页修好了吗','How did you fix page two'])
    assert.ok(inquiryOnly(text),text);
  for (const text of ['修好第二页页脚','先把问题修复，告诉我结果','页脚截断了，请修正']) assert.equal(inquiryOnly(text),false,text);
});

test('A13 · require a current imperative for rework, never a historical mention or partial word', async () => {
  const {explicitRework} = await import('../src/pi/delivery-change');
  for (const text of ['请修改第二页页脚','第二页页脚被截断，再修一下','第二页页脚位置太低，请再修一下',
    '帮我调整页脚位置','把标题改成报告','请返工','把第二页页脚重新做一遍','please fix the page footer','redo page 2'])
    assert.equal(explicitRework(text),true,text);
  for (const text of ['谢谢，我看过修改记录了','为什么修了两次','我自己修好了','他让我返工','上次说“请修复”','下一轮请修改',
    '先不要返工','不用再修了','修好了吗','是否需要重做','返工记录给我看看','能否解释为什么要修改',
    'fixed yesterday','do not fix it','prefix this label','Could you explain the fix?','No more revisions'])
    assert.equal(explicitRework(text),false,text);
});
