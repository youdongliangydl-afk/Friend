import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { InstalledSkill, SkillRef } from '../core/skills';

const maxInstalledPerScope = 16;

type SkillPackage = Pick<InstalledSkill, 'name' | 'description' | 'sha256'> & { instructions: string; source: string };
type Row = Record<string, SQLOutputValue>;

export const skillSchema = `
  CREATE TABLE IF NOT EXISTS desktop_skills (
    projectId TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    instructions TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    source TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    PRIMARY KEY (projectId, name)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS desktop_skill_versions (
    projectId TEXT NOT NULL,
    name TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    instructions TEXT NOT NULL,
    PRIMARY KEY (projectId, name, sha256)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS archive_skill_update BEFORE UPDATE OF sha256 ON desktop_skills
  WHEN OLD.sha256 <> NEW.sha256
  BEGIN
    INSERT OR IGNORE INTO desktop_skill_versions VALUES (OLD.projectId, OLD.name, OLD.sha256, OLD.instructions);
  END;
  CREATE TRIGGER IF NOT EXISTS archive_skill_removal BEFORE DELETE ON desktop_skills
  BEGIN
    INSERT OR IGNORE INTO desktop_skill_versions VALUES (OLD.projectId, OLD.name, OLD.sha256, OLD.instructions);
  END;`;

function ref(row: Row): SkillRef {
  return { name: String(row.name), sha256: String(row.sha256), scope: 'global' };
}

function info(row: Row): InstalledSkill {
  return { ...ref(row), description: String(row.description), enabled: row.enabled === 1 };
}

export class SkillStore {
  constructor(private readonly db: DatabaseSync) {}

  installed(projectId: '' = ''): InstalledSkill[] {
    return this.db.prepare(`
      SELECT name, description, sha256, enabled FROM desktop_skills WHERE projectId=? ORDER BY name
    `).all(projectId).map(info);
  }

  library() {
    return this.db.prepare(`
      SELECT name, description, sha256, enabled, source='friend:work' AS editable
      FROM desktop_skills WHERE projectId='' ORDER BY enabled DESC, name
    `).all().map(row => ({ ...info(row), editable: row.editable === 1 }));
  }

  toggle(name: string, hash: string, enabled: boolean) {
    const changed = this.db.prepare(`
      UPDATE desktop_skills SET enabled=? WHERE projectId='' AND name=? AND sha256=?
    `).run(Number(enabled), name, hash);
    if (!changed.changes) throw Error('技能已变化，请刷新列表。');
  }

  available(): InstalledSkill[] {
    return this.installed().filter(skill => skill.enabled);
  }

  install(projectId: '' = '', skill: SkillPackage, expectedHash?: string): InstalledSkill {
    const saved = this.db.prepare(`
      INSERT INTO desktop_skills (projectId, name, description, sha256, instructions, source)
      SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM desktop_skills WHERE projectId=?) < ?
        OR EXISTS (SELECT 1 FROM desktop_skills WHERE projectId=? AND name=?)
      ON CONFLICT (projectId, name) DO UPDATE SET
        description=excluded.description, sha256=excluded.sha256, instructions=excluded.instructions
      WHERE desktop_skills.source=excluded.source
        AND (excluded.source <> 'friend:work' OR desktop_skills.sha256=?)
      RETURNING name, description, sha256, enabled
    `).get(projectId, skill.name, skill.description, skill.sha256, skill.instructions, skill.source,
      projectId, maxInstalledPerScope, projectId, skill.name, expectedHash ?? null);
    if (!saved) {
      if (this.installed(projectId).some(row => row.name === skill.name)) throw new Error('此作用域已安装另一个同名 Skill');
      throw new Error('每个作用域最多安装 16 个 Skill');
    }
    return info(saved);
  }

  remove(projectId: '' = '', name: string, sha256: string): void {
    const removed = this.db.prepare('DELETE FROM desktop_skills WHERE projectId=? AND name=? AND sha256=?')
      .run(projectId, name, sha256);
    if (!removed.changes) throw new Error('Skill 已更新，请重新读取列表');
  }

  read(scope: '', skill: SkillRef): string | undefined {
    if (skill.scope !== 'global') return;
    const row = this.db.prepare(`
      SELECT instructions FROM desktop_skills WHERE projectId=? AND name=? AND sha256=?
      UNION ALL
      SELECT instructions FROM desktop_skill_versions WHERE projectId=? AND name=? AND sha256=?
      LIMIT 1
    `).get(scope, skill.name, skill.sha256, scope, skill.name, skill.sha256);
    return typeof row?.instructions === 'string' ? row.instructions : undefined;
  }

}
