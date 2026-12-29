import type { IPty } from 'node-pty';
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';

type PtyModule = typeof import('node-pty');
type PtyOptions = NonNullable<Parameters<PtyModule['spawn']>[2]>;

function loadPty(): PtyModule {
  if (process.platform === 'darwin' && (!process.versions.electron || process.defaultApp)) {
    const installed = dirname(require.resolve('node-pty/package.json'));
    const helper = join(installed, 'prebuilds', 'darwin-' + process.arch, 'spawn-helper');
    if (!(statSync(helper).mode & 0o100)) {
      // pi-build stages a runnable copy for source tests and Electron development.
      const dist = __filename.endsWith('.cts') ? join(__dirname, '../../dist-pi') : __dirname;
      return require(join(dist, 'dev-pty'));
    }
  }
  return require('node-pty');
}

// Keep the native binding out of app startup.
let pty: PtyModule | undefined;
export function spawnPty(file: string, args: string[], options: PtyOptions): IPty {
  pty ??= loadPty();
  return pty.spawn(file, args, options);
}
