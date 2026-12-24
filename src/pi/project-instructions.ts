import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ProjectInstructionsStatus } from './shared';

export const PROJECT_INSTRUCTION_FILES = ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md'] as const;
export const MAX_PROJECT_INSTRUCTIONS_BYTES = 64 * 1024;

export interface ProjectInstructions {
  files: { path: string; content: string }[];
  warning?: string;
}

/** Load only a project-root instruction file. No parent/global discovery or other Pi resources are enabled. */
export function loadProjectInstructions(cwd: string): ProjectInstructions {
  let root: string;
  try {
    root = realpathSync.native(cwd);
  } catch {
    return { files: [], warning: '无法解析工作区目录，未加载。' };
  }
  const warnings: string[] = [];
  for (const name of PROJECT_INSTRUCTION_FILES) {
    const path = join(root, name);
    let fd: number | undefined;
    try {
      const before = lstatSync(path, { bigint: true });
      if (before.isSymbolicLink()) {
        warnings.push(`${name} 是符号链接，未加载。`);
        continue;
      }
      if (!before.isFile()) {
        warnings.push(`${name} 不是普通文件，未加载。`);
        continue;
      }
      // O_NOFOLLOW closes the lstat/read race: a file replaced with a symlink cannot be opened.
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) {
        warnings.push(`${name} 在读取前发生变化，未加载。`);
        continue;
      }
      if (info.nlink > 1n) {
        warnings.push(`${name} 存在硬链接，未加载。`);
        continue;
      }
      if (info.size > BigInt(MAX_PROJECT_INSTRUCTIONS_BYTES)) {
        warnings.push(`${name} 超过 64 KiB，未加载。`);
        continue;
      }
      const bytes = readFileSync(fd);
      if (bytes.length > MAX_PROJECT_INSTRUCTIONS_BYTES) {
        warnings.push(`${name} 超过 64 KiB，未加载。`);
        continue;
      }
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        warnings.push(`${name} 不是有效的 UTF-8 文本，未加载。`);
        continue;
      }
      if (content.includes('\0')) {
        warnings.push(`${name} 包含空字节，未加载。`);
        continue;
      }
      return {
        files: [{ path, content }],
        ...(warnings.length && { warning: warnings.join(' ') }),
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      warnings.push(`${name} 无法读取，未加载。`);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return { files: [], ...(warnings.length && { warning: warnings.join(' ') }) };
}

export function projectInstructionsStatus(cwd: string): ProjectInstructionsStatus {
  const loaded = loadProjectInstructions(cwd);
  const file = loaded.files[0];
  return {
    ...(file && { path: file.path, name: basename(file.path), bytes: Buffer.byteLength(file.content) }),
    ...(loaded.warning && { warning: loaded.warning }),
  };
}
