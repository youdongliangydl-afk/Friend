import { createHash } from 'node:crypto';
import { validateRecipe, type SkillRecipe } from './work-skill';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isSkillName, type InstalledSkill } from '../core/skills';
import { readSkillPackage } from '../desktop/skill-package';
import { loadMcpServers, writeGlobalMcpConfig } from '../mcp/config';
import { createMcpReview, MAX_MCP_SETTINGS_BYTES } from './mcp-review';
import { McpManager } from '../mcp/manager';
import type { McpServerConfig, McpServerStatus } from '../mcp/types';
import { SkillStore, skillSchema } from '../store/skills';

export interface PiResources {
  skills?: Array<InstalledSkill & { instructions: string }>;
  mcpServers?: McpServerConfig[];
}

export function createPiResources(dir: string) {
  const file = join(dir, 'skills.sqlite');
  let database: DatabaseSync | undefined;

  function skillStore(create = false) {
    if (!database) {
      if (!create && !existsSync(file)) return;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(file);
      try {
        chmodSync(file, 0o600);
        db.exec('PRAGMA busy_timeout=4000; ' + skillSchema);
        database = db;
      } catch (error) {
        db.close();
        throw error;
      }
    }
    return new SkillStore(database);
  }

  function selectedSkill(value: unknown) {
    if (
      typeof value !== 'string' ||
      value.length > 4096 ||
      !isAbsolute(value) ||
      basename(value) !== 'SKILL.md'
    ) {
      throw new Error('请选择实际的 SKILL.md 文件');
    }
    return readSkillPackage(dirname(value));
  }

  function installSkill(value: unknown, expectedHash?: string) {
    const skill = selectedSkill(value);
    if (expectedHash !== undefined && expectedHash !== skill.sha256) throw Error('技能包已变化，请重新选择。');
    skillStore(true)!.install('', skill);
  }

  function library() { return skillStore()?.library() ?? []; }

  function skillDetail(name: string, hash: string) {
    const entry = library().find(skill => skill.name === name && skill.sha256 === hash);
    const instructions = entry && skillStore()?.read('', entry);
    if (!instructions) throw Error('技能已变化，请刷新后再查看。');
    return instructions;
  }

  function toggleSkill(name: string, hash: string, enabled: boolean) {
    const store = skillStore();
    if (!store || !isSkillName(name) || typeof enabled !== 'boolean' || typeof hash !== 'string')
      throw Error('未找到对应技能。');
    store.toggle(name, hash, enabled);
  }

  function checkRecipe(recipe: SkillRecipe) {
    validateRecipe(recipe);
    const previous = library().find(item => item.name === recipe.name);
    if (previous && !previous.editable) throw Error('同名技能来自本地包，请另取名称。');
    if (previous?.sha256 !== recipe.expectedHash) throw Error('技能版本已变化或名称已使用，请重新预览。');
  }

  function saveRecipe(recipe: SkillRecipe) {
    checkRecipe(recipe);
    const { name, description, instructions, expectedHash } = recipe;
    const sha256 = createHash('sha256').update(JSON.stringify([name, description, instructions])).digest('hex');
    return skillStore(true)!.install('', { name, description, instructions, sha256, source: 'friend:work' }, expectedHash);
  }

  function removeSkill(value: unknown, expectedHash?: string) {
    if (!isSkillName(value)) throw new Error('Skill 名称无效');
    const store = skillStore();
    const skill = store?.installed().find((item) => item.name === value);
    if (!skill || !store) throw new Error('找不到已安装的 Skill');
    store.remove('', skill.name, expectedHash ?? skill.sha256);
  }

  function saveMcp(value: unknown) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_MCP_SETTINGS_BYTES || !value.trim()) {
      throw new Error('请输入不超过 64 KiB 的 MCP JSON 配置，清空时使用 {"mcpServers":{}}');
    }
    try {
      // Only the global file written by an explicit settings action is loaded.
      // Never pass a workspace to loadMcpServers: project config is untrusted.
      writeGlobalMcpConfig(dir, value);
    } catch {
      // Parser errors can quote invalid JSON or field names containing secrets.
      throw new Error('MCP 配置保存失败，请检查 JSON 格式、服务名称、command/url 与参数');
    }
  }

  function addMcpSecret(secrets: Set<string>, value: string) {
    const trimmed = value.trim();
    if (!trimmed) return;
    secrets.add(trimmed);
    const separated = /^[A-Za-z]+\s+(.+)$/.exec(trimmed);
    if (separated) secrets.add(separated[1]);
  }

  function mcpSecrets(servers: McpServerConfig[]) {
    const secrets = new Set<string>();
    const sensitive = /authorization|auth|credential|signature|key|secret|token|password|passphrase|cookie/i;
    for (const server of servers) {
      const transport = server.transport;
      if (transport.type === 'http') {
        for (const [name, value] of Object.entries(transport.headers ?? {}))
          if (sensitive.test(name)) addMcpSecret(secrets, value);
        try {
          const url = new URL(transport.url);
          if (url.username) addMcpSecret(secrets, url.username);
          if (url.password) addMcpSecret(secrets, url.password);
          for (const [name, value] of url.searchParams) if (sensitive.test(name)) addMcpSecret(secrets, value);
        } catch {
          // The config parser has already validated the URL; ignore a value it cannot parse here.
        }
      } else {
        for (const [name, value] of Object.entries(transport.env ?? {}))
          if (sensitive.test(name)) addMcpSecret(secrets, value);
        const args = transport.args ?? [];
        for (let index = 0; index < args.length; index++) {
          const arg = args[index];
          const equals = /^--?[^=]+=(.*)$/.exec(arg);
          const flag = equals ? arg.slice(0, arg.indexOf('=')) : arg;
          if (!sensitive.test(flag)) continue;
          if (equals) addMcpSecret(secrets, equals[1]);
          else if (index + 1 < args.length && !args[index + 1].startsWith('-')) {
            addMcpSecret(secrets, args[index + 1]);
            index++;
          }
        }
      }
    }
    const values = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const value of [...values]) {
      const encoded = encodeURIComponent(value);
      if (encoded !== value && !secrets.has(encoded)) values.push(encoded);
    }
    return [...new Set(values)].sort((a, b) => b.length - a.length);
  }

  function redactMcpError(error: string, servers: McpServerConfig[]) {
    for (const secret of mcpSecrets(servers)) error = error.split(secret).join('[已隐藏]');
    return error.length > 400 ? error.slice(0, 400) + '…' : error;
  }

  async function testMcp(): Promise<McpServerStatus[]> {
    const { servers, errors } = loadMcpServers(dir);
    if (errors.length) throw new Error('MCP 配置有误，请修正后再测试');
    if (!servers.length) return [];
    const manager = new McpManager(servers);
    try {
      await manager.start();
      return manager.listStatuses().map((status) =>
        status.status === 'connected'
          ? status
          : { ...status, ...(status.error && { error: redactMcpError(status.error, servers) }) },
      );
    } finally {
      await manager.close();
    }
  }

  function read(): PiResources {
    const store = skillStore();
    const skills = store?.available().flatMap((skill) => {
      const instructions = store.read('', skill);
      return instructions ? [{ ...skill, instructions }] : [];
    });
    // Malformed or missing global MCP config must not start another source.
    const { servers, errors } = loadMcpServers(dir);
    const mcpServers = errors.length ? [] : servers;
    return { ...(skills?.length && { skills }), ...(mcpServers.length && { mcpServers }) };
  }

  return {
    selectedSkill,
    installSkill,
    library,
    toggleSkill,
    skillDetail,
    checkRecipe,
    saveRecipe,
    removeSkill,
    saveMcp,
    ...createMcpReview(dir, saveMcp),
    testMcp,
    read,
    catalog() {
      const resources = read();
      const skills = resources.skills?.map(({ name, description }) => ({ name, description })) ?? [];
      const servers = resources.mcpServers?.map(({ name }) => name) ?? [];
      return skills.length || servers.length ? { skills, servers } : undefined;
    },
    close() {
      database?.close();
      database = undefined;
    },
  };
}
