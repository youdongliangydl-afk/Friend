import { realpathSync } from 'node:fs';
import type { PiHost } from './host';
import type { SourceKind, SourceSample } from './companion-contract';
import { companionLarkAccount, readCompanionLark, runCompanionLarkCli, type CompanionLarkCli } from './companion-sources-lark';
import { companionMacIdentity, readCompanionMac, runCompanionMac, type CompanionMacReader } from './companion-sources-mac';
import {
  companionWorkSessions, readCompanionFiles, readCompanionWork, sourceDirectory, sourceDirectoryIdentity,
} from './companion-sources-local';
import { validateSourceScope } from './companion-sources-scope';
import { sourceDigest, sourceText, type CheckSource } from './companion-sources-process';

interface CompanionBrowser {
  target(id: string): string;
  readCompanionPage(id: string, url: string, check: CheckSource): Promise<{ url: string; title: string; text: string }>;
}

export interface CompanionSourceArgs {
  kind: SourceKind;
  scope: string;
  host: PiHost;
  owner: string;
  signal: AbortSignal;
  /** The main process checks the live owner, grant revision and allowed purpose. */
  check: CheckSource;
  browser?: CompanionBrowser;
  projectCurrent?: (workspace: string) => boolean;
  workVisible?: (sessionId: string) => boolean;
  onIssue?: (message: string) => void;
}

export function companionSourceBinding(owner: string, kind: SourceKind, scope: string, identity: string) {
  return sourceDigest('companion-source-v1', owner, kind, validateSourceScope(kind, scope), identity);
}

function ownerCheck(args: CompanionSourceArgs): CheckSource {
  return () => {
    args.signal.throwIfAborted();
    args.check();
    const owner = args.host.catalog.sessions.get(args.owner);
    if (!owner || owner.kind !== 'assistant' || owner.archived) throw Error('请在当前个人助理中重新确认读取范围。');
  };
}

function assertBrowserTarget(browser: CompanionBrowser | undefined, owner: string, scope: string, check: CheckSource) {
  check();
  try {
    if (browser?.target(owner) === scope) return browser;
  } catch { /* The Personal browser might have closed. */ }
  throw Error('请在个人助理的 Friend 内置浏览器中打开这个确切页面。');
}

function sourceWorkspace(args: CompanionSourceArgs, workspace: string) {
  const sessions = companionWorkSessions(args.host, workspace, args.workVisible);
  if (!sessions.length && args.projectCurrent?.(workspace) !== true)
    throw Error('这个目录目前没有对应的 Work 项目，请先在 Work 中打开它。');
  return sessions;
}

const changed = '来源身份或读取授权已变化，请在「应用与服务」中重新确认范围。';

export function createCompanionSourceReader(dependencies: { lark?: CompanionLarkCli; mac?: CompanionMacReader } = {}) {
  const lark = dependencies.lark ?? runCompanionLarkCli;
  const mac = dependencies.mac ?? runCompanionMac;

  async function locate(args: CompanionSourceArgs, scope: string, check: CheckSource) {
    check();
    switch (args.kind) {
      case 'browser':
        return { kind: args.kind, browser: assertBrowserTarget(args.browser, args.owner, scope, check), identity: scope } as const;
      case 'lark':
        return { kind: args.kind, identity: await companionLarkAccount(lark, args.signal, check) } as const;
      case 'calendar':
      case 'mail':
        return { kind: args.kind, identity: await companionMacIdentity(args.kind, scope, mac, args.signal, check) } as const;
      case 'files':
      case 'work': {
        const dataRoot = realpathSync.native(args.host.root);
        const directory = sourceDirectory(scope, dataRoot);
        const identity = sourceDirectoryIdentity(directory);
        if (args.kind === 'files') return { kind: args.kind, dataRoot, directory, identity } as const;
        sourceWorkspace(args, scope);
        return { kind: args.kind, identity, dataRoot } as const;
      }
    }
  }

  async function bindCompanionSource(args: CompanionSourceArgs): Promise<string> {
    const check = ownerCheck(args);
    check();
    const scope = validateSourceScope(args.kind, args.scope);
    const target = await locate(args, scope, check);
    check();
    return companionSourceBinding(args.owner, args.kind, scope, target.identity);
  }

  async function assertCompanionSourceBinding(args: CompanionSourceArgs & { binding: string }): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(args.binding) || args.binding !== await bindCompanionSource(args)) throw Error(changed);
  }

  async function readCompanionSource(args: CompanionSourceArgs & { binding?: string }): Promise<SourceSample[]> {
    const check = ownerCheck(args);
    check();
    if (!args.binding || !/^[a-f0-9]{64}$/.test(args.binding)) throw Error(changed);
    const scope = validateSourceScope(args.kind, args.scope);
    const target = await locate(args, scope, check);
    check();
    if (args.binding !== companionSourceBinding(args.owner, args.kind, scope, target.identity)) throw Error(changed);
    let samples: SourceSample[];
    switch (target.kind) {
      case 'lark':
        samples = await readCompanionLark(scope, target.identity, lark, args.signal, check, args.onIssue);
        break;
      case 'files':
        samples = await readCompanionFiles(scope, target.dataRoot, target.directory, check, args.signal);
        break;
      case 'work': {
        const checkWork = () => {
          check();
          if (sourceDirectoryIdentity(sourceDirectory(scope, target.dataRoot)) !== target.identity) throw Error(changed);
        };
        checkWork();
        samples = readCompanionWork(args.host, scope, sourceWorkspace(args, scope), checkWork);
        checkWork();
        break;
      }
      case 'browser': {
        const page = await target.browser.readCompanionPage(args.owner, scope, check);
        assertBrowserTarget(target.browser, args.owner, scope, check);
        if (page.url !== scope) throw Error('内置浏览器页面已变化，请重新确认读取范围。');
        const text = sourceText(page.text, 8_000);
        const url = new URL(scope);
        samples = text ? [{
          kind: 'browser', key: sourceDigest('browser', scope), title: sourceText(page.title, 160) || url.hostname,
          text, at: Date.now(), categories: ['apps'], ...(!url.search && !url.hash && { url: scope }),
        }] : [];
        break;
      }
      case 'calendar':
      case 'mail':
        samples = await readCompanionMac(target.kind, scope, target.identity, mac, args.signal, check);
        break;
    }
    check();
    return samples;
  }

  return { bindCompanionSource, assertCompanionSourceBinding, readCompanionSource };
}

export const { bindCompanionSource, assertCompanionSourceBinding, readCompanionSource } = createCompanionSourceReader();
