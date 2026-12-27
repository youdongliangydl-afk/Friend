// Two separate, deterministic Work assignments for pi-receipt-reader-desktop.
// No test-only IPC, credentials, project shell or network outside the loopback fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture, lastUser, textOf, tool, toolNames } from './pi-desktop-fixture.mjs';
import { pdf } from './pi-delivery-samples.mjs';

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const chapters = '开场 00:00\n播种 01:30\n移栽 03:20\n浇水 06:10\n收获 09:45';
const selected = '移栽';
const bill = '订单号,金额,备注\nA,100,待确认\nB,108,复核中\n合计,208,本周\n';
export const cases = {
  body: {
    title: '园艺课章节',
    prompt: '请读取 chapters.txt，逐行保留全部五个章节及时间。直接在对话里回复，不生成文件。',
    source: 'chapters.txt', input: chapters, outputs: {},
    note: '把选中的章节改为移栽幼苗。', selected,
    before: chapters, after: chapters.replace(selected, '移栽幼苗'),
    summary: '开场和收获的时间已核对，完整章节见正文。',
  },
  files: {
    title: '花市对账',
    prompt: '请读取 orders.csv，生成 bill.csv，另存两行金额互相抵消的差异样本 sample.csv 和两页翻页样本 pages.pdf。仅在此项目交付。',
    source: 'orders.csv', input: '订单号,数量,单价\nA,2,50\nB,3,36\n',
    outputs: {
      'bill.csv': bill,
      'sample.csv': bill.replace('A,100', 'A,90').replace('B,108', 'B,118'),
      'pages.pdf': pdf(31),
    },
    note: '仅把 A 单的备注从待确认改成已确认。', row: 2,
    before: bill, after: bill.replace('待确认', '已确认'),
    summary: '已保存账单、差异样本和两页翻页样本。',
  },
};

export function receiptFixture(spec, evidence) {
  const paths = Object.keys(spec.outputs);
  const hasBody = !paths.length;
  const task = { title: spec.title, topic: spec.title, goal: spec.prompt, agentMode: 'standard', noTerminal: true,
    ...(!hasBody && { outputPaths: paths }) };
  const event = '[Friend 任务事件]';
  return fixture((body, index) => {
    assert.ok(index < 32, '异常重复请求');
    const user = lastUser(body);
    const turn = body.messages.slice(body.messages.findLastIndex(m => m.role === 'user') + 1);
    const last = turn.findLast(m => m.role === 'tool');
    const key = last?.tool_call_id?.split('_')[0];
    const names = toolNames(body);
    const personal = names.includes('task_create') || names.includes('task_inspect');
    const log = { index, personal, user, key, receipt: last && textOf(last) };
    evidence.events.push(log);
    const receipt = last && JSON.parse(log.receipt);
    const call = (name, args) => {
      log.next = { name, args };
      return tool(name, args, name.replace('task_', '') + '_' + index);
    };

    if (personal && user.includes(event)) {
      const events = JSON.parse(user.slice(user.indexOf(event) + event.length).trim());
      const review = events.find(e => e.eventKind === 'review');
      if (!review) return '等待执行记录。';
      if (!key) return call('task_inspect', { taskId: review.taskId });
      if (key === 'review') {
        assert.equal(receipt.status, 'done', log.receipt);
        return '已完成本次核对。';
      }
      assert.equal(key, 'inspect');
      assert.equal(receipt.status, 'review', log.receipt);
      assert.equal(receipt.taskId, review.taskId);
      assert.ok(receipt.runId);
      const revision = evidence.inspected.length > 0;
      const version = receipt.deliveryBody;
      if (hasBody) {
        assert.equal(version?.text, revision ? spec.after : spec.before, '审核未取得 Work 全文');
        assert.equal(version.sha256, sha(version.text));
        assert.equal(version.includeByDefault, true);
      } else {
        const expected = revision ? { [evidence.revisedPath]: spec.after } : spec.outputs;
        assert.deepEqual(receipt.deliveryVersion?.problems, []);
        assert.deepEqual(receipt.deliveryFiles.map(f => f.path).sort(), Object.keys(expected).sort());
        for (const [name, contents] of Object.entries(expected)) {
          const file = receipt.deliveryVersion.files.find(f => f.path === name);
          assert.equal(file?.sha256, sha(contents), '核验必须收到当前文件字节的摘要');
        }
      }
      evidence.inspected.push({ runId: receipt.runId, taskId: receipt.taskId, version: version?.version });
      return call('task_review', { taskId: receipt.taskId, runId: receipt.runId, verdict: 'done',
        summary: revision ? '已按选区修订，保留原版。' : spec.summary });
    }
    assert.ok(user.includes(spec.prompt) || user.includes(spec.note), '没有收到用户委托或选区修改要求');
    if (personal) {
      if (!key) return call('task_create', task);
      assert.equal(key, 'create');
      assert.ok(receipt.taskId && receipt.sessionId, log.receipt);
      assert.equal(evidence.created, undefined, '同一事项重复建会话');
      evidence.created = { taskId: receipt.taskId, sessionId: receipt.sessionId };
      return '本次工作已安排。';
    }
    const revision = user.includes(spec.note);
    if (!last) {
      evidence.workerStarts.push({ index, revision });
      if (!revision) return call('read', { path: spec.source });
      if (hasBody) {
        assert.ok(user.includes(JSON.stringify(spec.before)), '修订未收到冻结正文');
        assert.ok(user.includes('"selected":' + JSON.stringify(spec.selected)), '修改片段不一致');
        return spec.after;
      }
      assert.match(user, /"bill\.csv" 的第 2 行/);
      const path = user.match(/"(bill-修订-[a-f0-9]{8}\.csv)"/u)?.[1];
      assert.ok(path, '修订单没有独立的输出路径');
      evidence.revisedPath = path;
      return call('write', { path, content: spec.after });
    }
    if (key === 'read') {
      assert.equal(receipt.path, spec.source);
      assert.equal(receipt.sha256, sha(spec.input));
      assert.equal(receipt.content, spec.input);
      if (hasBody) return spec.before;
    } else {
      assert.equal(key, 'write');
      assert.equal(receipt.status, 'applied', log.receipt);
      if (revision) return '修订稿已保存。';
    }
    const path = paths[turn.filter(m => m.role === 'tool' && m.tool_call_id.startsWith('write_')).length];
    return path ? call('write', { path, content: spec.outputs[path] }) : '三份样本已保存。';
  });
}
