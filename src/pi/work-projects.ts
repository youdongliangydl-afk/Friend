import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

type RecordEntry = { path: string; name: string; identity: string };
function identity(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!isAbsolute(path) || !info.isDirectory() || realpathSync.native(path) !== path)
    throw Error('项目目录已变化，请重新选择。');
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}
function projectName(value: string) {
  const name = typeof value === 'string' ? value.normalize('NFKC').trim() : '';
  if (!name || name.length > 40 || /[\\/:\x00-\x1f\x7f]/u.test(name) || /^\.+$/.test(name))
    throw Error('请输入有效的项目名，不能包含斜杠、冒号或控制字符。');
  return name;
}

export class WorkProjects {
  private readonly file: string;
  private entries: RecordEntry[] = [];
  private damaged = false;
  private picked?: { path: string; identity: string };
  constructor(private root: string, private home: string, private allowed: (path: string) => string) {
    this.file = join(root, 'work-projects.json');
    if (!existsSync(this.file)) return;
    try {
      const value = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!Array.isArray(value) || !value.every(item => typeof item?.path === 'string' &&
          typeof item.identity === 'string' && projectName(item.name) === item.name)) throw Error();
      this.entries = value;
    } catch { this.damaged = true; }
  }
  private check(path: string) {
    if (this.allowed(path) !== path || path === this.root || path.startsWith(this.root + '/'))
      throw Error('请选择项目文件夹。');
    return identity(path);
  }
  pick(path: string) { this.picked = { path, identity: this.check(path) }; }
  known(path: string) { return this.entries.some(item => item.path === path); }
  valid(path: string) {
    const item = this.entries.find(entry => entry.path === path);
    try { return !!item && this.check(path) === item.identity; } catch { return false; }
  }
  list() { return this.entries.map(({ path, name }) => ({path, name})); }
  create(value: string, chosen?: string) {
    if (this.damaged) throw Error('项目列表无法读取，请先恢复项目列表。');
    const name = projectName(value);
    let path: string;
    if (chosen !== undefined) {
      if (!this.picked || chosen !== this.picked.path || this.check(chosen) !== this.picked.identity)
        throw Error('请重新选择项目文件夹。');
      path = chosen;
    } else {
      let parent = realpathSync.native(this.home);
      for (const part of ['Friend', 'Projects']) {
        parent = join(parent, part);
        if (!lstatSync(parent, {throwIfNoEntry:false})) mkdirSync(parent, {mode:0o700});
        this.check(parent);
      }
      path = join(parent, name);
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw Error('同名文件夹已存在，请改名或选择已有文件夹。');
        throw e;
      }
      path = realpathSync.native(path);
    }
    const temp = this.file + '.' + randomUUID();
    try {
      const record = { path, name, identity: this.check(path) };
      const entries = [record, ...this.entries.filter(item => item.path !== path)];
      writeFileSync(temp, JSON.stringify(entries), {mode:0o600, flag:'wx'});
      renameSync(temp, this.file);
      this.entries = entries;
      this.picked = undefined;
      return path;
    } catch (error) {
      rmSync(temp, {force:true});
      if (chosen === undefined) try { rmdirSync(path); } catch { /* never remove contents */ }
      throw error;
    }
  }
}
