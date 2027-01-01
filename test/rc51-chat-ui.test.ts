import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Message, Pending, Session, Settings, View } from '../src/pi/shared';
import type { MatterGroup } from '../src/pi/renderer/assistant-desk';
import { listenForChatDrops, personalMentions } from '../src/pi/renderer/chat-input';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { Conversation, PendingRequests } = await import('../src/pi/renderer/Conversation');
const { Composer } = await import('../src/pi/renderer/Composer').finally(() => styles.deregister());

const act = async () => ({});
const noop = () => {};
const session: Session = {
  id: 'owner', kind: 'assistant', workspace: '/workspace', title: '主助理', created: 1, updated: 2,
  model: 'test', permission: 'ask', pinned: false, archived: false, status: 'idle',
};
const settings: Settings = {
  profiles: [{ id: 'profile', model: 'test', baseUrl: '', locked: false, active: true }],
  defaultMode: 'steer', permission: 'ask', webProvider: '', webConfigured: false,
};
const view = (patch: Partial<View> = {}): View => ({
  session, messages: [], delta: '', queue: [], pending: [], tools: [], ...patch,
});

test('Personal keeps typed text and materials in a single bubble, with only the original reference', () => {
  const original: Message = {
    id: 'q', at: 1, role: 'user', text: '**仅看标题**，先别继续。',
    taskReference: { kind: 'matter', id: 'old', title: '已撤销的旧名称', count: 2 },
    materials: [{ name: '清单.csv', text: '名称,数量' }],
  };
  const browsing: string[] = [];
  const html = renderToStaticMarkup(createElement(Conversation, {
    act, onQuote: noop, onOpenFile: noop, onOpenUrl: noop, personalMainChat: true,
    view: view({ messages: [
      original,
      { id: 't', role: 'tool', at: 2, tool: 'task_inspect', text: '不可展示的调度日志' },
      { id: 'a', role: 'assistant', at: 3, agentName: '内部代号', text: '标题是名称和数量。' },
    ] }),
    renderReference: ref => {
      browsing.push(ref.id);
      return createElement('button', { className: 'pi-quoted-task' }, '暂时无法查看这件事');
    },
    renderRelated: () => '旧版分工树',
  }));
  assert.deepEqual(browsing, ['old']);
  assert.equal(html.match(/data-message-id="q"/g)?.length, 1);
  assert.match(html, /暂时无法查看这件事.*pi-sent-chip.*清单\.csv.*\*\*仅看标题\*\*，先别继续。/su);
  assert.match(html, /标题是名称和数量/);
  assert.doesNotMatch(html, /旧版分工树|已撤销的旧名称|不可展示的调度日志|pi-execution-trace|内部代号|is-formatted/);
});

test('ordinary Work preserves its execution trace and normal formatting', () => {
  const html = renderToStaticMarkup(createElement(Conversation, {
    act, onQuote: noop, onOpenFile: noop, onOpenUrl: noop, personalMainChat: false,
    view: view({ session: { ...session, id: 'work', kind: 'chat' }, messages: [
      { id: 'q', role: 'user', at: 1, text: '**待核对**' },
      { id: 't', role: 'tool', at: 2, tool: 'read', text: '正常项目内容' },
    ] }),
  }));
  assert.match(html, /pi-execution-trace/);
  assert.match(html, /is-formatted/);
});

test('running U01 always permits stopping and only offers send with text or attachments', () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  // useSuggestions reads document.hidden during its initial render.
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: true } });
  try {
    for (const defaultMode of ['steer', 'followUp'] as const) {
      for (const [draft, attachments, action] of [
        ['', [], 'stop'], ['　 ', [], 'stop'], ['只想问一句', [], 'send'],
        ['', ['/inbox/表格.csv'], 'send'], ['请看表头', ['/inbox/表格.csv'], 'send'],
      ] as const) {
        const html = renderToStaticMarkup(createElement(Composer, {
          view: view({ session: { ...session, status: 'running' }, hidePersonalActivity: true }),
          act, settings: { ...settings, defaultMode }, personalMain: true, draft, attachments: [...attachments],
          taskReference: { id: 'matter:other', title: '正在写的事项', following: true, matter: true, meta: '4 个任务' },
          setDraft: noop, setAttachments: noop, onSettings: noop, onQuoteChange: noop,
          focusVersion: 0, onSend: async () => {},
        }));
        assert.equal(html.match(/class="pi-stop-button"/g)?.length, 1);
        assert.equal(html.match(/class="pi-send-button"/g)?.length ?? 0, action === 'send' ? 1 : 0);
        assert.ok(html.includes('class="pi-' + action + '-button"'));
        assert.doesNotMatch(html, /class="pi-(?:send|stop)-button"[^>]*disabled|<textarea[^>]*disabled/);
        assert.match(html, /正在写的事项/);
        assert.doesNotMatch(html, /aria-label="默认项目"|选择项目文件夹|pi-assignment-project/);
        assert.doesNotMatch(html, /退出详情|4 个任务|委派项目/);
        if (attachments.length) assert.match(html, /移除 表格.csv/);
      }
    }
  } finally {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('Personal @ matches only public matter labels and returns the exact id, even for duplicates', () => {
  const groups: MatterGroup[] = ['alpha', 'beta'].map((id, i) => ({
    id, key: 'matter:' + id, title: '同名事项', hint: '第 ' + (i + 1) + ' 项', updated: i,
    tasks: [{ title: '内部会话', files: [{ path: 'hidden.csv' }] } as MatterGroup['tasks'][number]],
  }));
  groups.push({ ...groups[0], id: 'unscoped', key: 'task:unscoped' });
  assert.deepEqual(personalMentions(groups, '').map(row => row.value), ['matter:alpha', 'matter:beta']);
  assert.equal(personalMentions(groups, '同名 ２')[0]?.value, 'matter:beta');
  assert.deepEqual(personalMentions(groups, '内部会话'), []);
  assert.deepEqual(personalMentions(groups, 'hidden.csv'), []);
});

test('dropping in the message area passes File handles once, ignores URIs and unregisters on mode switch', () => {
  const shell = Object.assign(new EventTarget(), { ownerDocument: new EventTarget() });
  const accepted: File[][] = [];
  const highlights: boolean[] = [];
  const unmount = listenForChatDrops(shell as unknown as HTMLElement, flag => highlights.push(flag), files => accepted.push(files));
  const file = new File(['sample'], '清单.csv');
  const drag = (type: string, files: File[]) => Object.assign(new Event(type, { cancelable: true }), {
    dataTransfer: { files, types: files.length ? ['Files'] : ['text/uri-list'], dropEffect: '' },
  });
  assert.equal(shell.dispatchEvent(drag('dragover', [])), true);
  assert.equal(shell.dispatchEvent(drag('drop', [])), true);
  const over = drag('dragover', [file]);
  assert.equal(shell.dispatchEvent(over), false);
  assert.equal(over.dataTransfer.dropEffect, 'copy');
  assert.equal(shell.dispatchEvent(drag('drop', [file])), false);
  assert.deepEqual(highlights.slice(-2), [true, false]);
  unmount();
  assert.equal(shell.dispatchEvent(drag('drop', [file])), true);
  assert.deepEqual(accepted, [[file]]);
});

const overwrite: Pending = {
  kind: 'approval', id: 'rev-2', title: '修改文件', tool: 'edit', target: 'report.txt',
  risk: 'write', before: '旧版原文', after: '新版全文', detail: '更新内容',
};
const approval = (request: Pending, model: Session = session) => renderToStaticMarkup(createElement(PendingRequests, {
  act, view: view({ session: model, pending: [request], hidePersonalActivity: true }),
}));

test('Personal shows its own required approval in quiet mode with original scope, before and after', () => {
  const html = approval(overwrite);
  assert.match(html, /data-request-id="rev-2"/);
  for (const word of ['pa-file-review', '取消', '>覆盖原文件<', '覆盖原文件可能无法撤销', 'report.txt', '旧版原文', '新版全文'])
    assert.ok(html.includes(word), word);
  assert.doesNotMatch(html, /始终允许|自动批准/);
  const external = approval({ ...overwrite, tool: 'mcp_call', risk: 'external', before: undefined, after: undefined,
    detail: JSON.stringify({ to: '收件人甲', text: '内容乙', customField: '具体参数' }) });
  assert.match(external, /收件人甲.*内容乙.*具体参数.*取消.*确认本次操作/su);
});

test('Personal item-by-item inventory approval keeps the concrete change without a delivery disclaimer', () => {
  const inventory: Pending = {
    id: 'stock', kind: 'approval', tool: 'mcp_call', risk: 'external',
    title: '调用 MCP write_inventory', target: 'files/write_inventory',
    detail: JSON.stringify({ file: '库存表.csv', sourceVersion: 'inventory-v1',
      csv: '物料,箱数,每箱件数,总件数\n合成库存,18,28,504\n' }, null, 2),
  };
  const html = approval(inventory);
  assert.match(html, /库存表\.csv.*查看操作详情.*inventory-v1.*合成库存,18,28,504.*取消.*确认本次操作/s);
  assert.doesNotMatch(html, /提交后可能无法撤回|送达以回执为准|approval-consequence/);
  const update = approval({ ...inventory, consequence: '覆盖库存表中 18 箱的登记记录' });
  assert.equal(update.match(/覆盖库存表中 18 箱的登记记录/g)?.length, 1);
  assert.equal(update.match(/<button /g)?.length, 2);
});

test('Personal MCP approvals retain recipients, amounts and critical effects exactly once', () => {
  const message: Pending = {
    id: 'message', kind: 'approval', tool: 'mcp_call', risk: 'external',
    title: '调用 MCP send_message', target: 'project/send_message',
    detail: JSON.stringify({ to: '收件人甲', text: '内容乙' }),
  };
  const html = approval(message);
  assert.match(html, /发送消息 · 收件人甲.*内容乙.*取消.*确认本次操作/s);
  assert.doesNotMatch(html, /提交后可能无法撤回|送达以回执为准/);
  const payment = approval({ ...message, title: '调用 MCP pay', target: 'payments/pay', critical: true,
    consequence: '划转资金', consequenceTarget: '收款人乙', detail: JSON.stringify({ amount: 504, currency: 'CNY' }) });
  assert.match(payment, /划转资金.*收款人乙.*查看操作详情.*金额.*504.*币种.*CNY.*取消.*确认本次操作/s);
  assert.equal(payment.match(/划转资金/g)?.length, 1);
});

test('managed children remain hidden, ordinary Work approvals keep their own labels and scope', () => {
  assert.equal(approval(overwrite, { ...session, id: 'child', kind: 'task', managed: true }), '');
  const normal = approval(overwrite, { ...session, id: 'work', kind: 'chat' });
  assert.match(normal, /拒绝.*批准本次/su);
  assert.doesNotMatch(normal, /pi-approval-impact|pa-file-review|核对覆盖原文件|确认覆盖/);
});

test('a missing historical report cannot be substituted by an unrelated same-name receipt', () => {
  const html = renderToStaticMarkup(createElement(Conversation, {
    act, onQuote: noop, onOpenFile: noop, onOpenUrl: noop, personalMainChat: true,
    reportReceipts: new Map([['different-id', []]]),
    view: view({ messages: [
      { id: 'old', role: 'assistant', at: 2, text: '旧的内部内容',
        personalDelivery: { id: 'old', delegationId: 'original', at: 2, items: [] } },
      { id: 'current', role: 'assistant', at: 3, text: '新消息' },
    ] }),
  }));
  assert.doesNotMatch(html, /旧的内部内容|data-message-id="old"/);
  assert.match(html, /新消息/);
});
