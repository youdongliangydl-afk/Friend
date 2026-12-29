import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { parseMarkdownBlocks, type MarkdownBlock } from '../../renderer/markdown-blocks';
import { splitMarkdownFences } from '../../renderer/markdown-code';
import type { Message } from '../shared';
import { ResultsTable } from './ResultsTable';
import { fingerprint } from './work-tab-order';

type Table = Extract<MarkdownBlock, { kind: 'table' }>;
export type OpenTable = (selection: {tab:'table'; messageId:string; tableKey:string}) => void;

function rowsOf(table: Table) {
  return [table.header, ...table.rows].map((cells, i) => ({ cells, row: i + 1 }));
}

export const tableKey = (table: Table) => fingerprint(JSON.stringify([table.header, table.rows]));

// Index only the tables in the same visible message. No personal snapshots,
// filesystem paths or arbitrary text are serialized into the workbench deck.
export function messageTable(message: Message | undefined, key?: string) {
  if (!message || !key || message.personalDelivery || message.running ||
      (message.role !== 'assistant' && message.role !== 'user')) return;
  function find(blocks: MarkdownBlock[]): Table | undefined {
    for (const block of blocks) {
      if (block.kind === 'table' && tableKey(block) === key) return block;
      if (block.kind === 'quote') {
        const table = find(block.blocks);
        if (table) return table;
      }
    }
  }
  for (const section of splitMarkdownFences(message.text)) {
    if (section.kind !== 'markdown') continue;
    const result = find(parseMarkdownBlocks(section.text));
    if (result) return result;
  }
}

export function WorkTable({ message, id, back }: { message?: Message; id?: string; back?: () => void }) {
  const rows = useMemo(() => {
    const table = messageTable(message, id);
    if (table) return rowsOf(table);
  }, [message, id]);
  return <section className="rt-work">
    <header><strong>对话表格</strong>{back && <button type="button" onClick={back}>回到对话</button>}</header>
    {rows ? <ResultsTable name="对话表格" rows={rows} heading /> :
      <p role="status">原消息中的表格暂不可用，请从对话重新打开。</p>}
  </section>;
}

export function ChatTable({ table, open, children }: {table: Table; open?: OpenTable; children: ReactNode}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, expand] = useState(false);
  const [copy, setCopy] = useState('');
  const rows = useMemo(() => rowsOf(table), [table]);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node || !expanded) return;
    node.showModal();
    return () => node.close();
  }, [expanded]);
  const read = (trigger: HTMLElement) => {
    const messageId = trigger.closest<HTMLElement>('.pi-message[data-message-id]')?.dataset.messageId;
    if (open && messageId) open({tab:'table', messageId, tableKey:tableKey(table)});
    else expand(true);
  };
  async function copyCells() {
    try {
      await navigator.clipboard.writeText(rows.map(row => row.cells.join('\t')).join('\n'));
      setCopy('已复制');
    } catch { setCopy('复制失败'); }
  }
  return <section className="rt-chat">
    <header>
      <small>共 {table.rows.length} 行</small>
      <span role="status">{copy}</span>
      <button type="button" title="复制表格" aria-label="复制表格" onClick={copyCells} onBlur={() => setCopy('')}>
        <Icon name="copy" size={15} />
      </button>
      <button type="button" title="放大表格" aria-label="放大表格" onClick={e => read(e.currentTarget)}>
        <Icon name="workbench" size={16} />
      </button>
    </header>
    {children}
    <footer><button type="button" onClick={e => read(e.currentTarget)}>
      {open ? '在工作台查看' : '展开查看'} <Icon name="forward" size={13} />
    </button></footer>
    {expanded && <dialog ref={dialog} className="rt-work" aria-label="对话表格"
      onKeyDown={e => e.stopPropagation()} onCancel={e => { e.preventDefault(); expand(false); }}>
      <header><strong>对话表格</strong><button type="button" aria-label="关闭表格" onClick={() => expand(false)}>×</button></header>
      <ResultsTable rows={rows} name="对话表格" heading />
    </dialog>}
  </section>;
}
