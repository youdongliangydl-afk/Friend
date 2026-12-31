import type { Message, Session } from '../shared';

const receiptTools = new Set(['spawn_agent', 'wait_agent', 'stop_agent', 'send_message']);
const sessionStatuses = new Set<string>(['idle', 'starting', 'running', 'waiting', 'interrupted', 'failed']);

export interface DelegatedReceipt {
  session: Session;
  message: Message;
  status?: Session['status'];
  summary?: string;
  summaryMessageId?: string;
  truncated?: boolean;
  batch?: boolean;
  worktree?: string;
}

interface ResultReceipt {
  id: string;
  status?: Session['status'];
  summary?: string;
  truncated: boolean;
}

function readResult(message: Message): Record<string, unknown> | undefined {
  try {
    const result: unknown = JSON.parse(message.text);
    if (result && typeof result === 'object' && !Array.isArray(result))
      return result as Record<string, unknown>;
  } catch {
    /* Incomplete tool output is not a receipt. */
  }
}

function asReceipt(value: unknown): ResultReceipt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result = value as Record<string, unknown>;
  if (typeof result.id !== 'string' || !result.id) return undefined;
  const status =
    typeof result.status === 'string' && sessionStatuses.has(result.status)
      ? (result.status as Session['status'])
      : undefined;
  const summary = typeof result.summary === 'string' && result.summary.trim() ? result.summary : undefined;
  return { id: result.id, status, summary, truncated: result.truncated === true };
}

function directChild(
  id: string,
  parentId: string,
  sessions: Map<string, Session>,
  parentWorkspace?: string,
): Session | undefined {
  const child = sessions.get(id);
  if (
    !child ||
    child.archived ||
    child.kind !== 'chat' ||
    child.taskId ||
    child.parentId !== parentId ||
    (parentWorkspace !== undefined && child.workspace !== parentWorkspace &&
      !(child.isChild && child.delegationWorktreeName))
  )
    return;
  return child;
}

/** Keep one display card per verified child. Preserve the last real returned summary even if a later status-only receipt has no summary. */
export function delegatedReceipts(
  messages: Message[],
  parentId: string,
  sessions: Session[],
): DelegatedReceipt[] {
  const cards = new Map<string, DelegatedReceipt>();
  const byId = new Map(sessions.map((session) => [session.id, session]));
  // Single receipts keep the legacy lookup. Batch collection needs the parent to verify its project.
  const workspace = byId.get(parentId)?.workspace;
  for (const message of messages) {
    if (
      message.role !== 'tool' ||
      message.running ||
      message.error ||
      message.priorWorkspace ||
      (message.tool !== 'list_agents' && !receiptTools.has(message.tool || ''))
    )
      continue;
    const result = readResult(message);
    // Readback and following pages must not replace a delivery card with a
    // suffix or make a previously truncated answer look complete.
    if (!result || result.readOnly === true) continue;
    const tool = message.tool || '';
    if (tool === 'list_agents') {
      if (!workspace || !Array.isArray(result.readyIds) || !Array.isArray(result.receipts)) continue;
      const ready = new Set(result.readyIds.filter((id): id is string => typeof id === 'string'));
      for (const value of result.receipts) {
        const receipt = asReceipt(value);
        const child = receipt && directChild(receipt.id, parentId, byId, workspace);
        if (
          !receipt ||
          !child ||
          !ready.has(receipt.id) ||
          !receipt.status ||
          !['idle', 'failed', 'interrupted'].includes(receipt.status) ||
          (value as Record<string, unknown>).active === true ||
          (!receipt.summary && receipt.status !== 'failed' && receipt.status !== 'interrupted') ||
          receipt.truncated
        )
          continue;
        update(cards, child, message, receipt, true);
      }
    } else if (receiptTools.has(tool)) {
      const receipt = asReceipt(result);
      const child = receipt && directChild(receipt.id, parentId, byId, workspace);
      if (!receipt || !child) continue;
      update(cards, child, message, receipt, false);
    }
  }
  for (const card of cards.values()) {
    const { session } = card;
    if (session.isChild && workspace && session.workspace !== workspace && session.delegationWorktreeName)
      card.worktree = session.delegationWorktreeName;
  }
  return [...cards.values()];
}

function update(
  cards: Map<string, DelegatedReceipt>,
  session: Session,
  message: Message,
  receipt: ResultReceipt,
  batch: boolean,
) {
  const previous = cards.get(session.id);
  const summary = receipt.summary ?? previous?.summary;
  const summaryMessageId = receipt.summary ? message.id : previous?.summaryMessageId;
  const truncated = receipt.summary ? receipt.truncated : (previous?.truncated ?? receipt.truncated);
  cards.set(session.id, {
    session,
    message,
    status: receipt.status,
    summary,
    summaryMessageId,
    ...(truncated && { truncated: true }),
    ...((receipt.summary ? batch : (previous?.batch ?? batch)) && { batch: true }),
  });
}
