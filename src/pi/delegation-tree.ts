import { delegationWorkspace } from './delegation-worktree';
import { fullToolMode } from './mode-types';
import { active, type StoredSession } from './catalog';
import type { PiHost } from './host';

export interface DelegationScope {
  root: StoredSession;
  depth: number;
}

export class DelegationTree {
  constructor(private readonly host: PiHost) {}

  // Only an OPEN delegation edge confers membership. A fork starts a separate tree.
  // Pi registers tools and plugins just before admitting the first child input.
  resolve(id: string, beforeStart = false): DelegationScope | undefined {
    const { sessions, db } = this.host.catalog;
    const find = db.prepare('SELECT owner, status FROM pi_delegations WHERE child=?');
    let node = sessions.get(id);
    for (let depth = 0; node && depth <= 3; depth++) {
      if (
        node.archived ||
        !fullToolMode(node.agentMode) ||
        (node.workMode === 'plan' && !(beforeStart && !depth)) ||
        this.host.stopping(node.id)
      )
        return;
      const edge = find.get(node.id);
      if (!edge) {
        if (node.kind === 'chat' || node.kind === 'task') return { root: node, depth };
        return;
      }
      if (
        edge.status !== null ||
        node.kind !== 'chat' ||
        node.taskId ||
        !node.parentId ||
        edge.owner !== node.parentId ||
        (!active(node) && !(beforeStart && !depth && node.status === 'idle'))
      )
        return;
      const parent: StoredSession | undefined = sessions.get(node.parentId);
      if (!parent || !delegationWorkspace(parent, node)) return;
      node = parent;
    }
  }

  maySpawn(scope: DelegationScope) {
    const depth = this.host.config.get().desktop?.childDepth;
    return scope.depth < (depth === 2 || depth === 3 ? depth : 1);
  }

  private readonly preparing = new Map<string, number>();

  // Reserve a slot while Git is checking out the child outside SQLite.
  reserve(rootId: string) {
    this.assertCapacity(rootId);
    this.preparing.set(rootId, (this.preparing.get(rootId) ?? 0) + 1);
    return () => {
      const count = this.preparing.get(rootId)! - 1;
      if (count) this.preparing.set(rootId, count);
      else this.preparing.delete(rootId);
    };
  }

  // Count even a draining grandchild after its immediate parent has settled.
  assertCapacity(rootId: string) {
    const limit = this.host.config.get().desktop?.childLimit;
    if (!limit) return;
    const row = this.host.catalog.db
      .prepare(
        `
      WITH RECURSIVE branch(id) AS (
        VALUES (?) UNION SELECT d.child FROM pi_delegations d JOIN branch b ON d.owner=b.id
      )
      SELECT count(*) AS n FROM pi_delegations d JOIN branch b ON d.owner=b.id WHERE d.status IS NULL
    `,
      )
      .get(rootId)!;
    if (Number(row.n) + (this.preparing.get(rootId) ?? 0) >= limit) {
      throw Error('当前任务树已达子 Agent 并发上限 ' + limit + '，请先等待现有子任务完成再派发。');
    }
  }

  // Lifecycle operations must still work while the tree is stopping or archived.
  descendants(id: string): StoredSession[] {
    const { sessions, db } = this.host.catalog;
    const children = db.prepare('SELECT child FROM pi_delegations WHERE owner=? AND status IS NULL');
    const result: StoredSession[] = [];
    const visited = new Set([id]);
    for (const owner of visited) {
      for (const row of children.all(owner)) {
        const child = sessions.get(String(row.child));
        if (
          !child ||
          visited.has(child.id) ||
          child.parentId !== owner ||
          child.kind !== 'chat' ||
          child.taskId
        )
          continue;
        visited.add(child.id);
        result.push(child);
      }
    }
    return result;
  }
}
