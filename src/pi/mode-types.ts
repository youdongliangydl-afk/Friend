import type { GeneratedUISpec } from './generated-ui';
export type AgentMode = {
  id: string;
  name: string;
  description: string;
  prompt: string;
  base: 'standard' | 'ptc';
  tools?: string[];
  widget?: GeneratedUISpec;
  actions?: { label: string; prompt: string }[];
  version: number;
};

const webTools = ['web_search', 'academic_search', 'fetch_url'];
export const builtinModes: readonly AgentMode[] = [
  {
    id: 'standard',
    name: '标准模式',
    base: 'standard',
    version: 1,
    description: '直接调用已启用的工具，按当前权限执行。',
    prompt: '直接使用可用工具完成任务。交付文件前使用可用的核验工具核对内容和完整性。',
  },
  {
    id: 'ptc',
    name: 'PTC 模式',
    base: 'ptc',
    version: 1,
    description: '保留标准工具，支持在 Pi 沙箱中批量查询和处理数据。',
    prompt: [
      '明确要求子任务分工时先委派，避免用沙箱预读。无需委派的独立操作直接调用对应工具。多份文件的顶层 JSON 字段提取、整数合计或字面计数，优先一次 ptc_checkpoint，先核对范围和 totals。已获得完整回执不再调用 codemode 重算。count 统一传原生数组。复核某个词时，从上次 countedLiterals 原样复制到单元素数组中，不做字符串序列化。仅在用户明确要求时匹配引号。',
      '若已有子任务回执，直接引用结果，复杂计算仅传入已核实的数据，不重复读取。其余批量任务按需使用 codemode。',
      '把读取、解析、计算、校验放进一次 Pi 沙箱调用。读取 JSON 用 const data = await readJsonBatch(paths)，直接得到按顺序解析后的值数组，无需再次解析。tools.read、list、grep 的返回值都是 JSON 字符串，先解析再取字段。读文本使用 const file = JSON.parse(await tools.read({path})); const body = file.content; 若文件本身是 JSON，再用 JSON.parse(body)。',
      '覆盖完整数据集，检查是否存在 truncated 或遗漏的输入。仅返回所需的结果与必要校验信息。已核实的结果不重复查询。',
      '精确数值以成功回执为准，收到完整的分项数值可直接相加。发现输入缺失、截断或计算失败时先补齐并重试，仍无法核验时说明原因。交付本地文件前调用 verify_deliverable 核对文件与关键内容，未核实项应明确告知。其他操作使用直接工具。',
    ].join('\n'),
  },
  {
    id: 'create',
    name: '创造模式',
    base: 'ptc',
    version: 1,
    description: '用对话创建模式、交互工具和快捷操作，试用后继续改进。',
    prompt:
      '让用户直接描述需要的新功能。优先编写、测试并运行可复用的沙箱能力。只有明确要求创建工作流预设时才使用 inspect_mode、define_mode。不会改变当前会话的模式。',
  },
];

const standardTools = [
  ...webTools,
  'run_shell',
  'read_image',
  'show_image',
  'read',
  'list',
  'grep',
  'write',
  'edit',
  'run_tests',
  'verify_deliverable',
  'ask_user',
  'update_plan',
  'show_ui',
  'show_chart',
];
export const modeToolChoices: Record<AgentMode['base'], string[]> = {
  standard: standardTools,
  ptc: [...standardTools, 'codemode'],
};

export function builtinMode(id: string) {
  return builtinModes.find((mode) => mode.id === id);
}

export function fullToolMode(id = 'standard') {
  return id === 'standard' || id === 'ptc' || id === 'create';
}

export function assertWorkMode(id = 'standard', workMode = 'normal') {
  if (workMode !== 'normal' && id !== 'standard' && id !== 'ptc')
    throw Error('计划和目标仅支持标准模式或 PTC 模式，请先切换模式。');
}

export function modeRemoteAllowed(id: string | undefined, name: string) {
  if (
    name === 'define_mode' ||
    name === 'inspect_mode' ||
    name === 'define_capability' ||
    name === 'manage_capability'
  )
    return id === 'create';
  if (name === 'codemode') return false;
  return fullToolMode(id);
}
