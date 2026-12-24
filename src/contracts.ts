import type { McpCallResult, McpToolDescriptor } from './mcp/types';

export interface PlanStep {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export const MAX_PLAN_STEPS = 12;

export const MAX_PLAN_STEP_TEXT = 240;

export const MAX_DELEGATION_PROMPT = 4000;

export const PLAN_STEP_ID_PATTERN = '^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,47}$';

const planStepId = new RegExp(PLAN_STEP_ID_PATTERN);

export function planStepsError(value: unknown): { field: string; requirement: string } | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PLAN_STEPS) {
    return { field: 'steps', requirement: `Use an array of 1 to ${MAX_PLAN_STEPS} steps.` };
  }
  const ids = new Set<string>();
  let inProgress = false;
  for (const [index, step] of value.entries()) {
    const field = `steps[${index}]`;
    if (!step || typeof step !== 'object' || Object.keys(step).length !== 3) {
      return { field, requirement: 'Each step must be an object with exactly id, text, and status.' };
    }
    const { id, text, status } = step;
    if (typeof id !== 'string' || id !== id.trim() || !planStepId.test(id) || ids.has(id)) {
      return { field: `${field}.id`, requirement: `Use a unique step ID matching ${PLAN_STEP_ID_PATTERN}.` };
    }
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_PLAN_STEP_TEXT) {
      return { field: `${field}.text`, requirement: `Use nonblank text up to ${MAX_PLAN_STEP_TEXT} characters.` };
    }
    if (status !== 'pending' && status !== 'completed' && status !== 'in_progress') {
      return { field: `${field}.status`, requirement: 'Use pending, in_progress, or completed.' };
    }
    if (status === 'in_progress' && inProgress) {
      return { field: `${field}.status`, requirement: 'Mark at most one step in_progress.' };
    }
    ids.add(id);
    if (status === 'in_progress') inProgress = true;
  }
}

export const MAX_DISCOVERY_PATH = 4096;

export const MAX_SEARCH_QUERY = 256;

export function validDiscoveryPath(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string' && !!value.trim() && value.length <= MAX_DISCOVERY_PATH && !value.includes('\0');
}

export function validSearchQuery(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= MAX_SEARCH_QUERY && !/[\r\n\0]/.test(value);
}

export const MAX_SHOW_CHART_TITLE = 120;

export const MAX_CHART_OPTION_BYTES = 16 * 1024;

export const MAX_CHART_OPTION_DEPTH = 8;

export function validShowTitle(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string' && value.length <= MAX_SHOW_CHART_TITLE && !value.includes('\0');
}

/** 展示图表 option：纯 JSON 对象、可序列化、嵌套深度不超过 8，序列化后不超过 16 KiB。 */
export function chartOptionError(option: unknown): string | undefined {
  if (!option || typeof option !== 'object' || Array.isArray(option)) return 'option must be a JSON object';
  let problem: string | undefined;
  const ancestors = new Set<object>();
  const walk = (value: unknown, depth: number): void => {
    if (problem) return;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) problem = 'numbers must be finite';
      return;
    }
    if (typeof value !== 'object') {
      problem = 'only JSON values are allowed';
      return;
    }
    if (depth > MAX_CHART_OPTION_DEPTH) {
      problem = `nesting depth exceeds ${MAX_CHART_OPTION_DEPTH}`;
      return;
    }
    if (ancestors.has(value)) {
      problem = 'cycles are not allowed';
      return;
    }
    if (!Array.isArray(value)) {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        problem = 'only plain objects are allowed';
        return;
      }
    }
    ancestors.add(value);
    const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
    for (const child of children) {
      walk(child, depth + 1);
      if (problem) break;
    }
    ancestors.delete(value);
  };
  walk(option, 1);
  if (problem) return problem;
  return new TextEncoder().encode(JSON.stringify(option)).byteLength > MAX_CHART_OPTION_BYTES
    ? `option exceeds ${MAX_CHART_OPTION_BYTES} bytes` : undefined;
}

export const MAX_SHELL_COMMAND = 2000;

/** 一条非空、无 NUL 的命令；高危判定与工作区边界在执行时处理。 */
export function validShellCommand(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= MAX_SHELL_COMMAND && !value.includes('\0');
}

/** cwd 只接受工作区内的相对路径；realpath 后的包含关系在执行时再核对。 */
export function validShellCwd(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string' && !!value.trim() && value.length <= MAX_DISCOVERY_PATH &&
    !value.includes('\0') && !/^(?:\/|~|[a-zA-Z]:[\\/])/.test(value.trim());
}

export interface McpKernelPort {
  tools(): Promise<McpToolDescriptor[]>;
  call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
}

export type ProjectTestCall = { id: string; name: 'run_tests' };

export interface ProjectTestProposal {
  call: ProjectTestCall;
  workspace: string;
  workspaceIdentity: string;
  manifestHash: string;
  script: string;
}

export const MAX_PROJECT_TEST_OUTPUT_BYTES = 8 * 1024;

export interface ProjectTestResult {
  status: 'passed' | 'failed' | 'cancelled' | 'timed_out' | 'not_started' | 'unknown' | 'rejected';
  exitCode: number | null;
  signal: string | null;
  output: string;
  truncated: boolean;
}

export type FileWriteCall =
  | { id: string; name: 'edit_file'; path: string; oldText: string; newText: string }
  | { id: string; name: 'create_file'; path: string; content: string };

export interface ModelImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  data: string;
}

export interface MaterialSummary {
  name: string;
  kind: 'text' | 'directory' | 'image';
  sha256: string;
  bytes: number;
  summary: string;
  warnings?: string[];
}

export type FrozenMaterial = MaterialSummary & { id: string } & (
  | { kind: 'text' | 'directory'; text: string }
  | { kind: 'image'; image: ModelImage }
);

export const MAX_MATERIALS = 20;

export const MAX_MATERIAL_BYTES = 10 * 1024 * 1024;

export const MAX_TOTAL_MATERIAL_BYTES = 2 * MAX_MATERIAL_BYTES;

export const MAX_INLINE_MATERIAL_BYTES = 96 * 1024;

export function materialSummary({ name, kind, sha256, bytes, summary, warnings }: FrozenMaterial): MaterialSummary {
  return { name, kind, sha256, bytes, summary, ...(warnings?.length && { warnings: [...warnings] }) };
}

export type FileProposal = {
  workspace: string;
  workspaceIdentity?: string;
  path: string;
  afterHash: string;
  after: string;
  diff: string;
} & (
  | { call: Extract<FileWriteCall, { name: 'edit_file' }>; beforeHash: string; before: string }
  | { call: Extract<FileWriteCall, { name: 'create_file' }>; beforeHash: null; before: ''; parentIdentity: string; stagingId: string }
);

export interface FileObservation {
  kind: 'before' | 'after' | 'missing' | 'other' | 'unavailable';
  hash?: string;
  reason?: string;
}

export class FileWriteNotApplied extends Error {
  readonly code: 'conflict' | 'cancelled' | 'rejected';

  constructor(message: string, code: FileWriteNotApplied['code']) {
    super(message);
    this.name = 'FileWriteNotApplied';
    this.code = code;
  }
}

export interface ToolExecutor {
  readonly root?: string;
  read(path: string, signal?: AbortSignal): Promise<string>;
  list(path?: string, signal?: AbortSignal): Promise<string>;
  search(query: string, path?: string, signal?: AbortSignal): Promise<string>;
  propose(call: FileWriteCall, signal?: AbortSignal): Promise<FileProposal>;
  execute(proposal: FileProposal, signal: AbortSignal): Promise<{ hash: string }>;
  observe(proposal: FileProposal): Promise<FileObservation>;
  checkWrite?(proposal: FileProposal): Promise<FileObservation>;
  cleanupCreateStaging?(proposal: FileProposal): void;
}
