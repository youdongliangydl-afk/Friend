import type { IPty } from 'node-pty';

type PtyModule = typeof import('node-pty');
type PtyOptions = NonNullable<Parameters<PtyModule['spawn']>[2]>;

// Keep the native binding out of app startup. The commonjs loader caches the first import.
export function spawnPty(file: string, args: string[], options: PtyOptions): IPty {
  const pty: PtyModule = require('node-pty');
  return pty.spawn(file, args, options);
}
