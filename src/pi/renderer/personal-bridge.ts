import type { LocalDeskRequest, LocalDeskView } from '../local-desk-contract';
import type { PersonalBoardRequest, PersonalBoardResultFor } from '../personal-board-contract';
import type { ProjectFollowupRequest, ProjectFollowupView } from '../project-followup-contract';

// The only place the Personal board touches window.friendPi. A missing bridge simply
// disables the entry it belongs to; nothing here guesses at an unauthorized source.

type PersonalTasksApi = <R extends PersonalBoardRequest>(request: R) => Promise<PersonalBoardResultFor<R>>;
type LocalDeskApi = (request: LocalDeskRequest) => Promise<LocalDeskView>;

function bridge(): Record<string, unknown> | undefined {
  if (typeof window === 'undefined') return undefined;
  const host = (window as unknown as { friendPi?: unknown }).friendPi;
  return host && typeof host === 'object' ? (host as Record<string, unknown>) : undefined;
}

export function personalTasksApi(): PersonalTasksApi | undefined {
  const api = bridge()?.personalTasks;
  return typeof api === 'function' ? (api as PersonalTasksApi) : undefined;
}

export function localDeskApi(): LocalDeskApi | undefined {
  const api = bridge()?.localDesk;
  return typeof api === 'function' ? (api as LocalDeskApi) : undefined;
}

export function projectFollowupApi(): ((request: ProjectFollowupRequest) => Promise<ProjectFollowupView>) | undefined {
  const api = bridge()?.projectFollowup;
  return typeof api === 'function' ? api as (request: ProjectFollowupRequest) => Promise<ProjectFollowupView> : undefined;
}

/** Subscribes to host change events; without a bridge the listener simply never fires. */
export function onHostChanged(listener: () => void): () => void {
  const host = bridge();
  const changed = host?.changed;
  if (typeof changed !== 'function') return () => {};
  return (changed as (cb: (id?: string) => void) => () => void).call(host, () => listener());
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^.*Error: /, '').slice(0, 200) || '未知错误';
}
