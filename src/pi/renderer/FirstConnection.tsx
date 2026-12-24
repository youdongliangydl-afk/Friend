import { useState, type FormEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import { defaultContextWindow } from '../shared';
import type { Profile, ThinkingMode } from '../shared';
import { FriendMark } from './Conversation';
import './first-connection.css';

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
        服务地址
        <input
          required
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          disabled={disabled}
          value={form.baseUrl}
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
        await window.friendPi.act({ type: 'model', op: 'connect', ...form, unlockOnStart: remember });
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
      <header>
        <button type="button" disabled={busy} onClick={() => void onDone()}>
          稍后设置
        </button>
      </header>
      <div className="pi-connect-scroll">
        <form onSubmit={submit} aria-label={locked ? '解锁模型' : '连接第一个模型'} aria-busy={busy}>
          <div className="pi-connect-brand">
            <FriendMark size={30} /> Friend
          </div>
          <h1>{locked ? '欢迎回来' : '连接第一个模型'}</h1>
          <p>{locked ? '解锁默认模型，继续上次的工作。' : '普通会话和 Doro助理将共用这个默认模型。'}</p>
          {profile ? (
            <div className="pi-connect-identity">
              <strong>{profile.model}</strong>
              <span>{profile.baseUrl}</span>
              <span title="本地配置会传给原生 Pi；文本连接测试不验证服务商实际上限、思考、图片输入或工具调用。">
                配置声明：{configurationSummary(profile)}；实际未验证 · 工具调用：实际未验证
              </span>
              {testStatus === 'passed' && <span>历史连接测试成功；仅验证文本连接与文本返回。</span>}
              {testStatus === 'failed' && (
                <span>最近连接测试失败；请进入「管理模型」查看脱敏排查信息并重试测试。</span>
              )}
              {testStatus === 'untested' && <span>连接尚未测试，实际能力未验证。</span>}
              {profile.unlockOnStart && <span>启动时未能解锁。可以手动重试或更换模型。</span>}
            </div>
          ) : (
            <>
              <div className="pi-connect-fields">
                <ModelFields form={form} onChange={setForm} disabled={busy} />
              </div>
              <p
                className="pi-settings-hint"
                title="默认值会传给原生 Pi；文本连接测试不验证服务商实际上限、思考、图片输入或工具调用。"
              >
                本次默认配置：{configurationSummary()}；实际未验证 · 工具调用：实际未验证
              </p>
              <label className="pi-remember-model">
                <input
                  type="checkbox"
                  checked={remember}
                  disabled={busy}
                  onChange={(e) => setRemember(e.target.checked)}
                />
                启动时解锁此默认模型
              </label>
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
              className="pi-connect-manage"
              type="button"
              disabled={busy}
              onClick={() => void onDone(true)}
            >
              管理模型
            </button>
          ) : (
            <small>
              <Icon name="shield" size={16} />
              兼容 OpenAI Chat Completions，连接成功后密钥加密保存在本机。
            </small>
          )}
        </form>
      </div>
    </main>
  );
}
