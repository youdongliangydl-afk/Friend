import { lstatSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { PiCatalog, StoredSession } from './catalog';
import { projectCertificate, projectDirectoryCurrent } from './project-target';

const unavailable = '个人助理项目文件夹已移动或暂时不可用。请恢复原文件夹后重试。';

function ensureDirectory(path: string, exclusive = false) {
  if (exclusive || !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw Error(unavailable);
}

// Keep project files outside both the application data and temporary session trees.
// Never adopt a pre-existing directory as a fresh assistant's workspace.
export function bindPersonalHome(catalog: PiCatalog, owner: StoredSession) {
  const root = catalog.root;
  if (owner.kind !== 'assistant' || catalog.sessions.get(owner.id) !== owner ||
      !/^[a-zA-Z0-9-]+$/.test(owner.id) || !isAbsolute(root) || realpathSync.native(root) !== root)
    throw Error(unavailable);
  const base = root + ' Projects';
  const account = join(base, owner.id);
  const path = join(account, '个人助理');
  const prior = owner.personalHome;
  if (prior) {
    if (prior.path !== path || owner.delegationRoot !== path || !projectDirectoryCurrent(prior))
      throw Error(unavailable);
    return path;
  }
  ensureDirectory(base);
  ensureDirectory(account, true);
  let created = false;
  try {
    ensureDirectory(path, true);
    created = true;
    const certificate = projectCertificate(path);
    if (!certificate) throw Error(unavailable);
    const legacy = owner.delegationRoot && projectCertificate(owner.delegationRoot);
    const personalHome = { ...certificate, ...(legacy && { previous: legacy }) };
    // Persist together, without invalidating references held by queued work.
    const old = owner.delegationRoot;
    owner.personalHome = personalHome;
    owner.delegationRoot = path;
    try { catalog.save(owner); }
    catch (e) { delete owner.personalHome; owner.delegationRoot = old; throw e; }
    return path;
  } catch (e) {
    // Only remove our own empty directories. Never traverse user files.
    if (created) try { rmdirSync(path); } catch {}
    try { rmdirSync(account); } catch {}
    throw e;
  }
}
