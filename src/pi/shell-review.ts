import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { validShellCommand, validShellCwd } from '../contracts';
import { SHELL_MAX_TIMEOUT_MS, shellRisk } from '../tools/shell';
import { ToolFailure } from './tool-execution';
import { criticalEffect } from './execution-approval';
import { inspectShell } from './execution-shell';
import type { ProjectSandbox } from '../tools/project-integration';

// Foreground and background calls must approve the same command and directory they dispatch.
export function reviewShell(root: string, command: string, cwd?: string, timeoutMs?: number) {
  if (!validShellCommand(command) || !validShellCwd(cwd)) throw new ToolFailure('无效的命令或工作目录。');
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > SHELL_MAX_TIMEOUT_MS)
  )
    throw new ToolFailure('timeoutMs 必须是 1000 到 86400000 之间的整数。', 'rejected');
  const risk = shellRisk(command);
  if (risk) throw new ToolFailure(risk.error, 'rejected', { ...risk });
  const requested = resolve(root, cwd ?? '.');
  const directory = realpathSync(requested);
  const within = relative(root, directory);
  if (within === '..' || within.startsWith('../') || isAbsolute(within))
    throw new ToolFailure('命令目录超出工作区。', 'rejected');
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory()) throw new ToolFailure('命令工作路径不是目录。');
  return {
    directory,
    verifiedCwd() {
      try {
        const current = lstatSync(directory, { bigint: true });
        if (realpathSync(requested) === directory && current.dev === stat.dev && current.ino === stat.ino)
          return within || '.';
      } catch { /* The reviewed directory no longer resolves. */ }
      throw new ToolFailure('工作目录已变化，请重新确认。', 'conflict');
    },
  };
}

/** Bind the original command sources and verify the executable copy, if staged. */
export function captureShellExecution(
  command: string,
  workspace: string,
  review: ReturnType<typeof reviewShell>,
  options: { isolated?: boolean; managed?: boolean; test?: boolean },
) {
  const sandboxed = options.isolated || options.managed;
  const inspectionOptions = {
    workspace,
    home: sandboxed ? workspace : options.test ? null : undefined,
    tmpdir: options.managed ? resolve(workspace, '.friend-task-scratch') : sandboxed ? workspace : options.test ? null : undefined,
    portableTemp: options.managed,
  };
  const initial = inspectShell(command, review.directory, inspectionOptions);
  return {
    executionVersion: initial.version,
    ...(initial.effects.some(criticalEffect) && { criticalEffectObserved: true }),
    verify(sandbox?: ProjectSandbox) {
      const cwd = review.verifiedCwd();
      if (inspectShell(command, review.directory, inspectionOptions).version !== initial.version)
        throw new ToolFailure('命令或项目脚本已变化，请重新确认。', 'conflict');
      if (sandbox && (sandbox.source !== workspace || inspectShell(command, resolve(sandbox.draft, cwd), {
        workspace: sandbox.draft, home: sandbox.draft, tmpdir: sandbox.scratch, portableTemp: true,
      }).projectVersion !== initial.projectVersion))
        throw new ToolFailure('项目副本的命令或脚本已变化，请重新确认。', 'conflict');
      return cwd;
    },
  };
}
