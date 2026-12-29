import type { DataClass } from './companion-contract';
import type { MacPolicy } from './doro-mac-policy';

export type DesktopChange = 'desktop' | 'perception' | undefined;

// Gate in-flight work as soon as a changed policy is committed. Revoking an
// image grant must not interrupt a separately authorized window control.
export function desktopPolicyChange(before: MacPolicy, after: MacPolicy): DesktopChange {
  if (before.control !== after.control || !!before.foreground !== !!after.foreground ||
      !!before.allowSensitive !== !!after.allowSensitive) return 'desktop';
  if (!!before.screenPerception !== !!after.screenPerception || before.visual !== after.visual)
    return 'perception';
}

export function desktopModelChange(before: readonly DataClass[], after: readonly DataClass[]): DesktopChange {
  const changed = (key: DataClass) => before.includes(key) !== after.includes(key);
  if (changed('apps') || changed('context') || changed('chat')) return 'desktop';
  if (changed('vision')) return 'perception';
}
