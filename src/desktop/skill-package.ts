import { lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { isMap, parseDocument } from 'yaml';
import { isSkillName, MAX_SKILL_BYTES } from '../core/skills';
import { WorkspaceFiles } from '../tools/files';

export function readSkillPackage(directory: string) {
  if (!isAbsolute(directory)) throw new Error('请选择实际的 Skill 文件夹');
  const selected = lstatSync(directory, { bigint: true });
  if (!selected.isDirectory()) throw new Error('请选择实际的 Skill 文件夹');
  const source = realpathSync.native(directory);
  const canonical = lstatSync(source, { bigint: true });
  if (selected.dev !== canonical.dev || selected.ino !== canonical.ino) throw new Error('Skill 文件夹已变化');
  let file: ReturnType<WorkspaceFiles['readText']>;
  try {
    file = new WorkspaceFiles(source, { canonicalRoot: true }).readText('SKILL.md', MAX_SKILL_BYTES);
  } catch {
    throw new Error('Skill 文件夹需要可读取的 SKILL.md 普通文本文件，大小上限为 16 KiB');
  }
  if (file.path !== 'SKILL.md') throw new Error('技能文件名须为 SKILL.md');
  return { ...parseSkillDocument(basename(source), file.content), sha256: file.hash, source };
}

export function parseSkillDocument(folder: string, content: string) {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!frontmatter) throw new Error('SKILL.md 须包含 YAML 前置字段');
  const document = parseDocument(frontmatter[1], { version: '1.2', strict: true, stringKeys: true, merge: false });
  if (document.errors.length || document.warnings.length || !isMap(document.contents)) throw new Error('SKILL.md 的 YAML 前置字段无效');
  const name = document.get('name');
  if (!isSkillName(name) || name !== folder) {
    throw new Error('Skill 名称须与文件夹同名，使用小写字母、数字和单个连字符，最多 64 个字符');
  }
  const description = document.get('description');
  if (typeof description !== 'string' || !description.trim() || description.length > 1024) {
    throw new Error('Skill 需要非空的 description，最多 1,024 个字符');
  }
  const instructions = content.slice(frontmatter[0].length).trim();
  if (!instructions) throw new Error('Skill 需要 Markdown 指令正文');
  return { name, description: description.replace(/\s+/g, ' ').trim(), instructions };
}
