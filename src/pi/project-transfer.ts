import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import type { StoredSession } from './catalog';

type Directory = { path: string; dev: string; ino: string; created: string };
export type ProjectTransfer = {
  sessionId: string;
  current: Directory;
  previous: Directory;
};

function identify(path: string): Directory {
  if (!isAbsolute(path) || realpathSync.native(path) !== path) throw Error('项目路径已变化，请重新选择。');
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory()) throw Error('项目目录不可用。');
  return { path, dev: String(info.dev), ino: String(info.ino), created: String(info.birthtimeNs) };
}

function same(directory: Directory) {
  try {
    const now = identify(directory.path);
    return now.dev === directory.dev && now.ino === directory.ino && now.created === directory.created;
  } catch { return false; }
}

function overlaps(a: string, b: string) {
  const contains = (base: string, path: string) => {
    const part = relative(base, path);
    return part !== '..' && !part.startsWith('../') && !isAbsolute(part);
  };
  return contains(a, b) || contains(b, a);
}

export function transferEligible(s: StoredSession) {
  return s.kind === 'chat' && s.temporary === false && !s.archived && !s.parentId && !s.taskId && !s.takeover &&
    !s.managed && !s.isChild && !s.delegationRoot && !s.projectDiagnosis && !s.privateAssignmentHistory &&
    !s.detachedAssignment && !s.reclaimedFork && !s.sideHistoryEnd && !s.readFiles && !s.personalHome;
}

/** A single adjacent pair, never a growing set of visited projects. */
export function prepareTransfer(s: StoredSession, destination: string, profile: string): ProjectTransfer {
  if (!transferEligible(s)) throw Error('只能移动独立的普通项目会话。');
  const current = identify(destination);
  const previous = identify(s.workspace);
  if (overlaps(current.path, previous.path) || (current.dev === previous.dev && current.ino === previous.ino))
    throw Error('两个项目相同或相互包含，请使用普通切换项目。');
  if ([current, previous].some(d => overlaps(profile, d.path) || overlaps(profile + ' Projects', d.path)))
    throw Error('临时目录、应用数据和个人助理项目不能参与移动。');
  if (s.projectTransfer && !currentTransfer(s)) throw Error('当前项目身份已变化，请重新选择项目。');
  return { sessionId: s.id, current, previous };
}

export function currentTransfer(s: StoredSession) {
  const pair = s.projectTransfer;
  return pair && transferEligible(s) && pair.sessionId === s.id && pair.current?.path === s.workspace &&
    typeof pair.previous?.path === 'string' && !overlaps(s.workspace, pair.previous.path) &&
    same(pair.current) ? pair : undefined;
}

export function currentAvailable(pair: ProjectTransfer) {
  return same(pair.current);
}

export function previousAvailable(pair: ProjectTransfer) {
  return currentAvailable(pair) && same(pair.previous);
}
