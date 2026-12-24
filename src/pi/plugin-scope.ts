import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isSkillName } from '../core/skills';
import { isMcpName } from '../mcp/types';
import type { PiResources } from './resources';
import type { Action, Session } from './shared';

type PluginAction = Extract<Action, { type: 'assistantPlugin' }>;
type Policy = NonNullable<Session['assistantPluginPolicy']>;
type Scope = 'assistant' | 'managed' | 'ordinary';

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function resourceSignature(resources: PiResources): string {
  return hash({
    skills: [...(resources.skills ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    servers: [...(resources.mcpServers ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
  });
}

function fingerprint(resources: PiResources, kind: PluginAction['kind'], name: string) {
  if (kind === 'skill') return resources.skills?.find((skill) => skill.name === name)?.sha256;
  const server = resources.mcpServers?.find((server) => server.name === name && server.source === 'global');
  return server && hash(server);
}

/** Authorizations are bound to the installed resource revision and stored only in the host catalog. */
export class AssistantPlugins {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_plugins(
      owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
      fingerprint TEXT NOT NULL, PRIMARY KEY(owner,kind,name)
    ) STRICT`);
  }
  policy(owner: string, resources: PiResources): Policy {
    const skills: Record<string, boolean> = Object.create(null);
    const servers: Record<string, boolean> = Object.create(null);
    for (const row of this.db
      .prepare('SELECT kind,name,enabled,fingerprint FROM assistant_plugins WHERE owner=?')
      .all(owner)) {
      const kind = row.kind === 'skill' ? 'skill' : 'mcp';
      const name = String(row.name);
      const current = fingerprint(resources, kind, name);
      if (!current || (row.enabled === 1 && current !== row.fingerprint)) continue;
      (kind === 'skill' ? skills : servers)[name] = row.enabled === 1;
    }
    return { skills, servers };
  }
  set(owner: string, action: PluginAction, resources: PiResources) {
    const { kind, name, enabled } = action;
    if (kind !== 'skill' && kind !== 'mcp') throw Error('插件类型无效');
    if (!(kind === 'skill' ? isSkillName(name) : isMcpName(name))) throw Error('插件名称无效');
    if (enabled !== null && typeof enabled !== 'boolean') throw Error('插件设置无效');
    const revision = fingerprint(resources, kind, name);
    if (!revision && enabled !== null) throw Error('插件尚未安装或当前不可用，请在管理页面检查。');
    if (enabled === null) {
      this.db
        .prepare('DELETE FROM assistant_plugins WHERE owner=? AND kind=? AND name=?')
        .run(owner, kind, name);
    } else {
      this.db
        .prepare('INSERT OR REPLACE INTO assistant_plugins VALUES(?,?,?,?,?)')
        .run(owner, kind, name, Number(enabled), revision!);
    }
  }
  retain(owner?: string) {
    this.db.prepare('DELETE FROM assistant_plugins WHERE owner IS NOT ?').run(owner ?? null);
  }
  /** Forget obsolete grants after an explicit global resource configuration change. */
  prune(owner: string, resources: PiResources) {
    for (const row of this.db
      .prepare('SELECT kind,name,fingerprint,enabled FROM assistant_plugins WHERE owner=?')
      .all(owner)) {
      const kind = row.kind === 'skill' ? 'skill' : 'mcp';
      const current = fingerprint(resources, kind, String(row.name));
      if (!current || (row.enabled === 1 && current !== row.fingerprint)) {
        this.db
          .prepare('DELETE FROM assistant_plugins WHERE owner=? AND kind=? AND name=?')
          .run(owner, kind, String(row.name));
      }
    }
  }
}

export function scopedResources(resources: PiResources, scope: Scope, policy?: Policy): PiResources {
  if (scope === 'ordinary') return resources;
  const include = (choices: Record<string, boolean> | undefined, name: string) =>
    choices && Object.hasOwn(choices, name) ? choices[name] : scope === 'managed';
  const skills = resources.skills?.filter((skill) => include(policy?.skills, skill.name));
  const mcpServers = resources.mcpServers?.filter(
    (server) => server.source === 'global' && include(policy?.servers, server.name),
  );
  return { ...(skills?.length && { skills }), ...(mcpServers?.length && { mcpServers }) };
}
