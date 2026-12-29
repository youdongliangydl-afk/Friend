import type { ModelApi, ModelOptions, Profile } from './shared';

export function modelApi(config: ModelOptions): ModelApi {
  return config.api ?? 'openai-completions';
}

/** A target base URL in the format expected by the matching Pi SDK adapter. */
export function nativeBaseUrl(config: Pick<Profile, 'baseUrl' | 'api'>): string {
  const url = URL.parse(config.baseUrl);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#')
  ) {
    throw new Error('模型地址无效');
  }
  const base = url.href.replace(/\/+$/, '');
  switch (modelApi(config)) {
    case 'openai-completions':
      if (/\/(?:responses|messages)$/.test(url.pathname.replace(/\/+$/, '')))
        throw new Error('模型地址与接口协议不匹配');
      return base.replace(/\/chat\/completions$/, '');
    case 'openai-responses':
      if (/\/(?:chat\/completions|messages)$/.test(url.pathname.replace(/\/+$/, '')))
        throw new Error('模型地址与接口协议不匹配');
      return base.replace(/\/responses$/, '');
    case 'anthropic-messages':
      if (/\/(?:chat\/completions|responses)$/.test(url.pathname.replace(/\/+$/, '')))
        throw new Error('模型地址与接口协议不匹配');
      if (base.endsWith('/messages') && !base.endsWith('/v1/messages'))
        throw new Error('Anthropic Messages 地址需使用 /v1/messages');
      // SDK appends /v1/messages even for a custom base URL.
      return base.replace(/\/v1(?:\/messages)?$/, '');
    case 'google-generative-ai':
      if (/\/(?:chat\/completions|responses|messages)$/.test(url.pathname.replace(/\/+$/, '')))
        throw new Error('模型地址与接口协议不匹配');
      if (/\/models\/?$/.test(url.pathname))
        throw new Error('Google 模型地址需填写到版本路径（例如 /v1beta），不要包含 /models');
      // The Gemini SDK uses baseUrl as an already versioned path (for example /v1beta).
      if (url.pathname === '/') return base + '/v1beta';
      return base;
  }
}

// The editor can hold an incomplete URL while the user is typing. Only
// validated addresses participate in offline capability matching.
export function capabilityEndpoint(config: Pick<Profile, 'baseUrl' | 'api'>) {
  try {
    return nativeBaseUrl(config);
  } catch {
    return undefined;
  }
}
