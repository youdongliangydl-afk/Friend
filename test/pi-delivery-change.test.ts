import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyDeliveryChange, contractItems, deliveryEditText, documentAssignment, inquiryOnly, matchesRequestedFormat, planRevision,
} from '../src/pi/delivery-change';

const original = ['PDF', 'Excel'];
test('ordinary document work is recognized for validation of development-only arguments', () => {
  assert.equal(documentAssignment('读原件写一份 contract.json 再交给另一个项目撰写 page.md',['contract.json']),true);
  assert.equal(documentAssignment('把名单写到签到.txt',['签到.txt']),true);
  assert.equal(documentAssignment('汇总预付货款做个 CSV 对账',['CSV']),true);
  assert.equal(documentAssignment('整理这周的项目周报，保存为本周周报.md',['本周周报.md']),true);
  for (const text of ['写一个 CSV 导出程序','给工具增加 CSV 导出，写好后告诉我','生成 CSV 并跑回归',
    '写一份 CSV 并让同事独立复核','只检查 CSV','整理本周周报','实现 CSV 导入和分析'])
    assert.equal(documentAssignment(text,['CSV']),false,text);
  assert.equal(documentAssignment('生成 CSV 对账单',['CSV','../data']),false);
});
const intent = (text: string, items = original, active = items) => classifyDeliveryChange(text, items, active);

test('Work combines a narrower format with preservation and regression constraints without widening scope', () => {
  const text = '这版只做 PDF，保留原来的 CSV，Excel 移出本次交付，按项目说明生成 report.pdf 并跑回归。';
  assert.deepEqual(intent(text), {kind:'scope',items:['PDF']});
  assert.deepEqual(intent(text,['PDF 导出','Excel 格式']), {kind:'scope',items:['PDF 导出']});
  assert.deepEqual(intent('只做 Excel，生成交付.xlsx，再运行一轮测试'), {kind:'scope',items:['Excel']});
  assert.deepEqual(intent('先做 PDF',['PDF 导出','Excel']), {kind:'priority',items:['PDF 导出']});
  assert.equal(intent('只做 PDF',['PDF 导出','PDF 版本','Excel']),undefined);
  for (const clause of ['生成 ../report.pdf','生成 book.xlsx','保留原有 Excel','兼做 CSV',
    'Excel 移出本次交付并删文件','按要求输出 a.pdf 并部署','并跑回归吗','不做了','Excel 移出下次交付',
    '生成图表.png','把现有 PDF 上传','保留原来的 CSV，除非 Excel 已经做好了','跑测试就行吗']) {
    assert.equal(intent('这版只做 PDF，'+clause),undefined,clause);
  }
});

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
  const request = '给工具箱加 PDF 和 Excel 导出，另附两种格式的样例文件、自动化回归报告和操作说明。';
  assert.throws(() => contractItems(['操作说明', 'PDF 和 Excel 导出'], request), /交付项/);
  const named = ['Excel', '两种格式的样例文件', 'PDF', '自动化回归报告'];
  assert.deepEqual(contractItems(named, request), named);
  assert.throws(() => contractItems(['PDF 导出', 'Excel 导出'], request), /交付项/);
  assert.throws(() => contractItems(['PDF 和 Excel 导出', '../操作说明'], request), /交付项/);
  assert.deepEqual(contractItems(undefined, '做 PDF 和 Excel 导出'), undefined);
  assert.deepEqual(contractItems(['C++','Word 2.0'],'做C++和Word 2.0'),['C++','Word 2.0']);
  assert.throws(()=>contractItems(['DOC'],'做 DOCX'),/交付项/);
  assert.throws(()=>contractItems(['PC'],'做 RPC'),/交付项/);
  for (const labels of [['PDF','内网'], ['PDF','pdf'], ['PDF',''], ['PDF','Excel\n发布'], [], ['../x'], ['PDF', 1], 'PDF'])
    assert.throws(() => contractItems(labels, '做 PDF、pdf 和 Excel 导出，../x'), /交付项/);
});

test('A01/A05 · an explicit multi-format export needs individually addressable original labels', () => {
  const request = '给报表助手加 PDF 和 Excel 导出，做好告诉我';
  for (const items of [['给报表助手加 PDF 和 Excel 导出'], ['PDF 和 Excel'], ['PDF'], ['Excel 导出'],
    ['PDF', 'Excel', 'PDF 和 Excel 导出'], ['PDF', 'Excel', 'Excel 导出'], ['PDF 导出', 'Excel 导出']])
    assert.throws(() => contractItems(items, request), /逐项.*本人原文.*独立改向和验收.*交付项/);

  const items = ['Excel 导出', 'PDF'];
  const accepted = contractItems(items, request)!;
  assert.deepEqual(accepted, items);
  assert.deepEqual(intent('先做 PDF', accepted), {kind:'priority',items:['PDF']});
  const change = intent('这版只做 PDF，保留原来的 CSV，Excel 移出本次交付，按项目说明生成 report.pdf 并跑回归。', accepted)!;
  assert.deepEqual(planRevision(accepted, accepted, change), {required:['PDF'],priority:[],excluded:['Excel 导出']});
  assert.equal(matchesRequestedFormat(accepted[0], 'report.pdf'), false);
});

test('A01/A10 · export checks follow the requested formats and preserve other deliverables', () => {
  const request = '保留原有 CSV 导出，新增 JSON、PNG 以及 Markdown 格式导出，另附操作说明和回归报告。';
  const items = ['Markdown 格式导出', '操作说明和回归报告', 'PNG', 'JSON'];
  assert.deepEqual(contractItems(items, request), items);
  assert.throws(() => contractItems(['JSON', 'CSV', 'Markdown', '操作说明和回归报告'], request), /遗漏/);
  assert.throws(() => contractItems(['JSON', 'PNG 以及 Markdown 格式导出'], request), /合并/);
  assert.throws(() => contractItems(['DOCX', 'CSV'], '读取 DOCX，支持 Word 与 CSV 导出'), /遗漏/);
  assert.throws(() => contractItems(['PPTX'], '支持 PPTX & PNG 导出'), /遗漏/);
  assert.throws(() => contractItems(['CSV', 'PNG'], '加 CSV 导出并支持 PNG 与 JSON 导出'), /遗漏/);
  const withGuide = ['CSV', 'JSON', 'CSV 和 JSON 对照说明'];
  assert.deepEqual(contractItems(withGuide, '增加 CSV 和 JSON 导出，附 CSV 和 JSON 对照说明'), withGuide);
});

test('A01/A07 · unrelated formats and other compound names do not create independent export requirements', () => {
  for (const [request, name] of [
    ['旧版支持 CSV 和 JSON 导出，增加 PDF 导出，保留原来的 CSV。', 'PDF 导出'],
    ['不要新增 CSV 和 JSON 导出，只实现搜索和替换', '搜索和替换'],
    ['说明里提到「添加 CSV 和 JSON 导出」，本轮只实现搜索和替换', '搜索和替换'],
    ['给工具增加 PDF 导出，另附 Excel 和 CSV 样例', '增加 PDF 导出'],
    ['整理 PDF 和 Excel 的操作说明', 'PDF 和 Excel 的操作说明'],
    ['实现搜索和替换，读取 Excel 和 Word 文件', '搜索和替换'],
    ['添加 Excel 和 XLSX 导出', 'Excel 和 XLSX 导出'],
    ['接入 CSV 和自定义格式导出', 'CSV 和自定义格式导出'],
  ]) assert.deepEqual(contractItems([name], request), [name], request);
});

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

test('Work edits use whole labels and accept only selectable actions for this revision', () => {
  const plan = {id:'pair',version:4,required:['搜索和替换','搜索'],priority:['搜索'],excluded:['C++']};
  const edit = {id:'pair',version:4,kind:'priority' as const,items:['搜索和替换']};
  assert.match(deliveryEditText(plan,edit),/优先交付「搜索和替换」，验收范围不变/);
  assert.match(deliveryEditText(plan,{...edit,kind:'scope',items:['C++','搜索']}),/「C\+\+」、「搜索」/);
  for (const items of [[],['搜索'],['C++'],['替换'],['搜索和替换','搜索和替换'],plan.required])
    assert.throws(() => deliveryEditText(plan,{...edit,items}));
  assert.throws(() => deliveryEditText(plan,{...edit,version:3}));
  assert.throws(() => deliveryEditText(plan,{...edit,note:'取消其余项目'}));
  assert.throws(() => deliveryEditText(plan,{...edit,kind:'scope',items:[...plan.required].reverse()}));
  assert.throws(() => deliveryEditText(plan,{...edit,kind:'rework',items:['C++']}));
  assert.throws(() => deliveryEditText(plan,{...edit,kind:'rework',note:'修第一行\n取消第二行'}));
  assert.deepEqual(planRevision(['搜索','C++','搜索和替换'],plan.required,
    {kind:'scope',items:[...plan.required,'C++']}).required,['搜索','C++','搜索和替换']);
});
