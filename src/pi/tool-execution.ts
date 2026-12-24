import type { Usage } from '@earendil-works/pi-ai';
import { Type, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { FileWriteNotApplied } from '../contracts';
import type { PiApprovalRequest, PiToolReceipt, PiToolsOptions } from './tool-types';

export const params = Type.Object;
export const strict = { additionalProperties: false };
export const text = (maxLength: number, minLength = 1) => Type.String({ minLength, maxLength });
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

export interface ToolFactory {
  <T extends TSchema>(
    name: string,
    description: string,
    schema: T,
    execute: (callId: string, input: Static<T>, signal: AbortSignal) => Promise<Outcome>,
  ): void;
}

export function toolFactory(
  options: PiToolsOptions,
  allowed: (name: string) => boolean,
  tools: ToolDefinition[],
): ToolFactory {
  return function add(name, description, parameters, execute) {
    if (!allowed(name)) return;
    tools.push({
      name,
      label: name,
      description,
      promptSnippet: description,
      parameters,
      executionMode: 'sequential',
      async execute(callId, input, providedSignal) {
        const signal = providedSignal ?? new AbortController().signal;
        let receipt: PiToolReceipt;
        let usage: Usage | undefined;
        let message: string;
        let images: { data: string; mimeType: string }[] = [];
        try {
          signal.throwIfAborted();
          if (!allowed(name)) throw new ToolFailure('此回合没有该工具权限。', 'rejected');
          if (!Check(parameters, input)) throw new ToolFailure('工具参数不符合约定的 schema。');
          const result = await execute(callId, input, signal);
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
          await options.onReceipt?.(structuredClone(receipt));
        } catch (error) {
          // Returning a successful write without its required host-side receipt would be misleading.
          const errorMessage =
            '宿主无法保存工具回执：' + (error instanceof Error ? error.message : String(error));
          receipt = { ...receipt, status: 'unknown', error: errorMessage };
          message = `${message}\n${errorMessage}`;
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
