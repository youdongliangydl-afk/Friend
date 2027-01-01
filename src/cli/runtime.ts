import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { active, type StoredSession } from '../pi/catalog';
import { PiHost, type Config } from '../pi/host';
import { builtinMode, type AgentMode } from '../pi/mode-types';
import { applyMode } from '../pi/mode-store';
import { configFromEnv, modelApi, nativeBaseUrl, validateModelConfig } from '../pi/model-config';
import type { Pending } from '../pi/shared';
import { defaultWorkPermission } from '../pi/work-permissions';
import { sessionPattern, type Scope } from './arguments';

export type Outcome = {
  status: 'completed' | 'blocked' | 'failed' | 'interrupted';
  text: string;
  error?: string;
};

const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const localWorkDisabled = ['web_search', 'academic_search', 'fetch_url'];
const workspaceReads = ['read', 'list', 'grep', 'verify_deliverable'];

function mode(scope: Scope): AgentMode {
  if (scope === 'work') return builtinMode('standard')!;
  return {
    id: `cli-${scope}`,
    name: scope,
    description: 'Restricted CLI session',
    prompt: scope === 'read-only' ? 'Only use the available workspace read tools.' : 'Use only the supplied conversation.',
    base: 'standard',
    tools: scope === 'read-only' ? workspaceReads : [],
    version: 1,
  };
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

export function resolveWorkspace(path = process.cwd()): string {
  try {
    const workspace = realpathSync.native(resolve(path));
    if (lstatSync(workspace).isDirectory()) return workspace;
  } catch {
    // The project path may be absent, unreadable, or a broken link.
  }
  throw Error('The working directory does not exist or is inaccessible.');
}

function stateRoot(workspace: string, scope: Scope): string {
  const input = process.env.FRIEND_DATA_DIR || join(homedir(), '.friend');
  const path = resolve(input, 'work-cli');
  if (scope !== 'no-tools' && (contains(workspace, path) || contains(path, workspace)))
    throw Error('Choose a workspace and FRIEND_DATA_DIR that are outside one another.');
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const root = realpathSync.native(path);
  if (scope !== 'no-tools' && (contains(workspace, root) || contains(root, workspace)))
    throw Error('Choose a workspace and FRIEND_DATA_DIR that are outside one another.');
  return root;
}

function sessionLock(root: string): DatabaseSync {
  const db = new DatabaseSync(join(root, 'cli-owner.sqlite'));
  try {
    // Catalog startup reconciles incomplete runs. Prevent it from opening the same
    // catalog while another CLI process still owns the Pi worker and transcript.
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch {
    db.close();
    throw Error('This session is already open in another Friend command.');
  }
}

export function openWork(workspace: string, scope: Scope, resume?: string) {
  if (resume !== undefined && !sessionPattern.test(resume)) throw Error('Invalid session ID.');
  const model = configFromEnv();
  if (!model) throw Error('Set FRIEND_BASE_URL, FRIEND_MODEL and FRIEND_API_KEY to connect to a model.');
  validateModelConfig(model);
  // The same model ID can exist at different destinations. A changed endpoint
  // must never receive a previous transcript. API key rotation is independent.
  const profileId = 'cli-' + createHash('sha256')
    .update(JSON.stringify([model.provider, modelApi(model), nativeBaseUrl(model), model.model]))
    .digest('hex');
  const state = stateRoot(workspace, scope);
  const sessionId = resume ?? randomUUID();
  const root = join(state, sessionId);
  if (!resume) mkdirSync(root, { mode: 0o700 });
  else if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || realpathSync.native(root) !== root)
    throw Error('CLI session not found.');
  const config: Config = {
    get: () => ({
      profiles: [{ id: profileId, model: model.model, baseUrl: model.baseUrl, api: model.api,
        provider: model.provider, locked: false, active: true }],
      defaultMode: 'followUp',
      permission: scope === 'work' ? defaultWorkPermission : 'ask',
      webProvider: 'duckduckgo',
      webConfigured: false,
      desktop: { advisorEnabled: false, generativeUI: false, academicSearch: false, questionMode: 'ask', nextStepCard: false },
    }),
    model: () => model,
    web: () => ({ provider: 'duckduckgo' }),
  };
  const lock = sessionLock(root);
  let host: PiHost | undefined;
  try {
    host = new PiHost(root, worker, config, () => {});
    const chosen = mode(scope);
    let session: StoredSession;
    if (resume) {
      const entries = [...host.catalog.sessions.values()];
      if (entries.length !== 1 || entries[0].kind !== 'chat' || entries[0].archived)
        throw Error('CLI session not found.');
      session = entries[0];
      if (session.workspace !== workspace || session.agentMode !== chosen.id)
        throw Error('Resume with the same working directory and permission scope.');
      if (session.model !== model.model || session.profileId !== profileId)
        throw Error('Resume with the original session model and endpoint.');
    } else {
      session = host.catalog.create(config.get(), { workspace });
    }
    applyMode(session, chosen, root);
    session.disabledTools = scope === 'work' ? localWorkDisabled : [];
    host.catalog.save(session);
    if (scope === 'work') {
      host.extension.system = () => 'This is the Friend Work CLI. Use only available local tools. Report unmet approvals and unavailable actions plainly.';
    }
    const runningHost = host;
    return {
      sessionId,
      turn: (prompt: string, signal: AbortSignal, decision?: Decision) =>
        runTurn(runningHost, session, prompt, signal, decision),
      async close() {
        try { await runningHost.close(); }
        finally { lock.close(); }
      },
    };
  } catch (error) {
    if (host) void host.close().finally(() => lock.close()).catch(() => {});
    else lock.close();
    throw error;
  }
}

type Decision = (request: Pending) => Promise<boolean | string | undefined>;

async function runTurn(host: PiHost, session: StoredSession, text: string, signal: AbortSignal, decision?: Decision): Promise<Outcome> {
  if (signal.aborted) return { status: 'interrupted', text: '', error: 'Interrupted.' };
  const existing = new Set(host.view(session.id).messages.map(message => message.id));
  const answer = () => host.view(session.id).messages.findLast(message =>
    !existing.has(message.id) && message.role === 'assistant' && !message.error && !!message.text)?.text ?? '';
  host.send({ type: 'send', id: session.id, text });
  let blocked: string | undefined;
  let stopSent = false;
  while (active(session)) {
    if ((signal.aborted || blocked) && !stopSent) {
      stopSent = true;
      host.stop(session.id);
    }
    if (!stopSent && session.status === 'waiting') {
      const request = host.view(session.id).pending[0];
      if (request) {
        const value = await decision?.(request);
        if (signal.aborted) continue;
        if (value === undefined) {
          blocked = request.kind === 'approval'
            ? `Approval required for ${request.tool || 'the requested action'}. Open the session interactively to continue.`
            : 'User input required. Open the session interactively to continue.';
          continue;
        }
        if (host.view(session.id).pending.some(item => item.id === request.id))
          host.answer(session.id, request.id, value);
      }
    }
    await delay(25);
  }
  if (signal.aborted) return { status: 'interrupted', text: answer(), error: 'Interrupted.' };
  if (blocked) return { status: 'blocked', text: answer(), error: blocked };
  if (session.status === 'idle') return { status: 'completed', text: answer() };
  if (session.status === 'interrupted')
    return { status: 'interrupted', text: answer(), error: session.error || 'Interrupted.' };
  return { status: 'failed', text: answer(), error: session.error || 'Work failed.' };
}
