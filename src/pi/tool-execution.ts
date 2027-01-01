import type { Usage } from '@earendil-works/pi-ai';
import { Type, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { effectSpec, localEffects, type EffectReply, type StagedEffect } from './tool-effect-contract';
import { criticalEffect } from './execution-approval';
import { mcpActionEffects } from './execution-impact';
import { previousAvailable } from './project-transfer';
import { FileWriteNotApplied } from '../contracts';
import type { PiApprovalRequest, PiToolReceipt, PiToolsOptions } from './tool-types';

export const params = Type.Object;
export const strict = { additionalProperties: false };
// JSON Schema defaults to permitting the empty string. Keep positive bounds explicit.
export const text = (maxLength: number, minLength = 1) =>
  Type.String(minLength === 0 ? { maxLength } : { minLength, maxLength });
export const path = text(4096);
export const jsonObject = Type.Record(Type.String(), Type.Unknown());

type Outcome = {
  usage?: Usage;
  message: string;
  details?: Omit<PiToolReceipt, 'tool' | 'callId' | 'status'>;
  images?: { data: string; mimeType: string }[];
};

export class ToolFailure extends Error {
  constructor(
    message: string,
    readonly status: PiToolReceipt['status'] = 'error',
    readonly details?: Record<string, unknown>,
    readonly usage?: Usage,
  ) {
    super(message);
  }
}

/** Resolve a host interaction on cancellation even when the host fails to dismiss its prompt. */
export async function waitForHost<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason ?? new Error('Cancelled'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const answer = await Promise.race([operation(), cancelled]);
    signal.throwIfAborted();
    return answer;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function authorize(
  options: PiToolsOptions,
  request: PiApprovalRequest,
  signal: AbortSignal,
): Promise<void> {
  if (!options.authorize) throw new ToolFailure('没有可用的用户审批入口。', 'rejected');
  // Never let a host callback modify the proposal that will actually execute.
  const approved = await waitForHost(() => options.authorize!(structuredClone(request), signal), signal);
  if (approved !== true) throw new ToolFailure('用户拒绝此次操作。', 'rejected');
}

function readback(proof: Extract<EffectReply, { kind: 'observed' }>): Outcome {
  const { operationId, file, hash } = proof;
  return {
    message: JSON.stringify({ status: 'already_applied', path: file, sha256: hash, repeated: false }),
    details: { operationId, replayed: true, ...(file && { file, hash, afterHash: hash }) },
  };
}

export interface ToolFactory {
  <T extends TSchema>(
    name: string,
    description: string,
    schema: T,
    execute: (callId: string, input: Static<T>, signal: AbortSignal, staged?: StagedEffect, operationId?: string) => Promise<Outcome>,
    // Pi renders this summary in its tool index in addition to the full
    // function description. Keep detailed usage rules in the latter.
    promptSnippet?: string,
  ): void;
}

export function toolFactory(
  options: PiToolsOptions,
  allowed: (name: string) => boolean,
  tools: ToolDefinition[],
): ToolFactory {
  return function add(name, description, parameters, execute, promptSnippet = description) {
    if (!allowed(name)) return;
    tools.push({
      name,
      label: name,
      description,
      promptSnippet,
      parameters,
      executionMode: 'sequential',
      async execute(callId, input, providedSignal) {
        const signal = providedSignal ?? new AbortController().signal;
        let receipt: PiToolReceipt;
        let previous = false;
        let operationId: string | undefined;
        let usage: Usage | undefined;
        let message: string;
        let images: { data: string; mimeType: string }[] = [];
        try {
          signal.throwIfAborted();
          if (!allowed(name)) throw new ToolFailure('此回合没有该工具权限。', 'rejected');
          if (!Check(parameters, input)) throw new ToolFailure('工具参数不符合约定的 schema。');
          let replay: Outcome | undefined;
          let staged: StagedEffect | undefined;
          const args = input as Record<string, unknown>;
          if (name==='edit') options.editSeries?.check(callId,args);
          previous = !!options.projectTransfer && args.project === 'previous' &&
            ['read', 'list', 'grep', 'write', 'edit'].includes(name);
          // A registered read cannot waive the durable receipt for a structured high-risk action.
          const registeredMcpRead = name === 'mcp_call' &&
            options.registeredMcpRead?.(String(args.server), String(args.tool)) &&
            !mcpActionEffects(String(args.server), String(args.tool), args.arguments as Record<string, unknown>).some(criticalEffect);
          if (options.effect && localEffects.has(name) && !registeredMcpRead) {
            const spec = effectSpec(name, callId, args);
            const claim = await options.effect({ phase: 'reserve', ...spec }, signal);
            if (claim.kind === 'blocked') throw new ToolFailure(claim.error, claim.status);
            if (claim.kind === 'observed') replay = readback(claim);
            else if (claim.kind === 'reserved') {
              operationId = claim.operationId;
              staged = async proof => {
                const ack = await options.effect!({ phase: 'staged', operationId: claim.operationId, proof }, signal);
                if (ack.kind !== 'recorded') throw Error('文件写入凭证未获确认。');
              };
            } else throw new ToolFailure('工具执行意图未获确认。', 'rejected');
            if (name === 'mcp_call' && effectSpec(name, callId, args).signature !== spec.signature)
              throw new ToolFailure('操作对象或内容已变化，请重新确认。', 'conflict');
          }
          signal.throwIfAborted();
          const result = replay ?? await execute(callId, input, signal, staged, operationId);
          if (previous && !operationId && !previousAvailable(options.projectTransfer!))
            throw new ToolFailure('原项目目录已变化，无法显示结果。', 'conflict');
          receipt = { ...result.details, tool: name, callId, status: 'ok' };
          message = result.message;
          usage = result.usage;
          images = result.images ?? [];
        } catch (error) {
          if (error instanceof ToolFailure) usage = error.usage;
          const details = error instanceof ToolFailure ? error.details : undefined;
          const status =
            error instanceof ToolFailure
              ? error.status
              : error instanceof FileWriteNotApplied
                ? error.code
                : signal.aborted
                  ? 'cancelled'
                  : 'error';
          message = error instanceof Error ? error.message : String(error);
          receipt = { ...details, tool: name, callId, status, error: message };
        }
        try {
          if (previous) receipt.priorWorkspace = true;
          if (operationId) receipt.operationId = operationId;
          const recorded = await options.onReceipt?.(structuredClone(receipt));
          if (recorded?.kind === 'observed') {
            const result = readback(recorded);
            receipt = { ...result.details, tool: name, callId, status: 'ok' };
            message = result.message;
          } else if (recorded?.kind === 'blocked') {
            message = receipt.status === 'ok' ? recorded.error : message + '\n' + recorded.error;
            receipt = { ...receipt, status: recorded.status, error: message };
          }
        } catch (error) {
          // Returning a successful write without its required host-side receipt would be misleading.
          const errorMessage =
            '宿主无法保存工具回执：' + (error instanceof Error ? error.message : String(error));
          receipt = { ...receipt, status: 'unknown', error: errorMessage };
          message = `${message}\n${errorMessage}`;
        }
        options.editSeries?.finish(receipt);
        if (previous) {
          // The old project's relative paths must never become links, rollback
          // targets or evidence for same-named files in the current project.
          receipt.priorWorkspace = true;
          if (receipt.status === 'ok') message = JSON.stringify({ ...JSON.parse(message), project: 'previous' });
        }
        return {
          content: [
            { type: 'text' as const, text: message },
            ...(receipt.status === 'ok' ? images.map((image) => ({ type: 'image' as const, ...image })) : []),
          ],
          details: receipt,
          ...(usage && { usage }),
          isError: receipt.status !== 'ok',
        };
      },
    } as ToolDefinition);
  };
}
