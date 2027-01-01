import {createHash, randomUUID} from 'node:crypto';
import {lstatSync, opendirSync, realpathSync, type BigIntStats} from 'node:fs';
import {basename, dirname, extname, isAbsolute, join, relative, sep} from 'node:path';
import {versionedFileIdentity, WorkspaceFiles} from '../tools/files';
import {companionSourceBinding} from './companion-sources';
import {sourceDirectory, sourceDirectoryIdentity} from './companion-sources-local';
import {validateSourceScope} from './companion-sources-scope';
import type {QuoteSource, QuoteSourceRead} from './work-quote-host';

type FilesGrant = {scope: string; binding: string; revision: number};

type Dependencies = {
  root: string;
  current(owner: string): boolean;
  filesGrant(owner: string): FilesGrant | undefined;
};

type Folder = FilesGrant & {dataRoot: string; stat: BigIntStats};

type Candidate = {
  choice: QuoteSource;
  path: string;
  identityHash: string;
  changed: bigint;
};

type Offer = {
  folder: Folder;
  candidates: Candidate[];
  expires: number;
  selected?: Candidate;
  failed?: boolean;
};

const extensions = new Set(['.txt', '.csv', '.tsv']);
const blockedName = /^(?:\.|node_modules$|credentials?(?:[._-]|$)|secrets?(?:[._-]|$)|id_(?:dsa|ecdsa|ed25519|rsa)(?:[._-]|$))/iu;
const controlOrBackslash = /[\p{Cc}\p{Cf}\\]/u;
const quoteName = /报价|(?:^|[\s_.-])(?:quotes?|quotations?)(?:$|[\s_.-])/iu;
const maxEntries = 1_000;
const maxChoices = 12;
const maxOffers = 32;
const maxBytes = 256 * 1024;
const lifetime = 10 * 60_000;

function within(root: string, path: string) {
  const suffix = relative(root, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

function matchTitle(title: string | undefined) {
  const entered = title?.trim() ?? '';
  const match = entered.normalize('NFC').toLowerCase();
  if (!match) return {test: (name: string) => quoteName.test(name)};
  if (match.length > 1024 || isAbsolute(match) || controlOrBackslash.test(match) ||
      match.split(sep).some(part => !part || blockedName.test(part))) return;
  const hasPath = dirname(match) !== '.';
  return {
    target: hasPath ? dirname(entered) : undefined,
    test: (name: string, stem: string) => name.normalize('NFC').toLowerCase() === basename(match) ||
      stem.normalize('NFC').toLowerCase() === basename(match),
  };
}

function fileIdentity(folder: Folder, stat: BigIntStats) {
  const identity = versionedFileIdentity(`${folder.stat.dev}:${folder.stat.ino}`, stat);
  return createHash('sha256').update(identity).digest('hex');
}

function fileStat(path: string, folder: Folder) {
  const stat = lstatSync(path, {bigint: true});
  if (!stat.isFile() || stat.dev !== folder.stat.dev || stat.nlink !== 1n || stat.size < 1n || stat.size > maxBytes ||
      realpathSync.native(path) !== path) return;
  return stat;
}

// Discovery inspects names and identity only. The selected file's bytes are read separately.
function discover(folder: Folder, title: string | undefined) {
  const match = matchTitle(title);
  if (!match) return [];
  const queue = [match.target ? join(folder.scope, match.target) : folder.scope];
  const candidates: Candidate[] = [];
  let entries = 0;
  for (const dir of queue) {
    if (!within(folder.scope, dir) || within(folder.dataRoot, dir)) continue;
    try {
      const before = sourceDirectory(dir, folder.dataRoot);
      if (before.dev !== folder.stat.dev) continue;
      const opened = opendirSync(dir);
      const local: Candidate[] = [];
      try {
        for (let item = opened.readSync(); item; item = opened.readSync()) {
          if (++entries > maxEntries) return [];
          const {name} = item;
          if (blockedName.test(name) || controlOrBackslash.test(name) || item.isSymbolicLink()) continue;
          const path = join(dir, name);
          if (within(folder.dataRoot, path)) continue;
          if (item.isDirectory() && !match.target) queue.push(path);
          if (!item.isFile()) continue;
          const extension = extname(name);
          const stem = basename(name, extension);
          if (!extensions.has(extension.toLowerCase()) || !match.test(name, stem)) continue;
          try {
            const stat = fileStat(path, folder);
            if (!stat) continue;
            const identityHash = fileIdentity(folder, stat);
            const location = relative(folder.scope, dir) || '本机目录';
            local.push({
              choice: {id: randomUUID(), title: stem, detail: `${location} · ${extension.slice(1)}`, version: identityHash},
              path: relative(folder.scope, path), identityHash, changed: stat.mtimeNs,
            });
          } catch { /* A candidate may disappear during discovery. */ }
        }
      } finally {
        opened.closeSync();
      }
      const after = sourceDirectory(dir, folder.dataRoot);
      if (sourceDirectoryIdentity(before) !== sourceDirectoryIdentity(after) || before.ctimeNs !== after.ctimeNs) continue;
      candidates.push(...local);
      if (candidates.length > maxChoices) return [];
    } catch { /* A subdirectory may be unavailable or replaced. */ }
  }
  return candidates.sort((a, b) => a.changed === b.changed ? a.path.localeCompare(b.path, 'zh-CN') : a.changed > b.changed ? -1 : 1);
}

export function deskQuoteSources({root, current, filesGrant}: Dependencies) {
  const offers = new Map<string, Offer>();
  const key = (owner: string, request: string) => JSON.stringify([owner, request]);

  function liveFolder(owner: string): Folder | undefined {
    if (!current(owner)) return;
    const grant = filesGrant(owner);
    if (!grant?.binding || validateSourceScope('files', grant.scope) !== grant.scope) return;
    const dataRoot = realpathSync.native(root);
    const stat = sourceDirectory(grant.scope, dataRoot);
    if (grant.binding !== companionSourceBinding(owner, 'files', grant.scope, sourceDirectoryIdentity(stat))) return;
    return {...grant, dataRoot, stat};
  }

  function folderCurrent(owner: string, expected: Folder) {
    const live = liveFolder(owner);
    return live && live.binding === expected.binding && live.scope === expected.scope &&
      live.revision === expected.revision && live.dataRoot === expected.dataRoot;
  }

  function sources(owner: string, title?: string, request?: string): readonly QuoteSource[] {
    if (!request) return [];
    const now = performance.now();
    for (const [id, offer] of offers) if (offer.expires <= now) offers.delete(id);
    const id = key(owner, request);
    try {
      const prior = offers.get(id);
      if (prior) return !prior.selected && folderCurrent(owner, prior.folder) ? prior.candidates.map(({choice}) => ({...choice})) : [];
      if (offers.size >= maxOffers) return [];
      const folder = liveFolder(owner);
      if (!folder) return [];
      const candidates = discover(folder, title);
      if (!candidates.length || !folderCurrent(owner, folder)) return [];
      offers.set(id, {folder, candidates, expires: now + lifetime});
      return candidates.map(({choice}) => ({...choice}));
    } catch {
      return [];
    }
  }

  function checked(owner: string, source: QuoteSource, request: string) {
    const offer = offers.get(key(owner, request));
    if (!offer || offer.failed || offer.expires <= performance.now() || !folderCurrent(owner, offer.folder)) return;
    const bound = offer.selected ? [offer.selected] : offer.candidates;
    const candidate = bound.find(({choice}) => choice.id === source.id && choice.version === source.version);
    if (!candidate) return;
    const stat = fileStat(join(offer.folder.scope, candidate.path), offer.folder);
    if (stat && fileIdentity(offer.folder, stat) === candidate.identityHash) return {offer, candidate};
  }

  function sourceCurrent(owner: string, source: QuoteSource, request: string): boolean {
    try { return !!checked(owner, source, request); }
    catch { return false; }
  }

  async function read(owner: string, source: QuoteSource, request: string): Promise<QuoteSourceRead> {
    let attempted: Offer | undefined;
    try {
      const selected = checked(owner, source, request);
      if (selected && !selected.offer.selected) {
        const {offer, candidate} = selected;
        attempted = offer;
        offer.selected = candidate;
        offer.candidates = [];
        const {bytes} = new WorkspaceFiles(offer.folder.scope, {canonicalRoot: true})
          .readVersionedSnapshot(candidate.path, maxBytes, {identityHash: candidate.identityHash});
        if (!bytes.includes(0) && sourceCurrent(owner, source, request)) {
          const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
          if (text.trim()) return {state: 'read', text};
        }
      }
    } catch { /* A file or authorization may change before or during a read. */ }
    if (attempted) attempted.failed = true;
    return {state: 'unavailable'};
  }

  return {sources, read, sourceCurrent};
}
