import { FriendMark } from './FriendMark';
import { useState, type FormEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import { defaultContextWindow, defaultMaxOutputTokens } from '../shared';
import type { Settings, ThinkingMode } from '../shared';
import './first-connection.css';
import './connection-choices.css';

export const emptyModel = { model: '', baseUrl: '', apiKey: '' };

// Connection setup is only for a new installation. Restoring a saved profile
// happens independently, so local history and drafts stay available throughout.
export function needsFirstConnection(settings: Pick<Settings, 'profiles'>) {
  return settings.profiles.length === 0;
}

function safeConnectionError(error: unknown) {
  const fallback = '连接失败，请检查设置后重试';
  let text = (
    error instanceof Error
      ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
      : fallback
  )
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gi, '[已脱敏]')
    .replace(/(Bearer\s+)[^\s,;]+/gi, '$1[已脱敏]')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[已脱敏]@')
    .replace(
      /((?:api[_-]?key|access[_-]?token|token|secret|authorization|password|key)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
      '$1[已脱敏]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > 240) text = `${text.slice(0, 237)}…`;
  return text || fallback;
}

export function ModelFields({
  form,
  onChange,
  disabled,
}: {
  form: typeof emptyModel;
  onChange: (fields: typeof emptyModel) => void;
  disabled: boolean;
}) {
  return (
    <>
      <label>
        <span className="connection-label">
          服务地址<small aria-hidden="true">兼容 OpenAI Chat Completions</small>
        </span>
        <input
          required
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          disabled={disabled}
          value={form.baseUrl}
          aria-label="服务地址"
          placeholder="https://api.example.com/v1"
          onChange={(e) => onChange({ ...form, baseUrl: e.target.value })}
        />
      </label>
      <label>
        型号 ID
        <input
          required
          autoComplete="off"
          spellCheck={false}
          maxLength={256}
          disabled={disabled}
          value={form.model}
          placeholder="填写服务商提供的模型名或接入点 ID"
          onChange={(e) => onChange({ ...form, model: e.target.value })}
        />
      </label>
      <label>
        API Key
        <input
          type="password"
          required
          autoComplete="off"
          spellCheck={false}
          maxLength={8192}
          disabled={disabled}
          value={form.apiKey}
          placeholder="粘贴服务商提供的密钥"
          onChange={(e) => onChange({ ...form, apiKey: e.target.value })}
        />
      </label>
    </>
  );
}

export function FirstConnection({ onDone }: { onDone: () => Promise<void> }) {
  const [form, setForm] = useState(emptyModel);
  const [advanced, setAdvanced] = useState(false);
  const [context, setContext] = useState('');
  const [images, setImages] = useState(true);
  const [thinking, setThinking] = useState<ThinkingMode>('default');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const enabled = Object.values(form).every((value) => value.trim());
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !enabled) return;
    setBusy(true);
    setError('');
    try {
      await window.friendPi.act({
        type: 'model',
        op: 'connect',
        ...form,
        ...(context && { contextWindow: Number(context) }),
        ...(!images && { supportsImages: false }),
        ...(thinking !== 'default' && { thinkingMode: thinking }),
      });
      setForm(emptyModel);
      await onDone();
    } catch (e) {
      setError(safeConnectionError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="pi-connect">
      <header />
      <div className="pi-connect-scroll">
        <form onSubmit={submit} aria-label="连接第一个模型" aria-busy={busy}>
          <div className="pi-connect-brand">
            <FriendMark size={30} /> Friend
          </div>
          <div className="connection-label">
            <h1>连接第一个模型</h1>
            <button type="button" disabled={busy} onClick={() => void onDone()}>
              稍后设置
            </button>
          </div>
          <p>普通会话和个人助理共用这个默认模型。稍后设置也能查看历史与交付。</p>
          <div className="pi-connect-fields">
            <ModelFields form={form} onChange={setForm} disabled={busy} />
          </div>
          <div className="connection-label">
            <button
              type="button"
              aria-expanded={advanced}
              aria-controls="first-advanced"
              onClick={() => setAdvanced(!advanced)}
            >
              高级设置 <Icon name="forward" size={14} />
            </button>
          </div>
          <div
            id="first-advanced"
            className="pi-connect-fields"
            hidden={!advanced}
            onInvalidCapture={() => setAdvanced(true)}
          >
            <label>
              上下文长度（Token）
              <input
                type="number"
                min={defaultMaxOutputTokens + 1}
                step={1}
                value={context}
                placeholder={String(defaultContextWindow)}
                disabled={busy}
                onChange={(e) => setContext(e.target.value)}
              />
            </label>
            <label>
              思考模式
              <select
                value={thinking}
                disabled={busy}
                onChange={(e) => setThinking(e.target.value as ThinkingMode)}
              >
                <option value="default">服务商默认</option>
                <option value="thinking-disabled">关闭思考（对象字段）</option>
                <option value="disable-thinking">关闭思考（布尔字段）</option>
                <option value="thinking-enabled">开启思考（对象字段）</option>
                <option value="enable-thinking">开启思考（布尔字段）</option>
              </select>
            </label>
            <label className="pi-connect-images">
              <input
                type="checkbox"
                checked={images}
                disabled={busy}
                onChange={(e) => setImages(e.target.checked)}
              />
              允许发送图片输入
            </label>
          </div>
          <small className="connection-scope">只测试文本连接，图片和工具调用尚未验证。</small>
          {error && (
            <div className="pi-connect-error" role="alert">
              <span>{error}</span>
            </div>
          )}
          <button className="pi-connect-go" type="submit" disabled={!enabled || busy}>
            {busy ? '正在测试连接…' : '测试连接并开始'}
            {!busy && <Icon name="forward" size={17} />}
          </button>
          <small>
            <Icon name="shield" size={16} />
            连接成功后，密钥加密保存在本机。
          </small>
        </form>
      </div>
    </main>
  );
}
