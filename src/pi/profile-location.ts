import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

declare const __FRIEND_PRODUCT_NAME__: string;
export const productName =
  typeof __FRIEND_PRODUCT_NAME__ === 'string' ? __FRIEND_PRODUCT_NAME__ : 'Friend';
export const computerUseBundleName = productName + ' Computer Use.app';

export const priorProduct = 'Forest Pi';
const previousDatabase = 'forest-pi.sqlite';
const database = 'friend-pi.sqlite';

// Pi stores absolute transcript/workspace paths. Use the existing root in place rather
// than moving user data or silently creating an empty profile on an app update.
export function profileDirectory(support: string, explicit?: string) {
  if (productName !== 'Friend') {
    // Keep the candidate namespace even with inherited release profile variables.
    if (explicit && isAbsolute(explicit) && basename(explicit) === productName) return explicit;
    return join(support, productName);
  }
  if (explicit) return explicit;
  const current = join(support, 'Friend');
  const previous = join(support, priorProduct);
  const hasState = (dir: string) => existsSync(join(dir, database)) ||
    existsSync(join(dir, previousDatabase)) || existsSync(join(dir, 'pi-settings', 'model-settings.json'));
  return !hasState(current) && hasState(previous) ? previous : current;
}

export function databaseFile(root: string) {
  const next = join(root, database);
  const old = join(root, previousDatabase);
  return !existsSync(next) && existsSync(old) ? old : next;
}
