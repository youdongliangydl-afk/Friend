import { FriendMark } from './FriendMark';
import { useState, type FormEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import { defaultContextWindow, defaultMaxOutputTokens } from '../shared';
import type { Profile, ThinkingMode } from '../shared';
import './first-connection.css';
import './connection-choices.css';

export const emptyModel = { model: '', baseUrl: '', apiKey: '' };

function configurationSummary(profile?: Profile) {
  const mode: ThinkingMode =
    profile?.thinkingMode ??
    (profile?.disableThinking
      ? 'thinking-disabled'
      : profile?.reasoningEffort
        ? 'reasoning-effort'
        : 'default');
  const thinking =
    mode === 'default'
      ? '服务商默认'
      : mode === 'reasoning-effort'
        ? `推理档位 ${profile?.reasoningEffort || '未设置'}`
        : mode === 'thinking-enabled' || mode === 'enable-thinking'
          ? '开启思考'
          : '关闭思考';
  return [
    `上下文 ${(profile?.contextWindow ?? defaultContextWindow).toLocaleString('en-US')} Token`,
    `思考 ${thinking}`,
    `图片 ${profile?.supportsImages === false ? '不允许发送' : '允许发送'}`,
  ].join(' · ');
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
  previous,
}: {
  form: typeof emptyModel;
  onChange: (fields: typeof emptyModel) => void;
  disabled: boolean;
  previous?: Profile;
}) {
  const keepKey = previous && previous.baseUrl === form.baseUrl.trim();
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
          required={!keepKey}
          autoComplete="off"
          spellCheck={false}
          maxLength={8192}
          disabled={disabled}
          value={form.apiKey}
          placeholder={keepKey ? '留空以保留原密钥' : '粘贴服务商提供的密钥'}
          onChange={(e) => onChange({ ...form, apiKey: e.target.value })}
        />
      </label>
    </>
  );
}

export function FirstConnection({
  profile,
  onDone,
}: {
  profile?: Profile;
  onDone: (manage?: boolean) => Promise<void>;
}) {
  const [form, setForm] = useState(emptyModel);
  const [advanced, setAdvanced] = useState(false);
  const [context, setContext] = useState('');
  const [images, setImages] = useState(true);
  const [thinking, setThinking] = useState<ThinkingMode>('default');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = !!profile;
  const testStatus = profile?.status ?? 'untested';
  const enabled = locked || Object.values(form).every((value) => value.trim());
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !enabled) return;
    setBusy(true);
    setError('');
    try {
      if (profile) {
        await window.friendPi.act({ type: 'model', op: 'unlock', profileId: profile.id });
      } else {
        await window.friendPi.act({
          type: 'model',
          op: 'connect',
          ...form,
          unlockOnStart: remember,
          ...(context && { contextWindow: Number(context) }),
          ...(!images && { supportsImages: false }),
          ...(thinking !== 'default' && { thinkingMode: thinking }),
        });
      }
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
        <form onSubmit={submit} aria-label={locked ? '解锁模型' : '连接第一个模型'} aria-busy={busy}>
          <div className="pi-connect-brand">
            <FriendMark size={30} /> Friend
          </div>
          <div className="connection-label">
            <h1>{locked ? '欢迎回来' : '连接第一个模型'}</h1>
            {!locked && (
              <button type="button" disabled={busy} onClick={() => void onDone()}>
                稍后设置
              </button>
            )}
          </div>
          <p>
            {locked
              ? '和助理对话需要解锁模型。本机记录可以直接查看。'
              : '普通会话和个人助理将共用这个默认模型。'}
          </p>
          {profile ? (
            <details className="pi-connect-identity">
              <summary>
                <strong>{profile.model}</strong>
                <span>
                  {testStatus === 'passed'
                    ? '上次文本连接测试成功'
                    : testStatus === 'failed'
                      ? '上次连接测试失败'
                      : '连接尚未测试'}
                </span>
                <span>配置详情</span>
              </summary>
              <span>{profile.baseUrl}</span>
              <span>{configurationSummary(profile)}</span>
              <span>只测试文本连接，图片和工具调用尚未验证。</span>
              {profile.unlockOnStart && <span>启动时未能解锁。可以手动重试或更换模型。</span>}
              <button
                className="pi-connect-manage"
                type="button"
                disabled={busy}
                onClick={() => void onDone(true)}
              >
                管理模型
              </button>
            </details>
          ) : (
            <>
              <div className="pi-connect-fields">
                <ModelFields form={form} onChange={setForm} disabled={busy} />
              </div>
              <div className="connection-label">
                <label className="pi-remember-model">
                  <input
                    type="checkbox"
                    checked={remember}
                    disabled={busy}
                    onChange={(e) => setRemember(e.target.checked)}
                  />
                  启动时解锁此默认模型
                </label>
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
                <label className="pi-remember-model">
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
            </>
          )}
          {error && (
            <div className="pi-connect-error" role="alert">
              <span>{error}</span>
              <small>请按上述脱敏提示处理后重试；也可在「管理模型」中修改或测试配置。</small>
            </div>
          )}
          <button className="pi-connect-go" type="submit" disabled={!enabled || busy}>
            {busy ? (locked ? '正在解锁…' : '正在测试连接…') : locked ? '解锁并继续' : '测试连接并开始'}
            {!busy && <Icon name="forward" size={17} />}
          </button>
          {locked ? (
            <button
              className="connection-history"
              type="button"
              disabled={busy}
              onClick={() => void onDone()}
            >
              先查看历史与交付
            </button>
          ) : (
            <small>
              <Icon name="shield" size={16} />
              连接成功后，密钥加密保存在本机。
            </small>
          )}
        </form>
      </div>
    </main>
  );
}
