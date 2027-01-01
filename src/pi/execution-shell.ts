import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { broadOverwriteTargetCount, type ActionEffect } from './execution-approval';

type Word = { value: string; glob?: true; quoted?: true };
type Token = Word | string;
type Frame = { cwd: string; variables: Map<string, string> };
type Inspection = {
  root: string;
  effects: ActionEffect[];
  sources: Map<string, string>;
  content: Map<string, string>;
  cache: Map<string, string | undefined>;
  written: Map<string, string>;
  replacements: Map<string, string>;
  globMatches: Map<string, string[]>;
  entriesRemaining: number;
  active: Set<string>;
  budget: number;
};

const shell = /^(?:(?:ba|da|z|k|a)?sh|fish)$/;
const assignment = /^([A-Za-z_][A-Za-z_0-9]*)=(.*)$/s;
const variable = /^\$(?:\{([A-Za-z_][A-Za-z_0-9]*|\d+)\}|([A-Za-z_][A-Za-z_0-9]*|\d))/;
const maxSourceBytes = 256 * 1024;

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function copyFrame(frame: Frame): Frame {
  return { cwd: frame.cwd, variables: new Map(frame.variables) };
}

function identity(path: string, role: 'source' | 'cwd' = 'source'): string {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (role === 'cwd' && stat.isDirectory())
      return [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.uid, stat.gid].join(':');
    return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    return 'missing';
  }
}

function projectSource(path: string, state: Inspection): string | undefined {
  const generated = state.written.get(path);
  if (generated !== undefined) return generated;
  if (state.cache.has(path)) return state.cache.get(path);
  if (state.cache.size >= 32) return;
  state.cache.set(path, undefined);
  let fd: number | undefined;
  try {
    const physical = realpathSync(path);
    const within = relative(state.root, physical);
    if (!within || within === '..' || within.startsWith('../') || isAbsolute(within) ||
      within.split('/').some(part => part === '.git' || part === 'node_modules')) return;
    fd = openSync(physical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxSourceBytes) return;
    const buffer = Buffer.alloc(stat.size + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes !== stat.size) return;
    const content = buffer.subarray(0, bytes);
    const hash = digest(content);
    state.sources.set(path, JSON.stringify([physical, identity(physical), hash]));
    state.content.set(path, hash);
    if (content.includes(0)) return;
    const source = content.toString('utf8');
    state.cache.set(path, source);
    return source;
  } catch {
    // A missing or unreadable definition cannot supply any observed effects.
    state.sources.set(path, 'unreadable');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Scan evaluated words. Quoted command substitutions still execute, but quoted
 * semicolons, wildcard characters, and heredoc text do not introduce commands. */
function* tokens(command: string, frame: Frame, substitution: (command: string) => void): Generator<Token> {
  let word: Word | undefined;
  let quote = '';
  let heredoc: { stripTabs: boolean } | undefined;
  const delimiters: { value: string; stripTabs: boolean; quoted?: true }[] = [];
  const add = (value: string, glob = false) => {
    word ??= { value: '' };
    word.value += value;
    if (glob) word.glob = true;
  };
  const finish = () => {
    const value = word;
    word = undefined;
    if (value && heredoc) {
      delimiters.push({ value: value.value, stripTabs: heredoc.stripTabs, quoted: value.quoted });
      heredoc = undefined;
    }
    return value;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1];
    if (char === '\\' && quote !== "'" && (!quote || /[$`"\\\n]/.test(next ?? ''))) {
      if (next && next !== '\n') {
        add(next);
        if (heredoc && word) word.quoted = true;
      }
      index++;
      continue;
    }
    if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? '' : char;
      add('');
      if (word) word.quoted = true;
      continue;
    }
    if (quote !== "'" && !heredoc && (char === '`' || (char === '$' && next === '('))) {
      const arithmetic = char === '$' && command[index + 2] === '(';
      const start = index + (char === '$' ? 2 : 1);
      const end = substitutionEnd(command, start, char === '`');
      if (end !== undefined) {
        if (!arithmetic) substitution(command.slice(start, end));
        add(command.slice(index, end + 1));
        index = end;
        continue;
      }
    }
    if (char === '$' && quote !== "'" && !heredoc) {
      const match = variable.exec(command.slice(index));
      if (match) {
        const key = match[1] ?? match[2];
        add(key === 'PWD' ? frame.cwd : frame.variables.get(key) ?? match[0]);
        index += match[0].length - 1;
        continue;
      }
    }
    if (!quote) {
      if (char === '#' && !word) {
        const newline = command.indexOf('\n', index);
        if (newline < 0) return;
        index = newline - 1;
        continue;
      }
      const op = /^(?:&&|\|\||<<-|<<|>>|>\||&>|<>|>&|<&|[;\n|&()<>])/.exec(command.slice(index))?.[0];
      if (op || /\s/.test(char)) {
        const done = finish();
        const descriptor = op && /^[<>]/.test(op) && done && !done.quoted && /^\d+$/.test(done.value);
        if (done && !descriptor) yield done;
        if (op) {
          yield op;
          index += op.length - 1;
        }
        if (op === '<<' || op === '<<-') heredoc = { stripTabs: op === '<<-' };
        if (op === '\n') {
          for (const delimiter of delimiters.splice(0)) {
            let end: number;
            const start = index + 1;
            while (index < command.length) {
              end = command.indexOf('\n', index + 1);
              const line = command.slice(index + 1, end < 0 ? undefined : end);
              if ((delimiter.stripTabs ? line.replace(/^\t+/, '') : line) === delimiter.value) {
                const body = command.slice(start, index + 1);
                if (!delimiter.quoted) for (const nested of heredocSubstitutions(body)) substitution(nested);
                yield { value: delimiter.stripTabs ? body.replace(/^\t+/gm, '') : body };
                yield 'heredoc-end';
                index = end < 0 ? command.length : end;
                break;
              }
              index = end < 0 ? command.length : end;
            }
          }
        }
        continue;
      }
      if (char === '~' && !word && (next === '/' || !next || /\s/.test(next))) {
        add(frame.variables.get('HOME') ?? '~');
        continue;
      }
    }
    add(char, !quote && /[*?[]/.test(char));
  }
  const done = finish();
  if (done) yield done;
}

function substitutionEnd(command: string, start: number, backtick: boolean): number | undefined {
  let quote = '';
  let depth = 1;
  for (let index = start; index < command.length; index++) {
    const char = command[index];
    if (char === '\\' && quote !== "'") {
      index++;
    } else if (backtick) {
      if (char === '`') return index;
    } else if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? '' : char;
    } else if (!quote && char === '(') {
      depth++;
    } else if (!quote && char === ')' && --depth === 0) {
      return index;
    }
  }
}

function* heredocSubstitutions(body: string): Generator<string> {
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (char === '\\') {
      index++;
    } else if (char === '`' || body.startsWith('$(', index)) {
      const start = index + (char === '`' ? 1 : 2);
      const end = substitutionEnd(body, start, char === '`');
      if (end === undefined) continue;
      if (!body.startsWith('$((', index)) yield body.slice(start, end);
      index = end;
    }
  }
}

function record(state: Inspection, effect: ActionEffect, paths: string[] = []) {
  state.effects.push(effect);
  for (const path of paths) observeTarget(state, path);
}

function observeTarget(state: Inspection, path: string) {
  if (!isAbsolute(path)) return;
  let resolved = path;
  try {
    resolved = realpathSync(path);
  } catch {
    // Bind both absence and the containing directory when possible.
  }
  state.sources.set(path + '\0target', JSON.stringify([
    identity(path), resolved, identity(resolved), identity(dirname(path)),
  ]));
  if (resolved === path && identity(path) === 'missing' && /[*?[]/.test(path)) globPaths(path, state);
}

function segmentPattern(segment: string): RegExp {
  let pattern = '';
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index];
    if (char === '*') pattern += '.*';
    else if (char === '?') pattern += '.';
    else if (char === '[') {
      const end = segment.indexOf(']', index + 1);
      if (end === -1) pattern += '\\[';
      else {
        const characters = segment.slice(index + 1, end);
        pattern += '[' + characters.replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
        index = end;
      }
    } else pattern += char.replace(/[\\^$+?.()|{}]/g, '\\$&');
  }
  return new RegExp('^' + pattern + '$', 's');
}

/** Audit what exists at inspection time, with an overall directory-entry
 * budget shared by all patterns in the invocation. */
function globPaths(path: string, state: Inspection): string[] {
  const previous = state.globMatches.get(path);
  if (previous) return previous;
  const matches: string[] = [];
  state.globMatches.set(path, matches);
  if (!isAbsolute(path)) return matches;
  const firstPattern = path.search(/[*?[]/);
  if (firstPattern < 0) return matches;
  const anchor = dirname(path.slice(0, firstPattern) + '_');
  const segments = relative(anchor, path).split('/');

  function search(directory: string, index: number) {
    if (state.entriesRemaining < 1 || matches.length >= 128) return;
    const segment = segments[index];
    if (!segment) return;
    const match = (path: string) => {
      if (index + 1 < segments.length) search(path, index + 1);
      else if (identity(path) !== 'missing') {
        matches.push(path);
        observeTarget(state, path);
      }
    };
    if (!/[*?[]/.test(segment)) {
      match(join(directory, segment));
      return;
    }
    let cursor: ReturnType<typeof opendirSync> | undefined;
    try {
      const physical = realpathSync(directory);
      const expected = segmentPattern(segment);
      // Include listing identity as well as each matched object's own state.
      state.sources.set(directory + '\0listing', identity(physical));
      cursor = opendirSync(physical);
      while (state.entriesRemaining > 0 && matches.length < 128) {
        const entry = cursor.readSync();
        if (!entry) break;
        state.entriesRemaining--;
        if ((!entry.name.startsWith('.') || segment.startsWith('.')) && expected.test(entry.name)) {
          match(join(directory, entry.name));
        }
      }
    } catch {
      // An unreadable directory cannot establish any matches.
    } finally {
      cursor?.closeSync();
    }
  }
  search(anchor, 0);
  return matches;
}

function existingWords(state: Inspection, words: Word[], frame: Frame): string[] {
  return words.flatMap(word => {
    const path = targetPath(frame, word.value);
    return word.glob ? globPaths(path, state) : [path];
  });
}

function replacement(state: Inspection, path: string, smallerThanBytes?: number) {
  if (!isAbsolute(path)) return;
  observeTarget(state, path);
  try {
    const physical = realpathSync(path);
    const stat = lstatSync(physical, { bigint: true });
    if (stat.isFile() && (smallerThanBytes === undefined || stat.size > smallerThanBytes)) {
      const key = String(stat.dev) + ':' + String(stat.ino);
      if (!state.replacements.has(key)) state.replacements.set(key, physical);
    }
  } catch {
    // A new destination has no original contents to lose.
  }
}

function remove(state: Inspection, target: string, paths: string[] = []) {
  record(state, { kind: 'remove', irreversible: true, target }, paths);
}

function overwrite(state: Inspection, paths: string[]) {
  record(state, { kind: 'write', irreversible: true, broad: true, target: paths.join('、') }, paths);
}

function permission(state: Inspection, target: string, paths: string[] = []) {
  record(state, { kind: 'permission', privileged: true, target }, paths);
}

function targetPath(frame: Frame, word: string) {
  if (/^\$(?:\{|[A-Za-z_0-9@*])|^~[^/]/.test(word)) return word;
  return resolve(frame.cwd, word);
}

function argsWithoutFlags(args: Word[], optionValue: string[] = []): Word[] {
  const values: Word[] = [];
  let withFlags = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (withFlags && arg.value === '--') withFlags = false;
    else if (withFlags && optionValue.includes(arg.value)) index++;
    else if (!withFlags || !arg.value.startsWith('-') || arg.value === '-') values.push(arg);
  }
  return values;
}

function hasFlag(args: Word[], long: string, short?: string): boolean {
  for (const { value } of args) {
    if (value === '--') break;
    if ((long && (value === long || value.startsWith(long + '='))) ||
      (short && /^-[^-]/.test(value) && value.slice(1).includes(short))) return true;
  }
  return false;
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(realpathSync(path)).isDirectory();
  } catch {
    return false;
  }
}

function existingCopyOverlap(source: string, destination: string, state: Inspection, depth = 0): boolean {
  if (depth > 24 || state.entriesRemaining < 1 || identity(destination) === 'missing') return false;
  let cursor: ReturnType<typeof opendirSync> | undefined;
  try {
    if (!lstatSync(source).isDirectory() || !isDirectory(destination)) {
      observeTarget(state, destination);
      return true;
    }
    state.sources.set(source + '\0copy-listing', identity(source));
    state.sources.set(destination + '\0copy-listing', identity(destination));
    cursor = opendirSync(source);
    let overlap = false;
    while (state.entriesRemaining > 0) {
      const entry = cursor.readSync();
      if (!entry) break;
      state.entriesRemaining--;
      if (existingCopyOverlap(join(source, entry.name), join(destination, entry.name), state, depth + 1)) overlap = true;
    }
    return overlap;
  } catch {
    return false;
  } finally {
    cursor?.closeSync();
  }
}

function recursiveCopyOverwrites(sources: Word[], destination: string, frame: Frame, state: Inspection, slashCopiesContents: boolean) {
  let overlap = false;
  for (const word of sources) {
    for (const source of existingWords(state, [word], frame)) {
      const target = slashCopiesContents && word.value.endsWith('/') ? destination : join(destination, basename(source));
      if (existingCopyOverlap(source, target, state)) overlap = true;
    }
  }
  return overlap;
}

const importantPath = /^(?:\/etc(?:\/|$)|\/private\/etc(?:\/|$)|\/System(?:\/|$)|\/Library(?:\/|$))|\/(?:\.ssh|\.gnupg|\.aws|\.kube)(?:\/|$)|\/(?:\.git\/config|\.npmrc|\.netrc|\.env(?:\.[^/]+)?|authorized_keys|known_hosts|sudoers)$/;

function localEffects(name: string, args: Word[], frame: Frame, state: Inspection) {
  const values = argsWithoutFlags(args);
  const paths = values.map(word => targetPath(frame, word.value));
  const [first, second] = values.map(word => word.value);
  if (name === 'rm' || name === 'unlink' || name === 'rmdir' || name === 'shred') {
    if (paths.length && !(name === 'shred' && hasFlag(args, '--dry-run'))) {
      const observed = values.flatMap((word, index) => {
        const path = paths[index];
        if (!word.glob) return [path];
        const matches = globPaths(path, state);
        return matches.length > 0 && matches.length < 128 && state.entriesRemaining > 0 ? matches : [path];
      });
      const targets = Array.from(new Set(observed)).sort();
      remove(state, targets.join('、'), targets);
    }
  }
  if (name === 'find' && args.some(word => word.value === '-delete')) {
    const explicit = args.findIndex(word => /^[-!]/.test(word.value));
    const roots = args.slice(0, explicit).map(word => targetPath(frame, word.value));
    const root = roots[0] ?? frame.cwd;
    remove(state, root, [root]);
  }
  if ((name === 'chmod' || name === 'chown' || name === 'chgrp' || name === 'setfacl') && paths.length) {
    const acl = name === 'setfacl' || args.some(word => /^[-+]a(?:#)?$/.test(word.value));
    const targets = acl && name !== 'chmod' ? paths : paths.slice(1);
    const exposing = name === 'chmod' && /(?:^[0-7]{2}[2367]$|^[1-7][0-7]{3}$|(?:^|,)[oga]*[oa][ugoa]*[+=][^,]*[rwxs]|(?:^|,)[+=][^,]*[rws])/.test(first ?? '');
    if (acl || targets.some(path => importantPath.test(path)) || exposing ||
      (name !== 'chmod' && hasFlag(args, '--recursive', 'R'))) {
      if (targets.length) permission(state, targets.join('、'), targets);
    }
  }
  if (name === 'chflags' && first && /^(?:no)?(?:sunlnk|schg|sappnd)$/.test(first) && paths.length > 1) {
    permission(state, paths.slice(1).join('、'), paths.slice(1));
  }
  if (name === 'rsync' && !hasFlag(args, '--dry-run', 'n') && paths.length > 1) {
    const destination = paths[paths.length - 1];
    if (args.some(word => /^--delete(?:-|$)/.test(word.value)) ||
      ((hasFlag(args, '--recursive', 'r') || hasFlag(args, '--archive', 'a')) &&
        !hasFlag(args, '--backup', 'b') &&
        recursiveCopyOverwrites(values.slice(0, -1), destination, frame, state, true))) overwrite(state, [destination]);
  }
  if (['cp', 'mv', 'install'].includes(name) && !hasFlag(args, '--no-clobber', 'n') && paths.length > 1) {
    const destination = paths[paths.length - 1];
    const inputs = values.slice(0, -1);
    const recursive = hasFlag(args, '--recursive', 'R') || (name === 'cp' && hasFlag(args, '--archive', 'a'));
    if (!hasFlag(args, '--backup', 'b') && !hasFlag(args, '--interactive', 'i')) {
      if (recursive && isDirectory(destination)) {
        if (recursiveCopyOverwrites(inputs, destination, frame, state, process.platform === 'darwin')) overwrite(state, [destination]);
      } else if (isDirectory(destination)) {
        for (const source of existingWords(state, inputs, frame)) {
          if (identity(source) !== 'missing') replacement(state, join(destination, basename(source)));
        }
      } else if (inputs.length === 1 && existingWords(state, inputs, frame).some(source => identity(source) !== 'missing')) {
        replacement(state, destination);
      }
    }
    if (importantPath.test(destination)) permission(state, destination, [destination]);
  }
  if (['tee', 'truncate'].includes(name)) {
    const destinations = existingWords(state, argsWithoutFlags(args, ['-s', '--size', '-r', '--reference']), frame);
    const replacing = name !== 'tee' || !hasFlag(args, '--append', 'a');
    const sizeIndex = args.findIndex(word => word.value === '-s' || word.value === '--size');
    const size = sizeIndex < 0
      ? args.find(word => /^(?:--size=|-s).+/.test(word.value))?.value.replace(/^(?:--size=|-s)/, '')
      : args[sizeIndex + 1]?.value;
    const minimum = name === 'tee' ? 0 : size && /^\d+$/.test(size) ? Number(size) : undefined;
    if (replacing && !(name === 'truncate' && size?.startsWith('+'))) {
      for (const destination of destinations) replacement(state, destination, minimum);
    }
    for (const destination of destinations.filter(path => importantPath.test(path))) permission(state, destination, [destination]);
  }
  if (name === 'sed' || name === 'perl') {
    const inPlace = args.findIndex(word => word.value === '--in-place' || /^-[a-hj-z]*i$/.test(word.value));
    if (inPlace >= 0) {
      const flags = args.filter((word, index) => index !== inPlace + 1 || word.value !== '');
      const hasExpression = flags.some(word => ['-e', '-f', '--expression', '--file'].includes(word.value));
      const inputs = argsWithoutFlags(flags, ['-e', '-f', '--expression', '--file']).slice(hasExpression ? 0 : 1);
      const destinations = existingWords(state, inputs, frame);
      for (const destination of destinations) replacement(state, destination);
      for (const destination of destinations.filter(path => importantPath.test(path))) permission(state, destination, [destination]);
    }
  }
  if (name === 'dd') {
    const destination = args.find(word => word.value.startsWith('of='))?.value.slice(3);
    if (destination?.startsWith('/dev/')) overwrite(state, [destination]);
  }
  if (name === 'diskutil' && /^erase(?:Disk|Volume)?$/.test(first ?? '') && paths.length > 1) {
    overwrite(state, [values.at(-1)!.value]);
  }
  if ((name === 'git' || name === 'gh') && first) gitEffects(name, values, args, frame, state);
  if (name === 'kubectl' && first === 'delete' && second && !hasFlag(args, '--dry-run')) {
    remove(state, values.slice(1).map(word => word.value).join(' '));
  }
  if (name === 'aws' && ['s3', 's3api'].includes(first) && /^(?:rm|rb|delete-object(?:s)?|delete-bucket)$/.test(second ?? '') &&
    !hasFlag(args, '--dryrun')) remove(state, args.slice(2).map(word => word.value).join(' '));
}

function gitEffects(name: string, values: Word[], args: Word[], frame: Frame, state: Inspection) {
  const [action, subcommand] = values.map(word => word.value);
  if (name === 'gh' && action === 'repo') {
    const repo = values[2]?.value ?? frame.cwd;
    if (subcommand === 'delete') remove(state, repo);
    if (subcommand === 'edit' && args.some((word, index) =>
      word.value === '--visibility=public' || (word.value === '--visibility' && args[index + 1]?.value === 'public'))) {
      record(state, { kind: 'publish', public: true, sensitive: true, target: repo });
    }
    if (subcommand === 'add-collaborator' || subcommand === 'remove-collaborator') permission(state, repo);
  }
  if (name !== 'git') return;
  if (action === 'clean' && !hasFlag(args, '--dry-run', 'n') && !hasFlag(args, '--interactive', 'i')) {
    remove(state, frame.cwd, [frame.cwd]);
  }
  if (action === 'reset' && hasFlag(args, '--hard')) overwrite(state, [frame.cwd]);
  if (action === 'restore' && (!hasFlag(args, '--staged', 'S') || hasFlag(args, '--worktree', 'W'))) {
    const destinations = argsWithoutFlags(args.slice(1), ['--source', '-s']);
    const paths = existingWords(state, destinations, frame);
    if (destinations.some(word => word.value === '.' || word.value.startsWith(':/'))) overwrite(state, [frame.cwd]);
    else for (const path of paths) replacement(state, path);
  }
  if (action === 'push' && !hasFlag(args, '--dry-run', 'n')) {
    const deletes = hasFlag(args, '--delete', 'd') || values.slice(2).some(word => word.value.startsWith(':'));
    const forces = hasFlag(args, '--force', 'f') || hasFlag(args, '--force-with-lease') ||
      hasFlag(args, '--mirror') || values.slice(2).some(word => word.value.startsWith('+'));
    const target = values.slice(1).map(word => word.value).join(' ') || frame.cwd;
    if (deletes) remove(state, target);
    else if (forces) record(state, { kind: 'write', irreversible: true, broad: true, target });
  }
}

function analyzeSource(path: string, interpreter: string, frame: Frame, state: Inspection) {
  if (state.active.has(path) || state.active.size >= 8) return;
  const source = projectSource(path, state);
  if (source === undefined) return;
  const ext = /\.(sh|bash|zsh|ksh|mjs|cjs|js|py|ts)$/.exec(path)?.[1] ?? '';
  const shebang = /^#![^\n]*?\b(sh|bash|dash|zsh|ksh|node|python[\d.]*)\b/.exec(source)?.[1];
  const runtime = interpreter || shebang || (shell.test(ext) ? ext :
    /^(?:mjs|cjs|js|ts)$/.test(ext) ? 'node' : ext === 'py' ? 'python' : '');
  if (!runtime) return;
  state.active.add(path);
  try {
    if (shell.test(runtime)) walk(source, frame, state);
    else inlineEffects(runtime, source, frame, state);
  } finally {
    state.active.delete(path);
  }
}

function packageEffects(name: string, args: Word[], frame: Frame, state: Inspection) {
  const options = ['--prefix', '--dir', '-C', '--cwd'];
  const values = argsWithoutFlags(args, options);
  const [verb, script] = values.map(word => word.value);
  const lifecycle = verb === 'run' || verb === 'run-script' ? script : verb;
  if (verb === 'publish' && !hasFlag(args, '--dry-run')) {
    record(state, { kind: 'publish', public: true, sensitive: true, target: script ?? frame.cwd });
  }
  if (!lifecycle || hasFlag(args, '--ignore-scripts')) return;
  const directory = args.findIndex(word => options.includes(word.value));
  const inlineDirectory = args.find(word => options.some(option => word.value.startsWith(option + '=')));
  const location = directory < 0 ? inlineDirectory?.value.split('=').slice(1).join('=') : args[directory + 1]?.value;
  let cwd = location ? targetPath(frame, location) : frame.cwd;
  let path = join(cwd, 'package.json');
  while (cwd !== state.root && !relative(state.root, cwd).startsWith('..') && identity(path) === 'missing') {
    cwd = dirname(cwd);
    path = join(cwd, 'package.json');
  }
  const key = path + '\0' + lifecycle;
  if (state.active.has(key) || state.active.size >= 8) return;
  const source = projectSource(path, state);
  if (!source) return;
  let scripts: Record<string, unknown>;
  try {
    scripts = JSON.parse(source.replace(/^\uFEFF/, ''))?.scripts;
  } catch {
    return;
  }
  if (!scripts) return;
  state.active.add(key);
  try {
    const stages = name === 'npm' || name === 'yarn' ? ['pre' + lifecycle, lifecycle, 'post' + lifecycle] : [lifecycle];
    for (const stage of stages) {
      const scriptText = scripts[stage];
      if (typeof scriptText === 'string') walk(scriptText, { ...copyFrame(frame), cwd }, state);
    }
  } finally {
    state.active.delete(key);
  }
}

/** Static inspection of literal path arguments to common local filesystem APIs.
 * Strings and comments are lexed first so snippets quoted in logs or fixtures
 * never become effects. Runtime data flows are outside this inspection. */
function inlineEffects(runtime: string, source: string, frame: Frame, state: Inspection) {
  const python = runtime.startsWith('python');
  if (!python && !['node', 'bun', 'deno', 'tsx'].includes(runtime)) return;
  const pattern = python
    ? /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[\w$]+|[^\s]/g
    : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g;
  const lexical = Array.from(source.matchAll(pattern), match => match[0]).filter(word => !/^(?:\/\/|\/\*|#)/.test(word));
  const literal = (word?: string) => word && /^(?:'(?!'')|"(?!"")|`)/.test(word) &&
    !/[\\]|\$\{/.test(word.slice(1, -1)) ? word.slice(1, -1) : undefined;
  for (let index = 0; index < lexical.length - 2; index++) {
    const method = lexical[index];
    if (lexical[index + 1] !== '(') continue;
    let argument = literal(lexical[index + 2]);
    if (argument === undefined && python && lexical[index - 5] === 'Path' && lexical[index - 4] === '(' &&
      lexical[index - 2] === ')' && lexical[index - 1] === '.') {
      argument = literal(lexical[index - 3]);
    }
    if (argument === undefined) continue;
    const path = targetPath(frame, argument);
    const modulename = lexical[index - 2] ?? '';
    const imported = (name: string) => modulename === ')' && lexical[index - 5] === 'require' &&
      [name, 'node:' + name].includes(literal(lexical[index - 3]) ?? '');
    if (lexical[index - 1] === '.' &&
      (python && modulename === 'os' && method === 'system' ||
        !python && /^exec(?:Sync)?$/.test(method) && (modulename === 'child_process' || imported('child_process')))) {
      walk(argument, copyFrame(frame), state);
    }
    if ((python ? /^(?:remove|unlink|rmdir|rmtree)$/ :
      /^(?:rm(?:Sync)?|unlink(?:Sync)?|rmdir(?:Sync)?|remove(?:Sync)?)$/).test(method)) {
      // Match a qualified filesystem API, including familiar module aliases.
      const call = /^(?:fs|fsExtra|fsp|promises|Deno|os|shutil)$/.test(modulename) ||
        imported('fs') || imported('fs/promises') || (modulename === ')' && python && lexical[index - 5] === 'Path');
      if (call && lexical[index - 1] === '.')
        remove(state, path, [path]);
      else if (lexical.some((word, i) => word === method && /^['"](?:node:)?fs(?:\/promises)?['"]$/.test(lexical[i + 3] ?? '')))
        remove(state, path, [path]);
    }
    if (/^(?:chmod|chmodSync|chown|chownSync)$/.test(method) && importantPath.test(path)) permission(state, path, [path]);
  }
}

function shellFrame(frame: Frame, parameters: Word[]): Frame {
  const child = copyFrame(frame);
  for (const key of child.variables.keys()) {
    if (/^\d+$/.test(key)) child.variables.delete(key);
  }
  for (const [index, word] of parameters.entries()) child.variables.set(String(index), word.value);
  return child;
}

function inspectCommand(words: Word[], frame: Frame, state: Inspection, depth: number, input?: string) {
  if (!words.length || depth > 12) return;
  const [head, ...args] = words;
  const name = basename(head.value);
  const assigned = assignment.exec(head.value);
  if (assigned) {
    const firstCommand = words.findIndex(word => !assignment.test(word.value));
    const scoped = firstCommand < 0 ? frame : copyFrame(frame);
    for (const word of words.slice(0, firstCommand < 0 ? words.length : firstCommand)) {
      const value = assignment.exec(word.value)!;
      scoped.variables.set(value[1], value[2]);
    }
    if (firstCommand > 0) inspectCommand(words.slice(firstCommand), scoped, state, depth + 1, input);
    return;
  }
  if (['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', 'time', 'exec', 'nohup'].includes(name)) {
    inspectCommand(args, frame, state, depth + 1, input);
    return;
  }
  if (['command', 'builtin'].includes(name)) {
    if (args.some(arg => ['-v', '-V'].includes(arg.value))) return;
    inspectCommand(args.filter(word => word.value !== '--' && word.value !== '-p'), frame, state, depth + 1, input);
    return;
  }
  if (name === 'env') {
    const rest = argsWithoutFlags(args, ['-u', '--unset', '-C', '--chdir']);
    const firstWord = rest.find(word => !assignment.test(word.value));
    if (firstWord) {
      const scoped = copyFrame(frame);
      const directoryOption = args.findIndex(word => word.value === '-C' || word.value === '--chdir');
      if (directoryOption >= 0 && args[directoryOption + 1])
        scoped.cwd = targetPath(frame, args[directoryOption + 1].value);
      inspectCommand(args.slice(args.indexOf(firstWord)), scoped, state, depth + 1, input);
    }
    return;
  }
  if (name === 'cd') {
    const path = argsWithoutFlags(args)[0]?.value ?? frame.variables.get('HOME');
    if (path && !path.startsWith('$')) {
      const requested = targetPath(frame, path);
      try {
        frame.cwd = realpathSync(requested);
        state.sources.set(requested, identity(frame.cwd));
      } catch {
        state.sources.set(requested, 'missing');
      }
    }
    return;
  }
  if (name === 'export' || name === 'readonly') {
    for (const arg of args) {
      const item = assignment.exec(arg.value);
      if (item) frame.variables.set(item[1], item[2]);
    }
    return;
  }
  if (name === 'eval') {
    walk(args.map(word => word.value).join(' '), copyFrame(frame), state, depth + 1);
    return;
  }
  if (shell.test(name)) {
    const inline = args.findIndex(word => /^-[^-]*c/.test(word.value));
    if (inline >= 0 && args[inline + 1]) walk(args[inline + 1].value, shellFrame(frame, args.slice(inline + 2)), state, depth + 1);
    else if (input !== undefined) walk(input, copyFrame(frame), state, depth + 1);
    else {
      const script = argsWithoutFlags(args)[0];
      if (script) analyzeSource(targetPath(frame, script.value), name, shellFrame(frame, args.slice(args.indexOf(script))), state);
    }
    return;
  }
  if (['node', 'bun', 'deno', 'tsx'].includes(name) || /^python[\d.]*$/.test(name)) {
    const inline = args.findIndex(word => ['-c', '-e', '-p', '--eval', '--print', 'eval'].includes(word.value));
    if (inline >= 0 && args[inline + 1]) inlineEffects(name, args[inline + 1].value, frame, state);
    else if (input !== undefined && args.some(word => word.value === '-')) inlineEffects(name, input, frame, state);
    else {
      const script = args.find(word => /\.(?:[cm]?[jt]s|py)$/.test(word.value) && !word.glob);
      if (script) analyzeSource(targetPath(frame, script.value), name, frame, state);
    }
    return;
  }
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') {
    packageEffects(name, args, frame, state);
    return;
  }
  if (head.value === '.' || name === 'source') {
    if (args[0]) analyzeSource(targetPath(frame, args[0].value), 'sh', frame, state);
    return;
  }
  if (head.value.includes('/') && !head.glob) {
    analyzeSource(targetPath(frame, head.value), '', copyFrame(frame), state);
  }
  if (name === 'find') {
    const exec = args.findIndex(word => ['-exec', '-execdir', '-ok', '-okdir'].includes(word.value));
    if (exec >= 0) {
      const command = args.slice(exec + 1).filter(word => word.value !== ';' && word.value !== '+');
      const roots = args.slice(0, exec).filter(word => !word.value.startsWith('-'));
      const root = roots[0]?.value ?? '.';
      const findFrame = { ...frame, cwd: targetPath(frame, root) };
      inspectCommand(command.map(word => word.value === '{}' ? { value: '.', glob: true } : word), findFrame, state, depth + 1);
    }
  }
  if (name === 'xargs') {
    const child = argsWithoutFlags(args, ['-I', '-n', '-P', '-s', '-L', '-d', '-E', '-a',
      '--replace', '--max-args', '--max-procs', '--max-chars', '--max-lines', '--delimiter', '--eof', '--arg-file']);
    const start = args.indexOf(child[0]);
    if (start >= 0) {
      const additions = input?.trim().split(/\s+/).filter(Boolean).map(value => ({ value })) ?? [];
      const command = args.slice(start);
      if (command.length === 1 && ['rm', 'unlink', 'rmdir'].includes(basename(command[0].value)) && !additions.length) {
        remove(state, frame.cwd, [frame.cwd]);
      } else inspectCommand([...command, ...additions], frame, state, depth + 1);
    }
    return;
  }
  if (name === 'git' && args[0]?.value === '-C' && args[1]) {
    inspectCommand([head, ...args.slice(2)], { ...frame, cwd: targetPath(frame, args[1].value) }, state, depth + 1);
    return;
  }
  localEffects(name, args, frame, state);
}

function pipeInput(words: Word[]): string | undefined {
  const [head, ...args] = words.map(word => word.value);
  if (head === 'echo' && args.every(arg => !arg.startsWith('-'))) return args.join(' ') + '\n';
  if (head !== 'printf' || !args.length) return;
  const [format, ...values] = args;
  if (format === '%s' || format === '%s\\n') return values.join(format === '%s' ? '' : '\n');
  if (!format.includes('%')) return format.replace(/\\n/g, '\n');
}

function reviewRedirects(redirects: [string, Word][], words: Word[], frame: Frame, state: Inspection, input?: string) {
  const command = words[0] && basename(words[0].value);
  for (const [op, word] of redirects) {
    const destination = targetPath(frame, word.value);
    if (op === '<' && command && shell.test(command)) input = projectSource(destination, state);
    const truncates = op === '>' || op === '>|' || op === '&>';
    if (!truncates && op !== '>>') continue;
    if (importantPath.test(destination)) permission(state, destination, [destination]);
    if (!truncates) continue;
    if (word.glob) {
      const observed = globPaths(destination, state);
      if (observed.length === 1) replacement(state, observed[0], 0);
      else if (!observed.length) replacement(state, destination, 0);
    } else replacement(state, destination, 0);
    if (!word.glob && destination.startsWith(state.root + '/')) {
      const output = command === 'cat' && words.length === 1 ? input : pipeInput(words);
      if (output !== undefined && output.length <= maxSourceBytes) {
        state.written.set(destination, output);
        state.sources.set(destination + '\0redirect', identity(destination));
      }
    }
  }
  return input;
}

function walk(command: string, frame: Frame, state: Inspection, depth = 0) {
  if (depth > 12 || state.budget < command.length) return;
  state.budget -= command.length;
  let words: Word[] = [];
  const groups: Frame[] = [];
  let redirects: [string, Word][] = [];
  let pending = '';
  let input: string | undefined;
  let piped = false;
  let document: { words: Word[]; frame: Frame; redirects: [string, Word][] } | undefined;
  for (const item of tokens(command, frame, nested => walk(nested, copyFrame(frame), state, depth + 1))) {
    if (typeof item !== 'string') {
      if (pending) redirects.push([pending, item]);
      else words.push(item);
      pending = '';
      continue;
    }
    if (item === 'heredoc-end') {
      if (document && words[0]) {
        const body = reviewRedirects(document.redirects, document.words, document.frame, state, words[0].value);
        inspectCommand(document.words, document.frame, state, depth + 1, body);
      }
      words = [];
      document = undefined;
      continue;
    }
    if (/^[<>]|^&>/.test(item)) {
      pending = item;
      continue;
    }
    if (redirects.some(([op]) => op === '<<' || op === '<<-')) document = { words, frame: copyFrame(frame), redirects };
    else {
      input = reviewRedirects(redirects, words, frame, state, input);
      inspectCommand(words, piped || item === '|' || item === '&' ? copyFrame(frame) : frame, state, depth, input);
    }
    input = item === '|' ? pipeInput(words) : undefined;
    piped = item === '|';
    if (item === '(') groups.push(copyFrame(frame));
    if (item === ')') {
      const parent = groups.pop();
      if (parent) Object.assign(frame, parent);
    }
    words = [];
    redirects = [];
    pending = '';
  }
  input = reviewRedirects(redirects, words, frame, state, input);
  inspectCommand(words, piped ? copyFrame(frame) : frame, state, depth, input);
}

function physicalDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Keep the requested directory and let dispatch enforce workspace access.
    return resolve(path);
  }
}

export function inspectShell(command: string, cwd: string, options?: {
  workspace?: string;
  home?: string | null;
  tmpdir?: string | null;
  portableTemp?: boolean;
}):
  { effects: ActionEffect[]; version: string; projectVersion: string } {
  const directory = physicalDirectory(cwd);
  const root = options?.workspace ? physicalDirectory(options.workspace) : directory;
  const state: Inspection = {
    root, effects: [], sources: new Map(),
    content: new Map(), cache: new Map(), written: new Map(), replacements: new Map(),
    globMatches: new Map(), entriesRemaining: 2048, active: new Set(), budget: 2 * maxSourceBytes,
  };
  const variables = new Map<string, string>();
  const home = options?.home === undefined ? process.env.HOME : options.home ?? '';
  const tmpdir = options?.tmpdir === undefined ? process.env.TMPDIR : options.tmpdir ?? '';
  if (home !== undefined) variables.set('HOME', home);
  if (tmpdir !== undefined) variables.set('TMPDIR', tmpdir);
  walk(command, { cwd: directory, variables }, state);
  if (state.replacements.size >= broadOverwriteTargetCount) overwrite(state, Array.from(state.replacements.values()).sort());
  const effects = Array.from(new Map(state.effects.map(effect => [JSON.stringify(effect), effect])).values());
  // A sibling job writing a file changes the directory timestamps, not the
  // working directory. Keep full versions for scripts, targets and effects.
  if (!state.sources.has(directory))
    state.sources.set(directory, identity(directory, state.sources.size || effects.length ? 'source' : 'cwd'));
  const temp = options?.portableTemp && tmpdir ? resolve(tmpdir) : undefined;
  const withinProject = (path: string) => {
    if (temp && (path === temp || path.startsWith(temp + '/'))) return '$TMPDIR/' + relative(temp, path);
    return path === root ? '.' : path.startsWith(root + '/') ? './' + relative(root, path) : path;
  };
  const portableEffects = effects.map(effect => ({
    ...effect, target: effect.target.split('、').map(withinProject).join('、'),
  }));
  const portableSources = Array.from(state.content, ([path, hash]) => [withinProject(path), hash]).sort();
  const projectVersion = digest(JSON.stringify([withinProject(directory), command, portableEffects, portableSources]));
  const version = digest(JSON.stringify([directory, command, effects, Array.from(state.sources).sort(), projectVersion]));
  return { effects, version, projectVersion };
}

export function shellEffects(command: string, cwd: string): ActionEffect[] {
  return inspectShell(command, cwd).effects;
}
