import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { WorkspaceFiles } from '../tools/files';
import { addReadBatch } from './tool-read-batch';
import { addFileTools } from './tool-files';
import { addContextTools, addGoalTool } from './tool-context';
import { addGeneratedUITool, addWidgetTool } from './tool-ui';
import { addWebTools } from './tool-web';
import { addMcpTools } from './tool-mcp';
import { toolFactory } from './tool-execution';
import type { PiToolsOptions } from './tool-types';

export type { PiToolsOptions, PiApprovalRequest, PiAskRequest, PiToolReceipt } from './tool-types';

const legacyNames: Record<string, string> = {
  read_file: 'read',
  list_files: 'list',
  search_text: 'grep',
  create_file: 'write',
  edit_file: 'edit',
  bash: 'run_shell',
};
const mutation = new Set(['write', 'edit', 'run_shell', 'run_tests']);
const planningExcluded = new Set(['mcp_call', 'tool_search', 'web_search', 'academic_search', 'fetch_url']);

// Only local definitions on this list may run while the user is reviewing a plan.
// Remote tools are deliberately excluded, even when their names resemble read operations.
const planTools = new Set([
  'read',
  'read_image',
  'list',
  'grep',
  'list_skills',
  'read_skill',
  'ask_user',
  'show_ui',
  'show_widget',
  'update_plan',
  'confirm_plan',
  'web_search',
  'academic_search',
  'fetch_url',
]);
export function permittedInPlan(name: string) {
  return planTools.has(name);
}

export type PiToolListOptions = PiToolsOptions & {
  widget?: boolean;
  verifyWidget?: import('./widget-review').WidgetVerifier;
  goal?: boolean;
  academicSearch?: boolean;
};

/** Build one explicitly scoped loadout for the native Pi AgentSession. */
export function createPiTools(options: PiToolListOptions): ToolDefinition[] {
  if (typeof options.workspace !== 'string' || !options.workspace.trim())
    throw new Error('Pi tools require a workspace');
  const files = new WorkspaceFiles(options.workspace);
  const whitelist =
    options.allowedTools && new Set(options.allowedTools.map((name) => legacyNames[name] ?? name));
  const allowed = (name: string) =>
    (options.generativeUI !== false || !['show_chart', 'show_image', 'show_ui'].includes(name)) &&
    (!whitelist || whitelist.has(name)) &&
    (!(options.readOnly || options.planning) || !mutation.has(name)) &&
    (!options.planning || !planningExcluded.has(name));
  const definitions: ToolDefinition[] = [];
  const add = toolFactory(options, allowed, definitions);
  addFileTools(add, options, files);
  // Preserve the literal model proposal in history. Only normalize ASCII hex
  // case before Pi's normal schema validation and the full file digest check.
  for (const tool of definitions) {
    const key = tool.name === 'read' ? 'expectedHash' :
      tool.name === 'verify_deliverable' ? 'expectedSha256' : undefined;
    if (key) tool.prepareArguments = (args) => {
      if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, key)) return args;
      const hash = (args as Record<string, unknown>)[key];
      return typeof hash === 'string' && hash.length === 64 && /^[a-fA-F0-9]+$/.test(hash) && /[A-F]/.test(hash)
        ? { ...args, [key]: hash.toLowerCase() } : args;
    };
  }
  if (options.standardBatch && !options.readFiles && allowed('read')) addReadBatch(add, files);
  addContextTools(add, options);
  if (options.generativeUI) addGeneratedUITool(add);
  if (options.generativeUI && options.widget && !options.readFiles && allowed('show_ui'))
    addWidgetTool(add, options.verifyWidget);
  if (options.goal && !options.planning) addGoalTool(add);
  addMcpTools(add, options);
  addWebTools(add, options);
  return definitions;
}
