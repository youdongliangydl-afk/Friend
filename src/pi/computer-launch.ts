import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

export class ComputerStopUnknown extends Error {
  constructor() { super('已收回许可，尚未确认原生操作停止。请核对目标窗口，勿重复操作。'); }
}

// Send EOF to FriendBridge.connected immediately. Its peer can no longer
// authorize events, but must finish releasing held buttons before closing.
export function stopComputerInput(peer: Duplex, limit = 2000) {
  return new Promise<boolean>(resolve => {
    const finish = (ok: boolean) => {
      clearTimeout(timeout);
      peer.off('end', ended);
      peer.off('close', closed);
      peer.off('error', failed);
      resolve(ok);
    };
    const ended = () => finish(true);
    const failed = () => finish(false);
    const closed = () => finish(peer.readableEnded);
    const timeout = setTimeout(failed, limit);
    if (peer.readableEnded || peer.destroyed) return closed();
    peer.once('end', ended);
    peer.once('close', closed);
    peer.once('error', failed);
    try { peer.end(); } catch { failed(); }
  });
}

// The listen-only watcher emits one readiness line before its final JSON result.
// Wait for the complete line, even when the transport fragments or batches writes.
export function splitWatchReply(data: string, onReady: () => void) {
  const ready = '{"ready":true}\n';
  if (!data.startsWith(ready)) return data;
  onReady();
  return data.slice(ready.length);
}

// One short-lived LaunchServices instance per observation or action. No public port, role or action on argv.
export async function launchComputer(
  bundle: string,
  request: Record<string, unknown>,
  signal: AbortSignal,
  timeout: number,
  onReady?: () => void,
) {
  signal.throwIfAborted();
  const dir = await mkdtemp('/tmp/friend-cu-');
  const path = join(dir, 'bridge');
  const nonce = randomUUID();
  const server = createServer();
  const clients = new Set<Socket>();
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let claimed = false;
      let inputPeer: Socket | undefined, stopping = false;
      const cancelled = () => Error('本次电脑操作已取消。');
      const cancel = () => {
        if (!inputPeer) return reject(cancelled());
        if (stopping) return;
        stopping = true;
        clearTimeout(timer);
        void stopComputerInput(inputPeer).then(ok => reject(ok ? cancelled() : new ComputerStopUnknown()));
      };
      const timer = setTimeout(() => {
        if (request.action === 'ticketOpen' && inputPeer) cancel();
        else reject(Error('Friend Computer Use 响应超时，请核对窗口。'));
      }, timeout);
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      };
      const fail = () => { if (!stopping) reject(Error('无法连接 Friend Computer Use，请重新启动 Friend。')); };
      server.once('close', cleanup);
      server.once('error', fail);
      signal.addEventListener('abort', cancel, { once: true });
      server.on('connection', (client) => {
        if (claimed || signal.aborted) {
          client.destroy();
          return;
        }
        clients.add(client);
        let authorized = false;
        let data = '';
        client.setEncoding('utf8');
        client.on('data', (chunk) => {
          data += chunk;
          if (data.length > 2100000) {
            client.destroy();
            return;
          }
          if (!authorized) {
            if (!data.includes('\n') && data.length <= 36) return;
            if (claimed || data !== nonce + '\n' || signal.aborted) {
              client.destroy();
              return;
            }
            authorized = claimed = true;
            if (['foregroundInput', 'startForeground', 'noteAppend', 'ticketOpen', 'setText', 'press', 'focus'].includes(String(request.action)))
              inputPeer = client;
            data = '';
            client.write(JSON.stringify(request) + '\n');
          } else if (onReady) {
            data = splitWatchReply(data, onReady);
          }
        });
        client.on('error', () => {
          if (authorized) fail();
        });
        client.on('close', () => {
          clients.delete(client);
          if (!authorized || stopping) return;
          try {
            const value = JSON.parse(data);
            if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
            if (typeof value.error === 'string') return reject(Error(value.error.slice(0, 180)));
            resolve(value);
          } catch {
            fail();
          }
        });
      });
      server.listen(path, () => {
        if (signal.aborted) return cancel();
        const launch = spawn(
          '/usr/bin/open',
          ['-g', '-n', '--env', 'FRIEND_CU_TOKEN=' + nonce, '--env', 'FRIEND_CU_SOCKET=' + path, bundle],
          { stdio: 'ignore', env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' } },
        );
        launch.on('error', fail);
        launch.on('exit', (code) => {
          if (code !== 0 && !claimed) fail();
        });
      });
      if (signal.aborted) cancel();
    });
  } finally {
    for (const socket of clients) socket.destroy();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
