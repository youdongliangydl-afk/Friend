import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import {
  discoverWorkExtensions, inspectWorkExtension, prepareWorkExtension, previewWorkMcp,
  type WorkExtensionEntry,
} from '../pi/work-extensions';
import { loadLocalWorkPlugins } from './local-plugin';

const help = `Usage: friend extensions list [--cwd <path>] [--local] [--plugin <path>] [--json]
       friend extensions show <id> [--cwd <path>] [--plugin <path>] [--json]
       friend extensions use <id> [--cwd <path>] [--plugin <path>] [--json] [-- <arguments>]
       friend extensions mcp-config <id> [--cwd <path>] [--json]

List project extension declarations and opt in to searching local user directories with --local.
Show a selected extension, prepare a single-turn prompt, or review a redacted Friend MCP settings fragment.
Run a selected text extension with friend exec --extension <id> -- <arguments>.
`;

function visible(value: string) {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
    char === '\n' || char === '\t' ? char : '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function description(entry: WorkExtensionEntry) {
  return [entry.id, entry.support, entry.path, entry.detail].filter(Boolean).join('  ');
}

function output(value: string) {
  process.stdout.write(value.endsWith('\n') ? value : value + '\n');
}

export async function runExtensions(args: string[]): Promise<number> {
  const divider = args.indexOf('--');
  const extensionArgs = divider < 0 ? [] : args.slice(divider + 1);
  let parsed: ReturnType<typeof parseExtensionArgs>;
  try {
    parsed = parseExtensionArgs(divider < 0 ? args : args.slice(0, divider));
  } catch (error) {
    process.stderr.write(`friend extensions: ${visible((error as Error).message)}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [operation, id, ...extra] = positionals;
  if (values.help || args.length === 0) {
    output(help);
    return 0;
  }
  if (!['list', 'show', 'inspect', 'use', 'mcp-config'].includes(operation) ||
      (operation === 'list' ? id !== undefined : !id) || extra.length ||
      (divider >= 0 && operation !== 'use') || (values.local && operation !== 'list') ||
      (values.plugin?.length && operation === 'mcp-config') || values.cwd === '') {
    process.stderr.write('friend extensions: 无效参数。请运行 friend extensions --help。\n');
    return 2;
  }
  const json = (value: unknown) => output(JSON.stringify(value, null, 2));
  try {
    let workspace: string;
    try {
      workspace = realpathSync.native(resolve(values.cwd ?? process.cwd()));
      if (!statSync(workspace).isDirectory()) throw Error();
    } catch {
      throw new Error('无法打开指定的 Work 项目目录。');
    }
    const plugins = loadLocalWorkPlugins(values.plugin ?? [], workspace);
    const options = {
      workspace,
      ...((values.local || id?.startsWith('local/') && !id.startsWith('local/plugin/')) && { localHome: homedir() }),
      pluginPrompts: plugins.prompts,
    };
    if (operation === 'list') {
      const result = await discoverWorkExtensions(options);
      result.entries.push(...plugins.entries);
      result.entries.sort((a, b) => a.id.localeCompare(b.id, 'en'));
      if (values.json) json(result);
      else {
        output(result.entries.length ? result.entries.map(entry => visible(description(entry))).join('\n') : '未发现扩展。');
        for (const issue of result.issues)
          process.stderr.write(visible(`${issue.scope}/${issue.path}  ${issue.detail}`) + '\n');
      }
    } else if (operation === 'mcp-config') {
      const result = previewWorkMcp(options, id);
      if (values.json) json(result);
      else {
        output(visible(description(result.entry)));
        if (result.config) json(result.config);
        for (const note of result.review) output(visible(note));
      }
    } else if (operation === 'use') {
      const result = await prepareWorkExtension(options, id, extensionArgs);
      if (values.json) json(result);
      else output(visible(result.prompt));
    } else {
      const plugin = plugins.entries.find(entry => entry.id === id);
      const result = plugin && !plugins.prompts.some(prompt => prompt.entry === plugin) ? { entry: plugin, body: undefined }
        : await inspectWorkExtension(options, id);
      if (values.json) json(result);
      else {
        output(visible(description(result.entry)));
        if (result.body) output(visible(result.body));
      }
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : '读取扩展失败。';
    if (values.json) json({ error: message });
    else process.stderr.write(`friend extensions: ${visible(message)}\n`);
    return 1;
  }
}

function parseExtensionArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      cwd: { type: 'string' },
      local: { type: 'boolean' },
      json: { type: 'boolean' },
      plugin: { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h' },
    },
  });
}
