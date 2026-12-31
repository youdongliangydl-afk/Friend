import { delegationWorkspace } from './delegation-worktree';
import { active, type StoredSession } from './catalog';
import type { AgentCheckpoints } from './agent-checkpoints';
import type { ChildReports } from './child-reports';
import type { PiHost } from './host';
import type { SpawnLedger } from './spawn-ledger';
import { effectDigest as digest } from './tool-effect-contract';
import type { WaitAuthority } from './wait-authority';
import type { WaitLedger, WaitRecord, WaitTarget, WaitFact } from './wait-ledger';
import type { WaitPeek, WaitResultInput, WaitStatus } from './wait-view';

type Source = {
  title: string;
  state: WaitStatus['targets'][number]['state'];
  receipt?: string;
  delivery?: string;
  channel?: string;
  fact?: WaitFact;
  response?: { status: WaitPeek['status']; text: string; entry?: string };
};

const unavailable = () => {
  throw Error('原委派、目录或权限已变化，无法读取该结果。');
};

// Every signal is reconstructed from main-owned facts. A model response or a
// renderer assertion cannot turn an unrelated chat into an eligible receipt.
export class WaitResults {
  private get db() {
    return this.host.catalog.db;
  }
  constructor(
    private readonly host: PiHost,
    private readonly reports: ChildReports,
    private readonly checkpoints: AgentCheckpoints,
    private readonly spawns: SpawnLedger,
    private readonly ledger: WaitLedger,
    private readonly authority: WaitAuthority,
  ) {}

  source(owner: string, t: WaitTarget, withBody = false): Source | undefined {
    const { catalog } = this.host;
    const parent = catalog.sessions.get(owner);
    const s = catalog.sessions.get(t.child);
    if (
      !parent ||
      !s ||
      s.archived ||
      s.kind !== 'chat' ||
      s.taskId ||
      !delegationWorkspace(parent, s) ||
      s.parentId !== owner
    )
      return;
    const cursor = this.checkpoints.current(owner, s.id);
    if (!cursor?.current || cursor.request !== t.request) return;
    const r = this.db
      .prepare(
        `SELECT r.*,a.at,d.status AS delegated,d.entry AS original
      FROM pi_child_receipts r JOIN pi_delegations d ON d.owner=r.owner AND d.child=r.child
      LEFT JOIN pi_wait_arrivals a ON a.request=r.request
      WHERE r.owner=? AND r.child=? AND r.request=? AND r.invalidated=0`,
      )
      .get(owner, s.id, t.request);
    if (!r || r.delegated === 'expired' || !this.reports.receipts.readable(parent, s, t.request)) return;
    const title = s.title;
    if (r.status === null) {
      if (!active(s)) return s.status === 'interrupted' ? { title, state: 'interrupted' } : undefined;
      if (s.status === 'waiting' || this.host.pending(s.id).length)
        return {
          title,
          state: 'pending',
          fact: { ...t, status: 'pending', ref: digest([t.request, 'pending']), at: Date.now() },
        };
      return { title, state: 'running' };
    }
    if (
      active(s) ||
      r.delegated !== r.status ||
      r.original !== r.entry ||
      s.status !== r.status ||
      this.host.pending(s.id).length ||
      catalog.queue(s.id).length ||
      catalog.unresolved(s.id).length ||
      (s.status !== 'idle' && s.status !== 'failed' && s.status !== 'interrupted')
    )
      return;
    const status = s.status;
    const result: Source = {
      title,
      state: r.parent_entry ? 'received' : status === 'idle' ? 'ready' : status,
      ...(r.parent_entry && { receipt: String(r.parent_entry) }),
      ...(r.delivery && { delivery: String(r.delivery), channel: String(r.channel) }),
    };
    if (
      status === 'idle' &&
      (!r.source ||
        !r.origin ||
        !r.entry ||
        !r.result_hash ||
        !cursor.consumed ||
        !catalog.inputBranchMatches(s, t.request))
    )
      return;
    if (withBody) {
      if (status === 'idle') {
        const item = this.host.view(s.id).messages.at(-1);
        if (
          !item ||
          item.entryId !== r.entry ||
          item.role !== 'assistant' ||
          item.error ||
          item.priorWorkspace ||
          !this.reports.receipts.matches(t.request, status, item.entryId, item.text)
        )
          return;
        result.response = { status, text: item.text, entry: item.entryId };
      } else if (
        r.source &&
        r.result_hash &&
        s.error &&
        this.reports.receipts.matches(t.request, status, null, s.error)
      ) {
        result.response = { status, text: s.error };
      }
    }
    if (typeof r.at === 'number')
      result.fact = {
        ...t,
        status,
        at: r.at,
        ref: digest([r.owner, r.child, r.request, r.scope, r.status, r.entry, r.source, r.result_hash]),
      };
    return result;
  }

  private displayed(owner: StoredSession, t: WaitTarget): WaitStatus['targets'][number] | undefined {
    const item = this.source(owner.id, t);
    if (!item) return;
    return { ...t, title: item.title, state: item.state, readable: item.fact?.status === 'idle' };
  }

  private detached(owner: string) {
    return this.spawns.unacknowledged(owner).flatMap((item): WaitStatus[] => {
      const child = this.host.catalog.sessions.get(item.child);
      if (!child || child.parentId !== owner || child.archived) return [];
      const target = { child: item.child, request: item.request };
      const known = item.bound ? this.displayed(this.host.catalog.get(owner), target) : undefined;
      return [
        {
          id: item.id,
          policy: 'spawn',
          state: 'interrupted',
          authorized: false,
          targets: [known ?? { ...target, title: child.title, state: 'interrupted', readable: false }],
        },
      ];
    });
  }

  // No expire(), reconcile(), model, assignment or receipt writes on either getter.
  status(owner: string) {
    const s = this.host.catalog.get(owner);
    if (!this.authority.ordinary(s)) return;
    const seen = new Set<string>();
    const list = this.ledger.records(owner).flatMap((w): WaitStatus[] => {
      const targets = w.targets.flatMap((t) => this.displayed(s, t) ?? []);
      if (!targets.length) return [];
      const group = digest([w.policy, w.targets]);
      if (seen.has(group)) return [];
      seen.add(group);
      const winners = targets.filter((t) => w.ready.includes(t.child));
      const received =
        w.state === 'ready' &&
        winners.length > 0 &&
        winners.length === w.ready.length &&
        winners.every((t) => t.state === 'received');
      // A historical approval stop is terminal. Once the actual target is
      // no longer asking, do not keep an unrelated new user's composer blocked.
      const stillPending = targets.some((t) => t.state === 'pending');
      const state =
        w.state === 'pending' && !stillPending
          ? 'interrupted'
          : received
            ? 'received'
            : w.admission === 'held'
              ? 'held'
              : ['sent', 'claimed'].includes(w.admission)
                ? 'summarizing'
                : w.state;
      const summary = received ? this.authority.summary(s, w) : undefined;
      return [
        {
          id: w.id,
          policy: w.policy,
          state,
          deadline: w.deadline,
          authorized: w.authorized,
          targets,
          ...summary,
        },
      ];
    });
    return list.concat(this.detached(owner));
  }

  peek(input: WaitResultInput): WaitPeek {
    const { id, waitId, child, request, offset = 0 } = input;
    if (
      ![id, waitId, child, request].every((v) => typeof v === 'string' && v.length && v.length <= 512) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !this.authority.ordinary(this.host.catalog.get(id))
    )
      return unavailable();
    const w = this.ledger.get(waitId);
    const valid = w
      ? w.owner === id && w.targets.some((t) => t.child === child && t.request === request)
      : this.spawns
          .unacknowledged(id)
          .some((t) => t.id === waitId && t.child === child && t.request === request && t.bound);
    if (!valid) return unavailable();
    const answer = this.source(id, { child, request }, true)?.response;
    if (!answer || (offset && offset >= answer.text.length)) return unavailable();
    const end = offset + 12000;
    return {
      status: answer.status,
      text: answer.text.slice(offset, end),
      ...(end < answer.text.length && { next: end }),
    };
  }

  // The observed batch, the reserved batch and the actual outgoing payload
  // must all be the same set. Never auto-deliver partial or truncated replies.
  batch(w: WaitRecord, reserved: boolean) {
    const facts = this.ledger.facts(w.id);
    if (
      !w.ready.length ||
      w.ready.length !== (w.policy === 'all' ? w.targets.length : 1) ||
      facts.length !== w.ready.length
    )
      return;
    const results = [];
    let size = 0;
    for (const t of w.targets) {
      // Verify even the assignments omitted from an ANY summary. They
      // must remain original read-only children and never enter the payload.
      if (!this.spawns.verified(w.owner, w.turn, t.child, t.request)) return;
      if (!w.ready.includes(t.child)) continue;
      const r = this.source(w.owner, t, true);
      const snapshot = facts.find((f) => f.child === t.child && f.request === t.request);
      if (
        !snapshot ||
        !r?.fact ||
        snapshot.status !== 'idle' ||
        r.fact.ref !== snapshot.ref ||
        snapshot.at !== r.fact.at ||
        r.receipt ||
        (reserved ? r.channel !== 'report' || r.delivery !== w.delivery : r.delivery) ||
        r.response?.status !== 'idle' ||
        !r.response.entry ||
        !r.response.text.trim() ||
        r.response.text.length > 12000 ||
        (size += r.response.text.length) > 18000
      )
        return;
      results.push({
        id: t.child,
        status: 'idle' as const,
        entryId: r.response.entry,
        summary: r.response.text,
        truncated: false,
      });
    }
    if (results.length === w.ready.length) return results;
  }
}
