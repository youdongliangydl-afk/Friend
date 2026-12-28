import { createHash } from 'node:crypto';
import { defaultContextWindow, type Profile } from './shared';
import { defaultProvider, modelApi, nativeBaseUrl, type OpenAIConfig } from './model-config';

export type ContextBinding = { model: string; limit: number; service: string };
type Source = Pick<OpenAIConfig, 'model' | 'modelProfileId' | 'api' | 'provider' | 'baseUrl' | 'contextWindow'>;

/** Use public connection metadata only. Never include credentials, request headers or proxy settings. */
export function contextBinding(source: Source | Profile): ContextBinding | undefined {
  try {
    const profileId = 'id' in source ? source.id : source.modelProfileId;
    const limit = source.contextWindow ?? defaultContextWindow;
    if (!source.model || !Number.isSafeInteger(limit) || limit <= 0) return;
    const service = createHash('sha256')
      .update(JSON.stringify([profileId, source.provider ?? defaultProvider, modelApi(source), nativeBaseUrl(source)]))
      .digest('hex');
    return { model: source.model, limit, service };
  } catch {
    // An invalid or retired endpoint must not obstruct history display.
    return;
  }
}
