import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PersonalBoardItem, PersonalDecision } from '../src/pi/personal-board-contract';
import { DecisionCards, PersonalDecisionList, decisionFeedback } from '../src/pi/renderer/PersonalDecisionList';

const choices = [
  { id: 'keep', label: '保留原件', detail: '不把候选写入项目。' },
  { id: 'copy', label: '另存副本', detail: '将候选另存为新文件。' },
  { id: 'stop', label: '停止', detail: '停止本次处理，保留原件和候选。' },
] as const;

const conflict: PersonalDecision = {
  id: 'hidden-id', token: 'hidden-token', matterId: 'hidden-matter', kind: 'conflict',
  title: '如何处理页脚？', detail: '写回时检测到重叠修改。', version: 2,
  blockedSteps: [{ title: 'PDF 导出', statusLabel: '待写回' }, { title: '分页检查', statusLabel: '待核对' }],
  independentSteps: [{ title: '订单核对', statusLabel: '执行中' }],
  choices: [...choices], state: 'pending', canCheck: true,
  compare: {
    path: 'src/footer.ts', sessionId: 'hidden-session', messageId: 'hidden-message', revision: 'hidden-revision',
    reason: 'overlap', state: 'pending', choices: [...choices], destination: 'src/footer-copy.ts',
    current: { text: 'const tax = 1;\n<script>原件</script>\r\n', sha256: 'hidden-original' },
    candidate: { text: 'const tax = 1;\n候选内容\n', sha256: 'hidden-candidate' },
  },
};

const item: PersonalBoardItem = {
  id: 'hidden-matter', title: '订单导出', owner: 'hidden-owner', statusLabel: '待决定', phase: 'active',
  executionCount: 3, updated: 1,
};

function render(decisions: PersonalDecision[], items?: PersonalBoardItem[], refreshing = false) {
  return renderToStaticMarkup(createElement(DecisionCards, {
    decisions, items, refreshing, onOpenDetail: () => assert.fail('只看不跳转'),
    submit: async () => assert.fail('只看不处理'),
  }));
}

test('one decision lists both blocked steps, separate work and only a confirmed matter link', () => {
  const html = render([conflict], [item]);
  assert.match(html, /待我处理 1/);
  assert.equal(html.match(/class="pi-board-decision"/g)?.length, 1);
  assert.match(html, /第 2 版/);
  assert.match(html, /受阻步骤.*PDF 导出.*待写回.*分页检查.*待核对/);
  assert.match(html, /独立工作.*订单核对.*执行中/);
  assert.match(html, /查看关联事项/);
  assert.doesNotMatch(html, /hidden-|role="dialog"|aria-live|autofocus/);
  assert.doesNotMatch(render([conflict], [{ ...item, id: 'different' }]), /查看关联事项/);
});

test('current and retained text are escaped, paired at the changed line, with full content only on demand', () => {
  const html = render([{ ...conflict, updated: true }]);
  assert.doesNotMatch(html, /原选择已失效|pi-decision-updated/);
  assert.match(html, /src\/footer.ts.*修改范围重叠/);
  assert.match(html, /当前项目文件.*第 2 行 · CRLF.*&lt;script&gt;原件&lt;\/script&gt;/);
  assert.match(html, /助理保留的候选.*第 2 行 · LF.*候选内容/);
  assert.match(html, /查看两份完整内容/);
  assert.doesNotMatch(html, /<script>|const tax|checked=/);
  assert.match(html, /不把候选写入项目/);
  assert.match(html, /将候选另存为新文件.*另存至 src\/footer-copy.ts/);
  assert.match(html, /停止本次处理，保留原件和候选/);
  assert.match(html, /type="submit"[^>]*disabled/);
});

test('a prior uncertain write can be checked but never presents the old choices or a replay', () => {
  const html = render([{ ...conflict, state: 'uncertain' }]);
  assert.match(html, /核对结果/);
  assert.doesNotMatch(html, /另存副本|提交决定|type="radio"/);
  const checking = render([{ ...conflict, state: 'uncertain', canCheck: false }]);
  assert.match(checking, /待核实决定/);
  assert.doesNotMatch(checking, /<button|待我处理/);
});

test('two different questions show paths and action effects, without guessing status from unrelated items', () => {
  const project: PersonalDecision = {
    id: 'p', token: 'hidden-token-p', title: '使用哪个目录？', detail: '有两个同名项目。', kind: 'project',
    choices: ['a', 'b'].map(id => ({ id, label: '订单', detail: '/' + id + '/订单', effect: '仅在所选项目继续。' })),
    state: 'pending', canCheck: false, allowReject: true, rejectEffect: '结束本次选择。',
    allowSupplement: true, supplementEffect: '仅补充本轮要求。',
  };
  const missing: PersonalDecision = {
    id: 'm', token: 'hidden-token-m', title: '补件', detail: '找不到订单数据。', kind: 'missing',
    paths: ['资料/订单.csv'], choices: [{ id: 'ready', label: '已补齐，继续', effect: '核对目录后再恢复。' }],
    state: 'pending', canCheck: false, canRevealProject: true, allowReject: true, rejectEffect: '结束待补件的处理。',
  };
  const html = render([project, missing], [item], true);
  assert.match(html, /待我处理 2/);
  assert.match(html, /\/a\/订单.*仅在所选项目继续.*\/b\/订单/);
  assert.match(html, /拒绝.*结束本次选择.*补充要求.*仅补充本轮要求/);
  assert.match(html, /缺少的资料.*资料\/订单.csv/);
  assert.match(html, /在访达中显示项目.*仅打开目录.*已补齐，继续.*核对目录后再恢复.*停止等待.*结束待补件的处理/);
  assert.match(html, /fieldset disabled/);
  assert.doesNotMatch(html, /hidden-|独立工作|已完成|查看关联事项/);
});

test('an unavailable feed does not render retained questions, paths, previews or stale actions', () => {
  const html = renderToStaticMarkup(createElement(PersonalDecisionList, {
    ownerId: 'owner',
    feed: { status: 'unavailable', retainedDecisions: [conflict], reload: () => assert.fail('只看不重试') },
  }));
  assert.match(html, /重试/);
  assert.doesNotMatch(html, /hidden-|页脚|footer|当前项目文件|候选内容|提交决定/);
});

test('decision receipts do not imply file writes, job completion, replay or a verified unknown effect', () => {
  const action = { kind: 'choice', choiceId: 'copy' } as const;
  const message = '已另存候选，原件未改动。';
  assert.equal(decisionFeedback({ status: 'resolved', message }, action), message);
  assert.equal(decisionFeedback({ status: 'resolved' }, action), '已收到你的决定。');
  assert.match(decisionFeedback({ status: 'resolved' }, 'stopChecking'), /仍未知/);
  assert.match(decisionFeedback({ status: 'uncertain' }, action), /待核实.*不重复操作/);
  assert.match(decisionFeedback({ status: 'pending' }, 'revealProject'), /仍在等待/);
  assert.match(decisionFeedback({ status: 'pending' }), /仍待处理/);
});

test('a long common prefix never hides a changed suffix, and a large edit falls back to full-text inspection', () => {
  function withText(current: string, candidate: string) {
    const file = conflict.compare!;
    return render([{ ...conflict, compare: { ...file,
      current: { ...file.current, text: current }, candidate: { ...file.candidate, text: candidate },
    } }]);
  }
  const prefix = 'x'.repeat(800);
  const changed = withText(prefix + '原件结尾', prefix + '候选结尾');
  assert.match(changed, /原件结尾.*候选结尾/);
  assert.doesNotMatch(changed, /x{300}/);
  const large = withText('A\n'.repeat(600), 'B\n'.repeat(600));
  assert.match(large, /行差异过多.*查看两份完整内容/);
  assert.doesNotMatch(large, /未发现可显示的行差异/);
});

test('a manual resolution prompts confirmation of the actual current file without inventing a second conflict', () => {
  const file = conflict.compare!;
  const same = render([{ ...conflict, detail: '请确认当前版本。', updated: true,
    compare: { ...file, reason: 'changed', current: file.candidate },
  }]);
  assert.match(same, /共用文件确认.*原件已改变.*未发现可显示的行差异/);
  assert.doesNotMatch(same, /原选择已失效/);
  assert.doesNotMatch(same, /同名新文件内容不同|修改范围重叠|共用文件冲突|checked=/);
});

test('a ticket updated before any choice lists each waiting assignment separately without a stale choice warning', () => {
  const html = render([{
    id: 'pending-1', token: 'updated-token', title: '补齐项目资料', kind: 'missing', state: 'pending', canCheck: false,
    detail: '请将订单表放进当前项目。', updated: true, paths: ['orders.csv'],
    choices: [{ id: 'ready', label: '已补齐，继续' }],
    blockedSteps: [{ title: '计算金额合计', statusLabel: '等待资料，随后处理 total.txt' },
      { title: '核对订单笔数', statusLabel: '等待资料，随后处理 count.txt' }],
  }]);
  assert.doesNotMatch(html, /原选择|已失效|重新选择|pi-decision-updated/);
  assert.equal(html.match(/class="pi-decision-step"/g)?.length, 2);
  assert.match(html, /计算金额合计<\/span><small>等待资料，随后处理 total.txt<\/small><\/div>/);
  assert.match(html, /核对订单笔数<\/span><small>等待资料，随后处理 count.txt<\/small><\/div>/);
  assert.match(html, /待我处理 1/);
});
