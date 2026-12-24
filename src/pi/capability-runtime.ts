import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const timeoutMs = 1000;
const outputBytes = 1024 * 1024;
let active = 0;

// Validate before serialization. JSON.stringify alone would silently discard
// undefined, normalize NaN to null, or run a user-supplied toJSON hook.
export function capabilityJson(value: unknown, bytes = 4 * 1024 * 1024): string {
  let nodes = 0;
  function visit(v: unknown, depth: number) {
    if (++nodes > 200_000 || depth > 64) throw new Error('JSON too deep or too many values');
    if (typeof v === 'string') {
      bytes -= Buffer.byteLength(v);
      if (bytes < 0) throw new Error('JSON too large');
      return;
    }
    if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return;
    if (!v || typeof v !== 'object') throw new Error('Expected finite JSON data');
    const hook = Object.getOwnPropertyDescriptor(v, 'toJSON');
    if (hook && (!('value' in hook) || typeof hook.value === 'function'))
      throw new Error('Unexpected JSON hook');
    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype) throw new Error('Expected plain JSON array');
      if (v.length > 200_000 || Object.keys(v).length !== v.length) throw new Error('Invalid JSON array');
      for (let i = 0; i < v.length; i++) {
        if (!Object.hasOwn(v, i)) throw new Error('Sparse JSON array');
        visit(Object.getOwnPropertyDescriptor(v, i)?.value, depth + 1);
      }
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== null && proto !== Object.prototype) throw new Error('Expected plain JSON object');
      for (const key of Object.keys(v)) {
        bytes -= Buffer.byteLength(key);
        if (bytes < 0) throw new Error('JSON too large');
        visit(Object.getOwnPropertyDescriptor(v, key)?.value, depth + 1);
      }
    }
  }
  const limit = bytes;
  visit(value, 0);
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > limit) throw new Error('JSON too large');
  return json;
}

export async function executeCapability(code: string, input: unknown, signal?: AbortSignal, path?: string) {
  signal?.throwIfAborted();
  if (active >= 4) throw new Error('Capability workers busy, retry shortly');
  const workerData = { code, input: capabilityJson(input), timeoutMs, outputBytes };
  const file =
    path ??
    (typeof __filename === 'string' && __filename.endsWith('.cjs')
      ? join(__dirname, 'capability-worker.mjs')
      : new URL('./capability-worker.ts', import.meta.url));
  const worker = new Worker(file, {
    workerData,
    resourceLimits: { maxOldGenerationSizeMb: 96 },
    execArgv: [],
  });
  active++;
  try {
    const json = await new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal!.reason);
      const timer = setTimeout(() => reject(new Error('Capability execution timed out')), timeoutMs + 2000);
      function cleanup() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
      signal?.addEventListener('abort', abort, { once: true });
      worker.once('error', (error) => {
        cleanup();
        reject(error);
      });
      worker.once('exit', (status) => {
        cleanup();
        reject(new Error('Capability worker stopped: ' + status));
      });
      worker.once('message', (message) => {
        cleanup();
        if (typeof message.json === 'string') resolve(message.json);
        else
          reject(
            new Error(/interrupted/.test(message.error) ? 'Capability execution timed out' : message.error),
          );
      });
    });
    const output: unknown = JSON.parse(json);
    capabilityJson(output, outputBytes);
    return output;
  } finally {
    await worker.terminate();
    active--;
  }
}
