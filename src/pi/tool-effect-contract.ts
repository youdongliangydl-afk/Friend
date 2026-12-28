import { createHash } from 'node:crypto';
import { normalize } from 'node:path';
import type { ProjectChangeReceipt } from '../tools/project-integration';
import type { FileEffectProof } from '../tools/files';
import type { PiToolReceipt } from './tool-types';

export type ToolAuthority = {
  taskId: string;
  delegationId?: string;
  runId: string;
  authority: number;
};

export type EffectSpec = {
  previousProject?: true;
  tool: string;
  callId: string;
  target: string;
  signature: string;
};

export type EffectCommand =
  | ({ phase: 'reserve' } & EffectSpec)
  | { phase: 'staged'; operationId: string; proof: FileEffectProof }
  | ({ phase: 'receipt' } & EffectReceipt);

export type EffectReceipt = {
  operationId: string;
  tool: string;
  callId: string;
  status: PiToolReceipt['status'];
  digest: string;
  notApplied?: true;
  isolatedUnpublished?: true;
  projectHold?: ProjectChangeReceipt;
  /** A completed root build may be diagnosed independently. Never a retry grant. */
  finishedBuild?: string;
  integrated?: true;
};

export type EffectReply =
  | { kind: 'reserved'; operationId: string }
  | { kind: 'recorded' }
  | { kind: 'observed'; operationId: string; file?: string; hash?: string }
  | { kind: 'blocked'; status: 'unknown' | 'rejected' | 'superseded' | 'conflict'; error: string };

export type StagedEffect = (proof: FileEffectProof) => Promise<void>;

// The identifier is assigned by the host. Only opaque signatures, never model
// supplied operation IDs or argument bodies, travel on the intent channel.
export function effectDigest(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_key, item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        return Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        );
      }),
    )
    .digest('hex');
}

export const localEffects = new Set(['write', 'edit', 'run_shell', 'run_tests', 'mcp_call']);

export const fileEffectTarget = (path: string, previousProject?: true) =>
  effectDigest([previousProject ? 'previous-file' : 'file', path]);

export function effectSpec(tool: string, callId: string, args: Record<string, unknown>): EffectSpec {
  let input = args;
  let target: unknown = tool;
  if (tool === 'write' || tool === 'edit') {
    const path =
      typeof args.path === 'string'
        ? args.path.split('/').includes('..')
          ? args.path
          : normalize(args.path)
        : '';
    const { project, ...fields } = args;
    const previousProject = project === 'previous' ? true : undefined;
    input = { ...fields, path, ...(previousProject && { project }) };
    return { tool, callId, ...(previousProject && { previousProject }),
      target: fileEffectTarget(path, previousProject), signature: effectDigest([tool, input]) };
  } else if (tool === 'start_job' || tool === 'run_shell') {
    // Changing timeout or foreground/background transport does not change
    // the command being executed.
    const cwd = typeof args.cwd === 'string' ? normalize(args.cwd) : '.';
    input = { ...args, cwd };
    target = ['shell', cwd, args.command];
  } else if (tool === 'mcp_call') {
    target = [tool, args.server, args.tool];
  }
  return { tool, callId, target: effectDigest(target), signature: effectDigest([tool, input]) };
}

export function effectReceipt(receipt: PiToolReceipt): EffectReceipt | undefined {
  const { operationId, tool, callId, status } = receipt;
  if (typeof operationId !== 'string' || receipt.replayed) return;
  const change =
    tool === 'run_tests' || tool === 'run_shell'
      ? (receipt.projectChange as ProjectChangeReceipt | undefined)
      : undefined;
  return {
    operationId,
    tool,
    callId,
    status,
    digest: effectDigest(receipt),
    ...(tool === 'run_shell' &&
      status === 'error' &&
      !change &&
      !receipt.termination &&
      !receipt.signal &&
      receipt.cwd === '.' &&
      Number.isSafeInteger(receipt.exitCode) &&
      Number(receipt.exitCode) > 0 &&
      typeof receipt.command === 'string' &&
      receipt.command.length < 32 && { finishedBuild: receipt.command }),
    ...(status === 'conflict' &&
      change?.status === 'conflict' && {
        projectHold: {
          ...change,
          changes: change.changes.map(({ path, before, after, afterIdentity }) => ({
            path,
            before,
            after,
            afterIdentity,
          })),
        },
      }),
    ...(change?.status === 'integrated' && { integrated: true as const }),
    ...(change?.status === 'retained' && change.totalChanges === 0 && { isolatedUnpublished: true as const }),
    ...((tool === 'write' || tool === 'edit') && receipt.applied === false && { notApplied: true as const }),
  };
}
