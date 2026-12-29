import { generatedUISchema, validateGeneratedUI } from './generated-ui';
import type { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Session } from './shared';
import type { RemoteTool } from './wire';
import { builtinMode, builtinModes, modeRemoteAllowed, modeToolChoices, type AgentMode } from './mode-types';

const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
const idSchema = { ...text(40), pattern: '^[a-z][a-z0-9-]{1,39}$' };
const modeTools: RemoteTool[] = [
  {
    name: 'inspect_mode',
    description: 'List custom modes and versions, or read one complete definition by id before revising it.',
    schema: { type: 'object', properties: { id: idSchema }, additionalProperties: false },
  },
  {
    name: 'define_mode',
    description:
      'Create or revise a reusable mode. Supply the entire definition. Use expectedVersion 0 for creation or the current version to revise. Revisions may only narrow the same base tool set. Include codemode explicitly to enable the Pi sandbox when base is ptc. Quick actions are plain text inputs. The optional widget adds a reusable local interactive panel: calculator uses sliders and metrics with basic arithmetic formulas over slider ids, table uses columns and rows with view table/bar/line. No executable extensions. Allowed tools per base: ' +
      JSON.stringify(modeToolChoices),
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'description', 'prompt', 'base', 'tools', 'actions', 'expectedVersion'],
      properties: {
        id: idSchema,
        name: text(40),
        description: text(240),
        prompt: text(6000),
        base: { type: 'string', enum: Object.keys(modeToolChoices) },
        tools: {
          type: 'array',
          items: { type: 'string', enum: modeToolChoices.ptc },
          maxItems: 24,
          uniqueItems: true,
        },
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            required: ['label', 'prompt'],
            additionalProperties: false,
            properties: { label: text(30), prompt: text(2000) },
          },
        },
        widget: JSON.parse(JSON.stringify(generatedUISchema)),
        expectedVersion: { type: 'integer', minimum: 0 },
      },
    },
  },
];

export function modeRemoteTools(mode: AgentMode | undefined, tools: RemoteTool[] = []) {
  return [
    ...tools.filter(
      ({ name }) => name !== 'define_mode' && name !== 'inspect_mode' && modeRemoteAllowed(mode?.id, name),
    ),
    ...(mode?.id === 'create' ? modeTools : []),
  ];
}

function within(folder: string, path: string) {
  const child = relative(folder, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

// Never expose Friend state to the programmatic sandbox, even when the user selects an ancestor.
export function ptcWorkspace(root: string, workspace: string) {
  const data = realpathSync.native(root);
  const workspaces = join(data, 'workspaces');
  return (
    !within(workspace, data) &&
    (!within(data, workspace) || (workspace !== workspaces && within(workspaces, workspace)))
  );
}

const normalize = (value: string) => value.normalize('NFKC').replace(/\s/g, '').toLowerCase();
function field(value: unknown, max: number, multiline = false) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
    (!multiline && /[\r\n\t]/.test(value))
  )
    throw Error('模式文本为空、过长或包含无效字符。');
  return value.trim();
}

function validate(input: Record<string, unknown>): AgentMode {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (key) =>
        ![
          'id',
          'name',
          'description',
          'prompt',
          'base',
          'tools',
          'actions',
          'expectedVersion',
          'widget',
        ].includes(key),
    )
  )
    throw Error('只接受声明式模式定义。');
  const { id, base, expectedVersion, tools, actions } = input;
  if (
    typeof id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,39}$/.test(id) ||
    builtinMode(id) ||
    ['chat', 'minimal', 'constructor'].includes(id)
  )
    throw Error('模式 ID 无效或与内置模式冲突。');
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion >= Number.MAX_SAFE_INTEGER
  )
    throw Error('请提供有效的模式版本。');
  if (base !== 'standard' && base !== 'ptc') throw Error('基础模式无效。');
  if (
    !Array.isArray(tools) ||
    tools.length > 24 ||
    new Set(tools).size !== tools.length ||
    tools.some((name) => !modeToolChoices[base].includes(name))
  )
    throw Error('工具重复或超出基础模式范围。');
  if (!Array.isArray(actions) || !actions.length || actions.length > 6)
    throw Error('请提供 1–6 个快捷操作。');
  const labels = new Set<string>();
  const shortcuts = actions.map((action) => {
    if (
      !action ||
      typeof action !== 'object' ||
      Array.isArray(action) ||
      Object.keys(action).some((key) => key !== 'label' && key !== 'prompt')
    )
      throw Error('快捷操作仅允许文本。');
    const label = field(action.label, 30);
    const prompt = field(action.prompt, 2000, true);
    if (labels.has(normalize(label)) || /^[!/]/.test(prompt)) throw Error('快捷操作重复或包含命令前缀。');
    labels.add(normalize(label));
    return { label, prompt };
  });
  return {
    id,
    base,
    version: expectedVersion + 1,
    tools: [...tools],
    actions: shortcuts,
    ...(input.widget !== undefined && { widget: validateGeneratedUI(input.widget) }),
    name: field(input.name, 40),
    description: field(input.description, 240),
    prompt: field(input.prompt, 6000, true),
  };
}

// Old sessions are pinned to a restricted preset. Never fall back to the
// unrestricted standard tool set just because the original preset was retired.
function legacyTools(id: string) {
  if (id === 'chat') return ['web_search', 'academic_search', 'fetch_url'];
  if (id === 'minimal') return ['run_shell', 'read_image', 'show_image'];
}

function migrateDefinition(mode: AgentMode): AgentMode {
  const allowed = legacyTools(mode.base);
  if (!allowed) return mode;
  return { ...mode, base: 'standard', tools: (mode.tools ?? []).filter((t) => allowed.includes(t)) };
}

export function migrateMode(s: Session): boolean {
  if (s.agentModeDefinition) {
    const updated = migrateDefinition(s.agentModeDefinition);
    if (updated === s.agentModeDefinition) return false;
    s.agentModeDefinition = updated;
    return true;
  }
  const tools = s.agentMode && legacyTools(s.agentMode);
  if (!tools) return false;
  const id = s.agentMode === 'chat' ? 'retired:web' : 'retired:shell';
  s.agentMode = id;
  s.agentModeDefinition = {
    id,
    base: 'standard',
    name: '标准模式 · 受限',
    version: 1,
    description: '保留升级前的工具范围。主动切换模式后使用新模式的权限。',
    prompt: '仅使用当前允许的工具。',
    tools,
  };
  return true;
}

export class ModeStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_modes(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS pi_default_mode(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL) STRICT;
      DELETE FROM pi_default_mode WHERE id IN ('chat','minimal','create');
    `);
    const rows = db
      .prepare("SELECT id,data FROM pi_modes WHERE json_extract(data,'$.base') IN ('chat','minimal')")
      .all();
    for (const row of rows) {
      const mode = migrateDefinition(JSON.parse(String(row.data)));
      db.prepare('UPDATE pi_modes SET data=? WHERE id=?').run(JSON.stringify(mode), row.id);
    }
  }
  list(): AgentMode[] {
    return [
      ...builtinModes,
      ...this.db
        .prepare('SELECT data FROM pi_modes ORDER BY rowid')
        .all()
        .map((row) => JSON.parse(String(row.data)) as AgentMode),
    ];
  }
  get(id: string) {
    if (typeof id !== 'string') throw Error('模式 ID 无效。');
    const builtin = builtinMode(id);
    if (builtin) return builtin;
    const row = this.db.prepare('SELECT data FROM pi_modes WHERE id=?').get(id);
    if (!row) throw Error('找不到该模式，请刷新后重试。');
    return JSON.parse(String(row.data)) as AgentMode;
  }
  get defaultId() {
    return String(this.db.prepare('SELECT id FROM pi_default_mode WHERE singleton=1').get()?.id ?? 'ptc');
  }
  setDefault(id: string) {
    if (id === 'create') throw Error('请在普通 Work 对话中创建技能和工具。');
    this.get(id);
    this.db.prepare('INSERT OR REPLACE INTO pi_default_mode VALUES(1,?)').run(id);
  }
  remove(id: string) {
    this.get(id);
    if (builtinMode(id)) throw Error('内置模式不能删除。');
    if (id === this.defaultId) throw Error('请先更换默认模式。');
    if (this.db.prepare("SELECT 1 FROM sessions WHERE json_extract(data,'$.agentMode')=?").get(id))
      throw Error('仍有会话使用此模式，请先切换会话模式。');
    this.db.prepare('DELETE FROM pi_modes WHERE id=?').run(id);
  }
  inspect(args: Record<string, unknown>) {
    if (Object.keys(args).some((key) => key !== 'id')) throw Error('只接受模式 ID。');
    if (args.id === undefined)
      return this.list()
        .filter((m) => !builtinMode(m.id))
        .map(({ id, name, description, version }) => ({ id, name, description, version }));
    if (typeof args.id !== 'string' || builtinMode(args.id)) throw Error('请提供自定义模式 ID。');
    return this.get(args.id);
  }
  // Called synchronously inside the host catalog transaction. No model-supplied code is loaded.
  define(args: Record<string, unknown>) {
    const next = validate(args);
    const all = this.list();
    const current = all.find((m) => m.id === next.id);
    if ((current?.version ?? 0) !== args.expectedVersion)
      throw Error('模式版本已变化，请先用 inspect_mode 重新读取。');
    if (!current && all.length >= builtinModes.length + 64) throw Error('自定义模式已达 64 个。');
    if (current && (current.base !== next.base || next.tools!.some((name) => !current.tools?.includes(name))))
      throw Error('修订不能扩大工具范围，请另建模式。');
    if (all.some((m) => m.id !== next.id && normalize(m.name) === normalize(next.name)))
      throw Error('模式名称已存在。');
    this.db.prepare('INSERT OR REPLACE INTO pi_modes VALUES(?,?)').run(next.id, JSON.stringify(next));
    return next;
  }
  // Existing sessions pin their chosen revision until an explicit switch, including a re-selection.
  forSession(s: Session) {
    if (s.kind === 'task' && s.taskId && (s.agentMode === 'standard' || s.agentMode === 'ptc'))
      return builtinMode(s.agentMode);
    if (s.kind === 'task' && s.taskId && s.agentMode === 'create' && !s.takeover)
      return builtinMode('create');
    if (s.kind !== 'chat' || s.taskId || !s.agentMode) return undefined;
    const builtin = builtinMode(s.agentMode);
    if (builtin) return builtin;
    if (!s.agentModeDefinition || s.agentModeDefinition.id !== s.agentMode)
      throw Error('缺少模式版本，请重新选择模式。');
    return s.agentModeDefinition;
  }
}

export function applyMode(s: Session, mode: AgentMode, root: string) {
  const effective = mode.id === 'ptc' && !ptcWorkspace(root, s.workspace) ? builtinMode('standard')! : mode;
  s.agentMode = effective.id;
  if (builtinMode(effective.id)) delete s.agentModeDefinition;
  else s.agentModeDefinition = structuredClone(effective);
}
