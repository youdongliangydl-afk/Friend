import { verifyFrozenWorkCheck, workCheckInputSnapshot } from '../tools/project-integration';
import type { Message, Session, View } from './shared';
import type { WorkCheckRequest, WorkCheckResult, WorkCheckResults, WorkTestReceipt } from './work-check-contract';
import { trustedWorkTest, workCheckPath } from './work-check-evidence';

type Snapshot = Awaited<ReturnType<typeof workCheckInputSnapshot>>;
type InspectOptions = {
  messageIds?: readonly string[];
  targetPath?: string;
  frozen?: boolean;
  authorize?: (path: string) => boolean;
  current?: () => boolean;
  signal?: AbortSignal;
};
const missing: WorkCheckResult = { status: 'unconfirmed' };
const isRun = (row: Message) => row.role === 'tool' && row.tool === 'run_tests' && !row.priorWorkspace;
const validId = (id: unknown): id is string => typeof id === 'string' &&
  id.length > 0 && id.length <= 220 && /^[a-zA-Z0-9:_-]+$/u.test(id);

function outcomes(message: Message, receipt: WorkTestReceipt, status: WorkCheckResult['status']): WorkCheckResult {
  return {
    status, at: message.at, recorded: receipt.status,
    ...(status !== 'unconfirmed' && receipt.target?.measurement && { measurement: receipt.target.measurement }),
  };
}

function scopeOf(receipt: WorkTestReceipt) {
  const target = receipt.target;
  const measurement = target?.measurement;
  return JSON.stringify([target?.path, measurement?.width, measurement?.height, measurement?.expected]);
}

function statusForVersion(rows: readonly Message[], row: Message, receipt: WorkTestReceipt,
  read: (row: Message) => WorkTestReceipt | undefined): WorkCheckResult['status'] {
  const scope = scopeOf(receipt);
  const selected = rows.indexOf(row);
  for (let i = rows.length - 1; i > selected; i--) {
    const newer = rows[i];
    if (newer.testManifestHash && newer.testManifestHash !== receipt.manifestHash) continue;
    const observed = read(newer);
    if (!observed?.metadata) return 'unconfirmed';
    if (observed.identity !== receipt.identity || observed.version !== receipt.version ||
        observed.manifestHash !== receipt.manifestHash) continue;
    if (scopeOf(observed) !== scope) {
      // A generic run cannot disprove the older scope, but a failed run on
      // this exact version cannot leave the project's generic result green.
      if ((!observed.target || !receipt.target) && observed.status !== receipt.status) return 'unconfirmed';
      continue;
    }
    if (observed.status !== receipt.status ||
        observed.target?.measurement?.actual.value !== receipt.target?.measurement?.actual.value) return 'unconfirmed';
    break;
  }
  return receipt.status === 'passed' ? 'current' : 'failed';
}

async function inspect(workspace: string, messages: readonly Message[], options: InspectOptions,
  reusable?: (snapshot: Snapshot | undefined) => Snapshot | undefined): Promise<WorkCheckResults> {
  const rows = messages.filter(isRun);
  const ids = options.messageIds ?? rows.slice(-20).map(row => row.id);
  const denied = Object.fromEntries(ids.map(id => [id, missing]));
  const frozen = options.frozen || options.authorize !== undefined;
  const current = () => !options.signal?.aborted && options.current?.() !== false;
  if (!ids.length || ids.length > 20 || !current() || (frozen && (ids.length !== 1 || !options.authorize)) ||
      (options.targetPath !== undefined && !workCheckPath(options.targetPath))) return denied;
  const parsed = new Map<Message, WorkTestReceipt | undefined>();
  const read = (row: Message) => {
    if (!parsed.has(row)) parsed.set(row, trustedWorkTest(row));
    return parsed.get(row);
  };
  const selected = ids.flatMap(id => {
    const matches = rows.filter(row => row.id === id);
    if (matches.length !== 1) return [];
    const [row] = matches;
    const receipt = read(row);
    if (!receipt?.metadata || (options.targetPath !== undefined && options.targetPath !== receipt.target?.path)) return [];
    return [{ row, receipt }];
  });
  if (!selected.length) return denied;
  const signal = AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(3200)]);
  if (frozen) {
    const [{ row, receipt }] = selected;
    try {
      const observed = await verifyFrozenWorkCheck(workspace, {
        identity: receipt.identity, inputPaths: receipt.inputPaths, metadata: receipt.metadata!,
        targetPath: options.targetPath, current, authorize: options.authorize!,
      }, signal);
      if (!current()) return denied;
      const status = observed === 'current' ? statusForVersion(rows, row, receipt, read) : observed;
      return { [row.id]: outcomes(row, receipt, status) };
    } catch {
      return denied;
    }
  }
  const selectedScope = selected.at(-1)!.receipt;
  const scope = {
    identity: selectedScope.identity,
    current,
  };
  let snapshot: Snapshot;
  try {
    const previous = reusable?.(undefined);
    snapshot = previous && previous.identity === scope.identity && await previous.verify(signal, scope)
      ? previous : await workCheckInputSnapshot(workspace, scope, signal);
    if (!current()) return denied;
    reusable?.(snapshot);
  } catch {
    return denied;
  }
  for (const { row, receipt } of selected) {
    if (snapshot.identity !== receipt.identity || snapshot.manifestHash !== receipt.manifestHash) {
      denied[row.id] = outcomes(row, receipt, 'unconfirmed');
    } else if (snapshot.version !== receipt.version) {
      denied[row.id] = outcomes(row, receipt, 'stale');
    } else {
      denied[row.id] = outcomes(row, receipt, statusForVersion(rows, row, receipt, read));
    }
  }
  return current() ? denied : Object.fromEntries(ids.map(id => [id, missing]));
}

/** Host-only lookup. Passing a per-input authority automatically restricts
 * the check to one immutable receipt and its frozen scope. */
export async function inspectWorkChecks(workspace: string, messages: readonly Message[],
  options: InspectOptions = {}): Promise<WorkCheckResults> {
  return inspect(workspace, messages, options);
}

function parseRequest(raw: unknown): WorkCheckRequest {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 2) {
    const { sessionId, messageIds } = raw as WorkCheckRequest;
    if (validId(sessionId) && Array.isArray(messageIds) && messageIds.length &&
        messageIds.length <= 20 && messageIds.every(validId) && new Set(messageIds).size === messageIds.length)
      return { sessionId, messageIds };
  }
  throw Error('请选择本会话的检查记录。');
}

function ordinary(session: Session | undefined): session is Session {
  return !!session && session.kind === 'chat' && session.temporary === false && !session.archived &&
    !session.isChild && !session.privateAssignmentHistory && !session.taskId && !session.projectDiagnosis &&
    !session.detachedAssignment && !session.managed && !session.takeover && !session.delegationRoot;
}

/** Work renderer lookup. Only accept record references, no arbitrary paths,
 * raw evidence, process commands or Personal scopes from the renderer. */
export class WorkCheckService {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly inflight = new Map<string, Promise<WorkCheckResults>>();

  constructor(private readonly lookup: (id: string) => Session | undefined,
    private readonly view: (id: string) => View) {}

  handle(raw: unknown): Promise<WorkCheckResults> {
    const { sessionId, messageIds } = parseRequest(raw);
    const key = JSON.stringify([sessionId, [...messageIds].sort()]);
    const pending = this.inflight.get(key);
    if (pending) return pending;
    if (this.inflight.size >= 6)
      return Promise.resolve(Object.fromEntries(messageIds.map(id => [id, missing])));
    const promise = this.read(sessionId, messageIds).finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  private async read(sessionId: string, messageIds: readonly string[]) {
    const absent = Object.fromEntries(messageIds.map(id => [id, missing]));
    try {
      const session = this.lookup(sessionId);
      if (!ordinary(session)) return absent;
      const { workspace } = session;
      const rows = this.view(sessionId).messages;
      const fingerprint = (messages: Message[]) => messages.filter(isRun).slice(-20).map(row =>
        [row.id, row.at, row.outcome, row.running, row.testManifestHash, row.workTestReceipt?.identity,
          row.workTestReceipt?.version, row.workTestReceipt?.metadata, row.workTestReceipt?.status, row.workTestReceipt?.target]);
      const initial = JSON.stringify(fingerprint(rows));
      const snapshot = (value: Snapshot | undefined) => {
        const previous = this.snapshots.get(workspace);
        if (value) {
          this.snapshots.delete(workspace);
          this.snapshots.set(workspace, value);
          if (this.snapshots.size > 2) this.snapshots.delete(this.snapshots.keys().next().value!);
        }
        return previous;
      };
      const result = await inspect(workspace, rows, { messageIds }, snapshot);
      const fresh = this.lookup(sessionId);
      if (!ordinary(fresh) || fresh.workspace !== workspace ||
          JSON.stringify(fingerprint(this.view(sessionId).messages)) !== initial) return absent;
      return result;
    } catch {
      return absent;
    }
  }
}
