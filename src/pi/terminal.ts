import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { IDisposable, IPty } from 'node-pty';
import type { Session, TerminalTaskSummary } from './shared';
import { spawnPty } from './pty-loader.cjs';

type TerminalEvent = 'data' | 'exit';
type ProcessIdentity = { pid: number; parent: number; tty: string; start: string; state: string };
type Terminal = {
  pty: IPty;
  root: ProcessIdentity;
  workspace: string;
  busySince?: number;
  owned: Map<number, ProcessIdentity>;
  listeners: IDisposable[];
  exitCode?: number;
  closing?: Promise<void>;
};

function processSnapshot(): Map<number, ProcessIdentity> {
  const output = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,tty=,lstart=,stat='], {
    encoding: 'utf8',
    timeout: 1000,
    env: { LC_ALL: 'C' },
  });
  const processes = new Map<number, ProcessIdentity>();
  for (const line of output.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 9) continue;
    const pid = Number(fields[0]);
    processes.set(pid, {
      pid,
      parent: Number(fields[1]),
      tty: fields[2],
      start: fields.slice(3, 8).join(' '),
      state: fields[8],
    });
  }
  return processes;
}

function sameProcess(known: ProcessIdentity | undefined, current: ProcessIdentity | undefined): boolean {
  return !!known && !!current && known.start === current.start && !current.state.startsWith('Z');
}

function captureOwned(terminal: Terminal, snapshot: Map<number, ProcessIdentity>) {
  const root = snapshot.get(terminal.root.pid);
  const tty =
    sameProcess(terminal.root, root) && root && !['?', '??', '-'].includes(root.tty) ? root.tty : undefined;
  let previous: number;
  do {
    previous = terminal.owned.size;
    for (const row of snapshot.values()) {
      if (row.pid <= 1 || terminal.owned.has(row.pid)) continue;
      if (sameProcess(terminal.owned.get(row.parent), snapshot.get(row.parent)) || (tty && row.tty === tty)) {
        terminal.owned.set(row.pid, row);
      }
    }
  } while (previous !== terminal.owned.size);
}

function signalOwned(terminal: Terminal, snapshot: Map<number, ProcessIdentity>, signal: NodeJS.Signals) {
  for (const identity of terminal.owned.values()) {
    if (!sameProcess(identity, snapshot.get(identity.pid))) continue;
    try {
      process.kill(identity.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
}

async function stopOwned(terminal: Terminal) {
  let snapshot: Map<number, ProcessIdentity>;
  try {
    snapshot = processSnapshot();
  } catch (error) {
    if (terminal.exitCode === undefined) terminal.pty.kill('SIGKILL');
    throw error;
  }
  captureOwned(terminal, snapshot);
  try {
    // Freeze the process tree before collecting its children to stop concurrent forks.
    for (let pass = 0; pass < 4; pass++) {
      const count = terminal.owned.size;
      signalOwned(terminal, snapshot, 'SIGSTOP');
      snapshot = processSnapshot();
      captureOwned(terminal, snapshot);
      if (terminal.owned.size === count) break;
    }
    signalOwned(terminal, snapshot, 'SIGKILL');
  } catch (error) {
    signalOwned(terminal, snapshot, 'SIGCONT');
    throw error;
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const current = processSnapshot();
    if (![...terminal.owned.values()].some((identity) => sameProcess(identity, current.get(identity.pid))))
      return;
    await delay(25);
  }
  throw new Error('终端进程尚未完全退出，请重试关闭');
}

function shellEnvironment(shell: string): Record<string, string> {
  // Only traditional shell environment variables cross from the desktop process.
  const env: Record<string, string> = {
    HOME: process.env.HOME || homedir(),
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
    SHELL: shell,
    TERM: 'xterm-256color',
  };
  for (const name of ['USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function dimensions(cols: number, rows: number) {
  if (
    !Number.isInteger(cols) ||
    cols < 2 ||
    cols > 500 ||
    !Number.isInteger(rows) ||
    rows < 2 ||
    rows > 250
  ) {
    throw new Error('终端尺寸无效');
  }
}

/** A separate user-operated terminal for each authorized ordinary chat. */
export class PiTerminals {
  private readonly terminals = new Map<string, Terminal>();
  private tracker?: NodeJS.Timeout;
  private disposed = false;

  constructor(
    private readonly resolve: (id: string) => string,
    private readonly emit: (id: string, kind: TerminalEvent, data: string) => void,
    private readonly activityChanged?: () => void,
  ) {}

  start(id: string, cols: number, rows: number) {
    if (this.disposed) throw new Error('终端服务已关闭');
    dimensions(cols, rows);
    const workspace = this.resolve(id);
    if (this.terminals.has(id)) throw new Error('此会话已有终端，请先关闭');
    let cwd: string;
    try {
      cwd = realpathSync.native(workspace);
      if (!statSync(cwd).isDirectory()) throw new Error();
    } catch {
      throw new Error('工作区目录不可用');
    }
    const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
    // Zsh -f skips user startup files; the PTY receives no model or application credentials.
    const pty = spawnPty(shell, process.platform === 'darwin' ? ['-f'] : ['-i'], {
      cwd,
      env: shellEnvironment(shell),
      cols,
      rows,
      name: 'xterm-256color',
    });
    let root: ProcessIdentity | undefined;
    try {
      root = processSnapshot().get(pty.pid);
    } catch {}
    if (!root) {
      pty.kill('SIGKILL');
      throw new Error('无法核实终端进程');
    }
    const terminal: Terminal = { pty, root, workspace: cwd, owned: new Map([[root.pid, root]]), listeners: [] };
    this.terminals.set(id, terminal);
    terminal.listeners.push(
      pty.onData((data) => {
        if (this.terminals.get(id) !== terminal || terminal.closing) return;
        this.emit(id, 'data', data);
      }),
      pty.onExit(({ exitCode, signal }) => {
        terminal.exitCode = signal ? 128 + signal : exitCode;
        if (this.terminals.get(id) === terminal && !terminal.closing) {
          void this.close(id).catch(() => this.emit(id, 'exit', '终端关闭失败，请重试关闭'));
        }
      }),
    );
    // Remember observed children even if the shell naturally exits first.
    if (!this.tracker) {
      this.tracker = setInterval(() => {
        try {
          const snapshot = processSnapshot();
          let changed = false;
          for (const terminal of this.terminals.values()) {
            captureOwned(terminal, snapshot);
            if (terminal.closing) continue;
            // Reuse the existing PTY ownership check. A shell waiting at its prompt is idle.
            const busy = [...terminal.owned.values()].some(process => process.pid !== terminal.root.pid &&
              sameProcess(process, snapshot.get(process.pid)));
            if (busy === (terminal.busySince !== undefined)) continue;
            terminal.busySince = busy ? Date.now() : undefined;
            changed = true;
          }
          if (changed) this.activityChanged?.();
        } catch {}
      }, 750);
      this.tracker.unref();
    }
  }

  write(id: string, text: string) {
    if (typeof text !== 'string' || text.length > 1024 * 1024) throw new Error('终端输入无效');
    this.active(id).pty.write(text);
  }

  resize(id: string, cols: number, rows: number) {
    dimensions(cols, rows);
    this.active(id).pty.resize(cols, rows);
  }

  /** One row per busy interactive shell. Never collect the command line, terminal input or output. */
  tasks(sessions: Session[]): TerminalTaskSummary[] {
    const tasks: TerminalTaskSummary[] = [];
    for (const session of sessions) {
      const terminal = this.terminals.get(session.id);
      if (!terminal?.busySince || terminal.workspace !== session.workspace ||
          session.archived || session.kind !== 'chat' || session.taskId || session.isChild) continue;
      tasks.push({
        sessionId: session.id, sessionTitle: session.title, messageId: 'pty:' + session.id,
        interactive: true, command: '交互终端', startedAt: terminal.busySince, state: 'running',
      });
    }
    return tasks;
  }

  hasSession(id: string): boolean {
    return this.terminals.has(id);
  }

  private active(id: string) {
    const terminal = this.terminals.get(id);
    if (!terminal || terminal.closing || terminal.exitCode !== undefined) throw new Error('终端已关闭');
    return terminal;
  }

  async close(id: string): Promise<void> {
    const terminal = this.terminals.get(id);
    if (!terminal) return;
    if (terminal.closing) return terminal.closing;
    terminal.closing = (async () => {
      await stopOwned(terminal);
      this.terminals.delete(id);
      for (const listener of terminal.listeners) listener.dispose();
      if (!this.terminals.size) {
        clearInterval(this.tracker);
        this.tracker = undefined;
      }
      if (terminal.busySince !== undefined) this.activityChanged?.();
      this.emit(id, 'exit', terminal.exitCode === undefined ? '已关闭' : String(terminal.exitCode));
    })().finally(() => {
      terminal.closing = undefined;
    });
    return terminal.closing;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.terminals.keys()].map((id) => this.close(id)));
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.closeAll();
  }
}
