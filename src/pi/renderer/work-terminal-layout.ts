export type TerminalOwner = { id: string; workspace: string };
export type TerminalVisibility = 'closed' | 'open' | 'hidden';
export type TerminalPlacement = 'bottom' | 'right';

export type TerminalLayout = {
  visibility: TerminalVisibility;
  placement: TerminalPlacement;
  bottomHeight: number;
  rightWidth: number | undefined;
  // An explicit open permits one shell start, even if the renderer remounts the panel.
  launch?: { claimed: boolean };
};

export const bottomTerminalSize = { min: 140, max: 480, default: 235 };
const closedLayout: TerminalLayout = {
  visibility: 'closed', placement: 'bottom', bottomHeight: bottomTerminalSize.default, rightWidth: undefined,
};

export const terminalOwnerKey = ({ id, workspace }: TerminalOwner) => JSON.stringify([id, workspace]);
export type TerminalLayouts = ReadonlyMap<string, TerminalLayout>;

export function terminalLayout(layouts: TerminalLayouts, owner?: TerminalOwner): TerminalLayout {
  return (owner && layouts.get(terminalOwnerKey(owner))) ?? closedLayout;
}

export function setTerminalLayout(
  layouts: TerminalLayouts,
  owner: TerminalOwner,
  change: Partial<Omit<TerminalLayout, 'launch'>>,
): TerminalLayouts {
  const previous = terminalLayout(layouts, owner);
  const next = { ...previous, ...change };
  if (previous.visibility === 'closed' && next.visibility === 'open') next.launch = { claimed: false };
  if (next.visibility === 'closed') next.launch = undefined;
  if (change.bottomHeight !== undefined)
    next.bottomHeight = Math.max(bottomTerminalSize.min, Math.min(bottomTerminalSize.max, Math.round(change.bottomHeight)));
  if (next.visibility === previous.visibility && next.placement === previous.placement &&
      next.bottomHeight === previous.bottomHeight && next.rightWidth === previous.rightWidth) return layouts;
  return new Map(layouts).set(terminalOwnerKey(owner), next);
}

export function pruneTerminalLayouts(layouts: TerminalLayouts, owners: readonly TerminalOwner[]): TerminalLayouts {
  const keys = new Set(owners.map(terminalOwnerKey));
  const entries = [...layouts].filter(([key]) => keys.has(key));
  return entries.length === layouts.size ? layouts : new Map(entries);
}

export function claimTerminalLaunch(launch?: TerminalLayout['launch']): boolean {
  if (!launch || launch.claimed) return false;
  launch.claimed = true;
  return true;
}

// The host's exit event also reports failures while terminating the process tree.
export function readTerminalExit(data: string): { state: 'exited' | 'error'; detail: string } {
  if (/^\d+$/.test(data)) return { state: 'exited', detail: `退出码 ${data}` };
  if (data === '已关闭') return { state: 'exited', detail: '' };
  return { state: 'error', detail: '进程状态未知' };
}
