import type { Init } from './engine-session';
import type { OpenAIConfig } from './model-config';

export function addModelSecrets(keys: Set<string>, config?: OpenAIConfig) {
  if (config?.apiKey) keys.add(config.apiKey);
  addFields(keys, config?.headers);
}

function addFields(keys: Set<string>, fields?: Record<string, string>) {
  for (const [name, value] of Object.entries(fields ?? {})) {
    if (/authorization|key|secret|token|password|cookie/i.test(name) && value)
      keys.add(value.replace(/^Bearer /i, ''));
  }
}

export function sessionSecrets(init: Init) {
  const keys = new Set<string>();
  addModelSecrets(keys, init.config);
  addModelSecrets(keys, init.advisor?.config);
  addModelSecrets(keys, init.compression);
  if (init.web.apiKey) keys.add(init.web.apiKey);
  for (const { source, transport } of init.mcpServers ?? []) {
    if (source === 'global') addFields(keys, transport.type === 'stdio' ? transport.env : transport.headers);
  }
  return keys;
}
