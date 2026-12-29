import { createContext, useContext, type ReactNode } from 'react';
import type { MarkdownBlock } from './markdown-blocks';

type Table = Extract<MarkdownBlock, {kind: 'table'}>;
export const MarkdownTableContext = createContext<((table: Table, children: ReactNode) => ReactNode) | undefined>(undefined);

export function MarkdownTable({ table, children }: {table: Table; children: ReactNode}) {
  const wrap = useContext(MarkdownTableContext);
  return wrap ? wrap(table, children) : children;
}
