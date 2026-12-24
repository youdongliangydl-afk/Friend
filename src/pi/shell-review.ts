import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { validShellCommand, validShellCwd } from '../contracts';
import { SHELL_MAX_TIMEOUT_MS, shellRisk } from '../tools/shell';
import { ToolFailure } from './tool-execution';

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
      const current = lstatSync(directory, { bigint: true });
      if (realpathSync(requested) !== directory || current.dev !== stat.dev || current.ino !== stat.ino)
        throw new ToolFailure('工作目录已变化，请重新确认。', 'conflict');
      return within || '.';
    },
  };
}
