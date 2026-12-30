import { existsSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

declare const __FRIEND_PRODUCT_NAME__: string;
export const productName =
  typeof __FRIEND_PRODUCT_NAME__ === 'string' ? __FRIEND_PRODUCT_NAME__ : 'Friend';
export const computerUseBundleName = productName + ' Computer Use.app';

export const priorProduct = 'Forest Pi';
const previousDatabase = 'forest-pi.sqlite';
const database = 'friend-pi.sqlite';

// Only the named Work preview update channel shares state. QA builds, explicit
// fixtures and the installed release never opt into this channel.
export const workProfile = 'Friend-Pi-work-preview';
const previousWorkProfile = 'Friend-Pi-work-1230-1454';
export function candidateDirectory(support: string, name: string, explicit?: string) {
  if (explicit && isAbsolute(explicit) && basename(explicit) === name) return explicit;
  if (!/^Friend-Pi-work-preview-\d{4}-\d{4}$/.test(name)) return join(support, name);
  const stable = join(support, workProfile);
  const prior = join(support, previousWorkProfile);
  // Keep the previous keychain service and absolute paths in place if configured.
  if (!existsSync(stable) && ['model-settings.json', 'preferences.json'].some(file =>
    existsSync(join(prior, 'pi-settings', file)))) return prior;
  return stable;
}

// Pi stores absolute transcript/workspace paths. Use the existing root in place rather
// than moving user data or silently creating an empty profile on an app update.
export function profileDirectory(support: string, explicit?: string) {
  if (productName !== 'Friend') {
    return candidateDirectory(support, productName, explicit);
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
