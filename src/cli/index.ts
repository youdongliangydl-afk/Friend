import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { inspect, stripVTControlCharacters } from 'node:util';
import type { Pending } from '../pi/shared';
import { parseCli, usage } from './arguments';
import type { Outcome } from './runtime';

const statuses = { completed: 0, blocked: 3, failed: 1, interrupted: 130 };
const maxPromptLength = 180_000;
const aborted = { status: 'interrupted', text: '', error: 'Interrupted.' } as const;

function clean(value: string) {
  return stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}]/gu, character =>
    character === '\n' || character === '\t' ? character : '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

function line(stream: NodeJS.WriteStream, value: string) {
  stream.write(value + (value.endsWith('\n') ? '' : '\n'));
}

function emit(sessionId: string | null, result: Outcome, json: boolean, terminal = process.stdout.isTTY) {
  if (json) line(process.stdout, JSON.stringify({ version: 1, sessionId, ...result }));
  else {
    if (result.text) line(process.stdout, terminal ? clean(result.text) : result.text);
    if (result.error) line(process.stderr, `friend: ${clean(result.error)}`);
    if (result.status === 'blocked' && sessionId)
      line(process.stderr, `friend --session ${sessionId}`);
  }
  return statuses[result.status];
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 1000) : 'Work failed.';
}

function checkedPrompt(text: string) {
  if (!text.trim()) throw Error('Provide a nonempty prompt.');
  if (text.length > maxPromptLength || text.includes('\0')) throw Error('Invalid prompt or prompt exceeds 180,000 characters.');
  return text;
}

async function inputText(signal: AbortSignal) {
  if (process.stdin.isTTY) return '';
  const stop = () => process.stdin.destroy();
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    let size = 0;
    const parts: Buffer[] = [];
    for await (const chunk of process.stdin) {
      const part = Buffer.from(chunk);
      size += part.byteLength;
      if (size > maxPromptLength * 4) throw Error('Prompt exceeds the stdin size limit.');
      parts.push(part);
    }
    signal.throwIfAborted();
    try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)); }
    catch { throw Error('Stdin must be UTF-8.'); }
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

function pendingText(request: Pending) {
  const heading = request.kind === 'approval' ? `Approval required (${request.risk || 'work'})` : 'Input required';
  const fields = [
    request.title, request.detail,
    ...(request.target ? [`Target ${inspect(request.target)}`] : []),
    ...(request.before !== undefined ? [`Before\n${request.before}`] : []),
    ...(request.after !== undefined ? [`After\n${request.after}`] : []),
    ...(request.options ?? []).map((option, index) => `${index + 1}. ${option}`),
  ].filter(Boolean);
  return clean([heading, ...fields].join('\n'));
}

async function interactive(
  sessionId: string,
  run: (prompt: string, decision?: (request: Pending) => Promise<boolean | string>) => Promise<Outcome>,
  cancel: () => void,
  signal: AbortSignal,
) {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 100 });
  let closed = false;
  rl.on('SIGINT', cancel);
  rl.on('close', () => { closed = true; });
  const ask = async (label: string) => {
    // readline's pending question does not resolve on EOF. Closing cancels it.
    const eof = new AbortController();
    const close = () => eof.abort();
    rl.once('close', close);
    try { return await rl.question(label, { signal: AbortSignal.any([signal, eof.signal]) }); }
    catch (error) {
      if (!closed && !signal.aborted) throw error;
      return '';
    } finally { rl.off('close', close); }
  };
  try {
    line(process.stderr, `Friend Work · ${sessionId}`);
    let exit = 0;
    while (!signal.aborted && !closed) {
      const prompt = await ask('friend> ');
      if (closed || signal.aborted || prompt.trim() === '/exit') break;
      if (!prompt.trim()) continue;
      const result = await run(prompt, async request => {
        if (closed || signal.aborted) return false;
        line(process.stderr, pendingText(request));
        if (request.kind === 'approval') return (await ask('Approve once? [y/N] ')).trim().toLowerCase() === 'y';
        const answer = (await ask('Answer (blank cancels): ')).trim();
        const option = /^\d+$/.test(answer) ? request.options?.[Number(answer) - 1] : undefined;
        return option ?? (answer || false);
      });
      exit = emit(sessionId, result, false, true);
    }
    return signal.aborted ? statuses.interrupted : exit;
  } finally { rl.close(); }
}

export async function runCli(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'git' || command === 'extensions' || command === 'parallel') {
    try {
      if (command === 'git') return await (await import('./git.js')).runGit(rest);
      if (command === 'extensions') return await (await import('./extensions.js')).runExtensions(rest);
      return await (await import('./parallel.js')).runParallel(rest);
    } catch (error) {
      line(process.stderr, `friend: ${clean(errorText(error))}`);
      return 1;
    }
  }
  let options: ReturnType<typeof parseCli>;
  try { options = parseCli(args); }
  catch (error) {
    const message = clean(errorText(error));
    const separator = args.indexOf('--');
    if ((separator < 0 ? args : args.slice(0, separator)).includes('--json')) {
      line(process.stdout, JSON.stringify({ version: 1, sessionId: null, status: 'failed', text: '', error: message }));
    } else line(process.stderr, `friend: ${message}\nRun friend --help for usage.`);
    return 2;
  }
  const { oneShot, positionals, scope, values } = options;
  if (values.help) {
    process.stdout.write(usage);
    return 0;
  }
  if (values.version) {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    line(process.stdout, version);
    return 0;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const { signal } = controller;
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let work: ReturnType<typeof import('./runtime').openWork> | undefined;
  const previousMask = process.umask(0o077);
  try {
    const { openWork, resolveWorkspace } = await import('./runtime');
    const workspace = resolveWorkspace(values.cwd);
    const pluginApi = values.plugin?.length ? await import('./local-plugin.js') : undefined;
    const plugins = pluginApi && values.plugin && pluginApi.loadLocalWorkPlugins(values.plugin, workspace);
    const program = async (prompt: string, extensionArgs?: string[]) => {
      let expanded = values.extension ? prompt : checkedPrompt(prompt);
      if (values.extension) {
        const { prepareWorkExtension } = await import('../pi/work-extensions.js');
        const prepared = await prepareWorkExtension({
          workspace,
          ...(values.extension.startsWith('local/') && { localHome: homedir() }),
          ...(plugins && { pluginPrompts: plugins.prompts }),
        }, values.extension, extensionArgs);
        expanded = prepared.prompt;
      }
      if (pluginApi && plugins) expanded = pluginApi.runLocalBeforeHooks(plugins.hooks, expanded, prompt);
      return checkedPrompt(expanded);
    };
    const turn = async (prompt: string, decision?: (request: Pending) => Promise<boolean | string>) => {
      let outcome: Outcome = { status: 'failed', text: '' };
      try { outcome = await work!.turn(prompt, signal, decision); }
      catch (error) {
        outcome = signal.aborted ? aborted : { status: 'failed', text: '', error: errorText(error) };
      }
      if (pluginApi && plugins) {
        const status = outcome.status === 'completed' ? 'success' : 'error';
        for (const note of pluginApi.runLocalAfterHooks(plugins.hooks, { status, text: outcome.text }))
          line(process.stderr, clean(note));
      }
      return outcome;
    };
    if (oneShot) {
      const stdin = positionals.length ? undefined : await inputText(signal);
      const prompt = positionals.length ? positionals.join(' ') : stdin ?? '';
      const prepared = await program(prompt, positionals.length ? positionals : stdin?.trim() ? [stdin] : []);
      if (signal.aborted) return emit(null, aborted, values.json === true);
      work = openWork(workspace, scope, values.session);
      const sessionId = work.sessionId;
      const outcome = await turn(prepared);
      const finished = work;
      work = undefined;
      await finished.close();
      return emit(sessionId, signal.aborted ? aborted : outcome, values.json === true);
    }
    work = openWork(workspace, scope, values.session);
    return await interactive(work.sessionId, async (prompt, decision) => {
      try { return await turn(await program(prompt), decision); }
      catch (error) { return { status: 'failed', text: '', error: errorText(error) }; }
    }, cancel, signal);
  } catch (error) {
    return emit(work?.sessionId ?? null, signal.aborted ? aborted : { status: 'failed', text: '', error: errorText(error) }, values.json === true);
  } finally {
    try { await work?.close(); }
    finally {
      process.umask(previousMask);
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }
}
