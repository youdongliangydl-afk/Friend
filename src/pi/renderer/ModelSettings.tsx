import { useEffect, useLayoutEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import { defaultContextWindow, defaultMaxOutputTokens } from '../shared';
import type { Action, ModelApi, Profile, Settings, ThinkingMode } from '../shared';
import { configurableReasoningEfforts, protocolReasoningEfforts, validReasoningEffort } from '../session-thinking';
import {
  aliasKey,
  canHideModel,
  displayName,
  groupModelProfiles,
  genericProvider,
  providerTemplates,
  providerLabel,
  providerOf,
  modelGroupKey,
  modelMenuVisible,
  profileLabelsEvent,
  readAliases,
  readHiddenModels,
  readModelOrder,
  saveAlias,
  saveModelMenuVisibility,
  saveModelOrder,
} from './profile-labels';
import { ModelAdvancedSettings, ModelServices, type ModelSettingsContext } from './ModelAdvancedSettings';
import './model-settings.css';
import './connection-choices.css';
import './model-editor.css';

type ActResult = { id?: string; message?: string; models?: string[] };
type Act = (action: Action) => Promise<ActResult>;
type Editor = { profile?: Profile; sibling?: Profile };
type Notice = { text: string; error?: boolean; field?: keyof Form };
type Perform = (action: Action, done?: (result: ActResult) => void) => Promise<void>;
type Form = {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  api: ModelApi;
  contextWindow: string;
  maxOutputTokens: string;
  supportsImages: boolean;
  thinkingMode: ThinkingMode;
  reasoningEffort: string;
  reasoningEffortLevels?: string[];
  customEffort: string;
  outputTokenField: '' | 'max_tokens' | 'max_completion_tokens';
  timeoutMs: string;
  headersText: string;
};

const apiLabels: Record<ModelApi, string> = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Generative AI',
};
const thinkingLabels: Record<ThinkingMode, string> = {
  default: '服务商默认',
  'thinking-enabled': '开启思考（对象字段）',
  'thinking-disabled': '关闭思考（对象字段）',
  'enable-thinking': '开启思考（布尔字段）',
  'disable-thinking': '关闭思考（布尔字段）',
  'reasoning-effort': '调整推理强度',
};
const thinkingModes = Object.keys(thinkingLabels) as ThinkingMode[];
const apiOf = (profile: Profile) => profile.api ?? 'openai-completions';
const normalizeAddress = (address: string) => {
  try {
    return new URL(address.trim()).href.replace(/\/+$/, '');
  } catch {
    return address.trim().replace(/\/+$/, '');
  }
};
const thinkingModeOf = (profile: Profile): ThinkingMode =>
  profile.thinkingMode ??
  (profile.disableThinking ? 'thinking-disabled' : profile.reasoningEffort ? 'reasoning-effort' : 'default');
const isRecentFailure = (profile: Profile) => profile.status === 'failed';
const formatTokenLimit = (value: number) => value.toLocaleString('en-US');
function compactThinkingLabel(profile: Profile) {
  const mode = thinkingModeOf(profile);
  if (mode === 'reasoning-effort') return `推理档位 ${profile.reasoningEffort || '未设置'}`;
  if (mode === 'thinking-enabled' || mode === 'enable-thinking') return '开启思考';
  if (mode === 'thinking-disabled' || mode === 'disable-thinking') return '关闭思考';
  return thinkingLabels[mode];
}
function safeProbeReason(value?: string) {
  if (!value) return '';
  let text = value
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gi, '[已脱敏]')
    .replace(/(Bearer\s+)[^\s,;]+/gi, '$1[已脱敏]')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[已脱敏]@')
    .replace(
      /((?:api[_-]?key|access[_-]?token|token|secret|authorization|password|key)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
      '$1[已脱敏]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > 160) text = `${text.slice(0, 157)}…`;
  return text;
}
function asForm(profile?: Profile, sibling?: Profile): Form {
  const connection = profile ?? sibling;
  return {
    provider: connection ? providerOf(connection) : '',
    baseUrl: connection?.baseUrl ?? '',
    api: connection ? apiOf(connection) : 'openai-completions',
    model: profile?.model ?? '',
    apiKey: '',
    contextWindow: profile?.contextWindow?.toString() ?? '',
    maxOutputTokens: profile?.maxOutputTokens?.toString() ?? '',
    supportsImages: profile?.supportsImages ?? true,
    thinkingMode:
      profile?.thinkingMode ??
      (profile?.disableThinking
        ? 'thinking-disabled'
        : profile?.reasoningEffort
          ? 'reasoning-effort'
          : 'default'),
    reasoningEffort: profile?.reasoningEffort ?? '',
    reasoningEffortLevels: profile?.reasoningEffortLevels,
    customEffort: '',
    outputTokenField: profile?.outputTokenField ?? '',
    timeoutMs: profile?.timeoutMs?.toString() ?? '',
    headersText: Object.entries(profile?.headers ?? {})
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n'),
  };
}

function thinkingHint(api: ModelApi, mode: ThinkingMode) {
  if (api !== 'openai-completions' && mode !== 'default' && mode !== 'reasoning-effort')
    return '所选接口协议不支持此思考参数，只使用服务商默认或推理档位。';
  switch (mode) {
    case 'default':
      return '使用模型默认设置。';
    case 'thinking-enabled':
      return '发送 thinking.type = enabled。';
    case 'thinking-disabled':
      return '发送 thinking.type = disabled。';
    case 'enable-thinking':
      return '发送 enable_thinking = true。';
    case 'disable-thinking':
      return '发送 enable_thinking = false。';
    case 'reasoning-effort':
      return `按模型支持的档位配置 ${api === 'openai-responses' ? 'reasoning.effort' : api === 'anthropic-messages' ? 'output_config.effort' : api === 'google-generative-ai' ? 'thinking level' : 'reasoning_effort'}。`;
  }
}

function optionalNumber(value: string) {
  return value === '' ? undefined : Number(value);
}

function parseHeaderText(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) throw new Error('自定义请求头需每行一条，格式为 Name: value');
    const name = line.slice(0, colon).trim();
    if (!name) throw new Error('自定义请求头需每行一条，格式为 Name: value');
    headers[name] = line.slice(colon + 1).trim();
  }
  return headers;
}

export function discoveredModels(results: string[] = []) {
  const choices = [...new Set(results.filter((item) => item.trim()))];
  return { choices, single: choices.length === 1 ? choices[0] : undefined };
}

export function ModelSettings({
  settings,
  act,
  searchAnchor,
  searchSerial,
  ...context
}: ModelSettingsContext & {
  settings: Settings;
  act: Act;
  searchAnchor?: string;
  searchSerial?: number;
}) {
  const [editor, setEditor] = useState<Editor | null>(null);
  const [manage, setManage] = useState(false);
  const [proxyInput, setProxyInput] = useState(settings.desktop?.modelProxy ?? '');
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [searchCollapsed, setSearchCollapsed] = useState<string[]>([]);
  const [aliases, setAliases] = useState(readAliases);
  const [hidden, setHidden] = useState(readHiddenModels);
  const [order, setOrder] = useState(readModelOrder);
  const [dragging, setDragging] = useState<{ key: string; id: string }>();
  const [dragTarget, setDragTarget] = useState<string>();
  const [aliasEdit, setAliasEdit] = useState<{ key: string; text: string }>();
  const [presentationError, setPresentationError] = useState('');
  const [confirmRemove, setConfirmRemove] = useState<string>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  useEffect(() => setProxyInput(settings.desktop?.modelProxy ?? ''), [settings.desktop?.modelProxy]);
  const aliveRef = useRef(true);
  const [rowTestingId, setRowTestingId] = useState<string>();
  const [detailOpen, setDetailOpen] = useState<string>();
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const library = useRef<HTMLElement>(null);
  const origin = useRef<{ top: number; button?: string }>(undefined);
  useLayoutEffect(() => {
    if (editor || !origin.current || !library.current) return;
    const scroll = library.current.closest('.pref-scroll');
    if (scroll) scroll.scrollTop = origin.current.top;
    const button = Array.from(library.current.querySelectorAll<HTMLButtonElement>('[data-model-origin]'))
      .find(item => item.dataset.modelOrigin === origin.current?.button);
    button?.focus({ preventScroll: true });
    origin.current = undefined;
  }, [editor]);
  const formId = useId();
  const active = settings.profiles.find((profile) => profile.active);
  const needle = query.trim().toLowerCase();
  const matching = new Set(
    settings.profiles
      .filter((profile) =>
        [
          profile.model,
          displayName(profile, aliases),
          profile.active ? '默认模型' : '',
          profile.unlocking ? '正在恢复连接' : profile.locked ? '连接不可用' : isRecentFailure(profile) ? '检测失败' : '',
          providerLabel(profile),
          providerOf(profile),
          profile.baseUrl,
        ]
          .join(' ')
          .toLowerCase()
          .includes(needle),
      )
      .map((profile) => profile.id),
  );
  const environment = settings.profiles.find((profile) => profile.id === 'environment');
  const canImport =
    environment &&
    !settings.profiles.some(
      (profile) =>
        profile.id !== 'environment' &&
        profile.baseUrl === environment.baseUrl &&
        profile.model === environment.model &&
        apiOf(profile) === apiOf(environment) &&
        providerOf(profile) === providerOf(environment),
    );

  useLayoutEffect(() => {
    const profile = settings.profiles.find((item) => `model-${item.id}` === searchAnchor);
    if (profile) setCollapsed((previous) => previous.filter((value) => value !== modelGroupKey(profile)));
  }, [searchAnchor, searchSerial, settings.profiles]);
  useLayoutEffect(() => {
    if (searchAnchor?.startsWith('model-')) {
      setManage(true);
      setQuery('');
      setSearchCollapsed([]);
    }
  }, [searchAnchor, searchSerial]);
  useEffect(() => {
    const update = () => {
      setAliases(readAliases());
      setHidden(readHiddenModels());
      setOrder(readModelOrder());
    };
    window.addEventListener(profileLabelsEvent, update);
    window.addEventListener('storage', update);
    return () => {
      window.removeEventListener(profileLabelsEvent, update);
      window.removeEventListener('storage', update);
    };
  }, []);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  async function perform(action: Action, complete?: (result: ActResult) => void) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await act(action);
      if (result.message) setNotice({ text: result.message });
      complete?.(result);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
          : '模型设置操作失败，请重试';
      setNotice({ text: message, error: true });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function openModel(profile?: Profile, sibling?: Profile) {
    setConfirmRemove(undefined);
    setImporting(false);
    setNotice(undefined);
    origin.current = {
      top: library.current?.closest('.pref-scroll')?.scrollTop ?? 0,
      button: document.activeElement instanceof HTMLElement ? document.activeElement.dataset.modelOrigin : undefined,
    };
    setEditor({ profile, sibling });
  }

  function modelAction(op: 'select' | 'remove', profile: Profile) {
    void perform({ type: 'model', op, profileId: profile.id }, () => {
      if (op === 'remove') {
        setConfirmRemove(undefined);
      }
    });
  }

  async function testRow(profile: Profile) {
    if (busyRef.current) return;
    setRowTestingId(profile.id);
    try {
      await perform({ type: 'model', op: 'test', profileId: profile.id });
    } finally {
      if (aliveRef.current) setRowTestingId(undefined);
    }
  }

  function toggleGroup(key: string) {
    (needle ? setSearchCollapsed : setCollapsed)((previous) =>
      previous.includes(key) ? previous.filter((value) => value !== key) : [...previous, key],
    );
  }

  function searchModels(value: string) {
    setQuery(value);
    setSearchCollapsed([]);
    endDrag();
  }

  function endDrag() {
    setDragging(undefined);
    setDragTarget(undefined);
  }

  function moveModel(sourceId: string, targetId: string) {
    setPresentationError('');
    try {
      saveModelOrder(settings.profiles, sourceId, targetId);
    } catch {
      setPresentationError('无法保存模型排序，请重试。');
    }
    endDrag();
  }

  function changeVisibility(profile: Profile, visible: boolean) {
    setPresentationError('');
    try {
      saveModelMenuVisibility(profile, visible);
    } catch {
      setPresentationError('无法保存模型菜单显示设置，请重试。');
    }
  }

  if (editor) return (
    <ModelEditor editor={editor} busy={busy} notice={notice} setNotice={setNotice}
      perform={perform} closeModel={() => setEditor(null)} />
  );

  const overview = { settings, aliases, busy, perform, searchAnchor, searchSerial, ...context };
  function manageModel(id?: string) {
    const profile = settings.profiles.find(item => item.id === id);
    if (!profile) return;
    setManage(true);
    setQuery('');
    setCollapsed(previous => previous.filter(key => key !== modelGroupKey(profile)));
    requestAnimationFrame(() => {
      const rows = library.current?.querySelectorAll<HTMLElement>('[data-pref-anchor]') ?? [];
      Array.from(rows).find(row => row.dataset.prefAnchor === 'model-' + id)?.scrollIntoView({ block: 'center' });
    });
  }
  return (
    <section ref={library} className="pi-settings-section pi-model-settings" aria-label="模型" aria-busy={busy}>
      <div className="pi-settings-section-heading pi-model-heading" data-pref-anchor="模型供应商">
        <h2>模型服务</h2>
        <button className="pi-button" data-model-origin="add" onClick={() => openModel()} disabled={busy}>
          <Icon name="plus" size={15} /> 添加服务
        </button>
      </div>
      <ModelNotice notice={notice} />
      <ModelServices {...overview} manage={manageModel} />
      <ModelAdvancedSettings {...overview} />
      <button type="button" className="model-disclosure" aria-expanded={manage} onClick={() => setManage(!manage)}>
        <span className={'pi-model-chevron' + (manage ? ' is-expanded' : '')} aria-hidden="true" />
        管理模型与代理
      </button>
      <div className="model-management" hidden={!manage}>
      <h2>模型供应商</h2>
      <p className="pi-settings-hint">默认模型：{active ? displayName(active, aliases) : '尚未配置'}
        {active?.unlocking ? ' · 正在恢复连接' : active?.locked ? ' · 连接不可用' : ''}
      </p>
      <div className="pi-model-proxy">
        <label htmlFor="pi-model-proxy-input">模型请求代理</label>
        <div>
          <input
            id="pi-model-proxy-input"
            aria-label="模型请求代理"
            placeholder="http://127.0.0.1:7890"
            value={proxyInput}
            disabled={busy}
            onChange={(event) => setProxyInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void perform(
                  { type: 'settings', patch: { desktop: { modelProxy: proxyInput.trim() } } },
                  () =>
                    setNotice({
                      text: '模型请求代理已保存；之后的新连接、连接测试和获取型号列表会使用它。',
                    }),
                );
              }
            }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void perform(
                { type: 'settings', patch: { desktop: { modelProxy: proxyInput.trim() } } },
                () =>
                  setNotice({ text: '模型请求代理已保存；之后的新连接、连接测试和获取型号列表会使用它。' }),
              )
            }
          >
            保存代理
          </button>
        </div>
        <small>
          留空直连。只作用于模型请求、连接测试和获取型号列表；localhost、127.0.0.1、::1
          始终直连。之后的新连接生效。
        </small>
      </div>

      {settings.profiles.length > 0 && (
        <div className="pi-model-library-search">
          <label className="pi-model-search-field">
            <Icon name="search" size={15} />
            <input
              role="searchbox"
              aria-label="搜索模型或供应商"
              placeholder="搜索模型或供应商"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => searchModels(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.key !== 'Escape' || !query) return;
                event.preventDefault();
                event.stopPropagation();
                searchModels('');
              }}
            />
            {query && (
              <button type="button" aria-label="清空模型搜索" onClick={() => searchModels('')}>
                ×
              </button>
            )}
          </label>
          <p>开关控制模型菜单显示。默认、环境及当前绑定型号始终显示。</p>
        </div>
      )}
      {presentationError && (
        <p role="alert" className="pi-settings-notice is-error">
          {presentationError}
        </p>
      )}

      {!settings.profiles.length && (
        <div className="pi-settings-empty pi-model-empty">
          <strong>连接你的第一个模型</strong>
          <p>填写服务商的 API 地址、模型 ID 和 API Key，测试成功后保存。</p>
          <button className="pi-button pi-primary" data-model-origin="configure" onClick={() => openModel()} disabled={busy}>
            配置模型
          </button>
        </div>
      )}

      {needle && !matching.size && <div className="pi-settings-empty pi-model-empty">没有匹配的模型</div>}
      {groupModelProfiles(settings.profiles, order).map(([key, profiles]) => {
        const shown = profiles.filter((profile) => matching.has(profile.id));
        if (!shown.length) return null;
        const first = profiles[0];
        const sibling = profiles.find((profile) => profile.id !== 'environment' && !profile.locked && !profile.unlocking) ?? first;
        const expanded = !(needle ? searchCollapsed : collapsed).includes(key);
        const sortable = !query && profiles.length > 1;
        const dragIndex =
          sortable && dragging?.key === key
            ? profiles.findIndex((profile) => profile.id === dragging.id)
            : -1;
        return (
          <div className="pi-settings-model-list pi-model-provider" key={key}>
            <div className="pi-model-provider-heading">
              <button
                className="pi-model-provider-toggle"
                aria-expanded={expanded}
                onClick={() => toggleGroup(key)}
              >
                <span className={`pi-model-chevron${expanded ? ' is-expanded' : ''}`} aria-hidden="true" />
                <span className="pi-model-provider-identity">
                  <strong>
                    {providerLabel(first)}{' '}
                    <small>{needle ? `${shown.length}/${profiles.length}` : profiles.length} 个模型</small>
                  </strong>
                  <span title={`${first.baseUrl} · ${apiLabels[apiOf(first)]}`}>
                    {first.baseUrl} · {apiLabels[apiOf(first)]}
                  </span>
                </span>
              </button>
              <div className="pi-model-group-actions">
                <button
                  className="pi-button pi-model-add-peer" data-model-origin={`add-${sibling.id}`}
                  onClick={() => openModel(undefined, sibling)}
                  disabled={busy}
                >
                  <Icon name="plus" size={14} /> 添加模型
                </button>
              </div>
            </div>
            {expanded &&
              shown.map((profile, index) => {
                const legacyReason = profile.status === 'failed' ? safeProbeReason(profile.testError) : '';
                const rowTesting = rowTestingId === profile.id;
                const detailId = `${formId}-detail-${profile.id}`;
                const detailOpenHere = detailOpen === profile.id;
                const thinkingMode = thinkingModeOf(profile);
                const testStatus = profile.status ?? 'untested';
                return (
                  <div
                    className="pi-settings-profile pi-model-profile"
                    key={profile.id}
                    data-pref-anchor={`model-${profile.id}`}
                    data-drag-over={
                      dragIndex >= 0 && dragIndex !== index && dragTarget === profile.id
                        ? dragIndex > index
                          ? 'before'
                          : 'after'
                        : undefined
                    }
                    onDragOver={(event) => {
                      if (!sortable || dragIndex < 0) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                      setDragTarget(profile.id);
                    }}
                    onDragLeave={(event) => {
                      if (
                        event.relatedTarget instanceof Node &&
                        event.currentTarget.contains(event.relatedTarget)
                      )
                        return;
                      setDragTarget((target) => (target === profile.id ? undefined : target));
                    }}
                    onDrop={(event) => {
                      if (!sortable || dragIndex < 0 || !dragging) return;
                      event.preventDefault();
                      moveModel(dragging.id, profile.id);
                    }}
                  >
                    <div className="pi-settings-profile-info">
                      <div className="pi-model-profile-name">
                        {sortable && (
                          <button
                            type="button"
                            className="pi-model-drag-handle"
                            draggable
                            aria-label={`调整${displayName(profile, aliases)}的顺序（第 ${index + 1} 项，共 ${profiles.length} 项）`}
                            aria-keyshortcuts="ArrowUp ArrowDown"
                            title="拖动或使用 ↑ ↓ 调整组内顺序"
                            onDragStart={(event) => {
                              event.dataTransfer.effectAllowed = 'move';
                              event.dataTransfer.setData('text/plain', profile.id);
                              setDragging({ key, id: profile.id });
                            }}
                            onDragEnd={endDrag}
                            onKeyDown={(event) => {
                              if (
                                event.nativeEvent.isComposing ||
                                !['ArrowUp', 'ArrowDown'].includes(event.key)
                              )
                                return;
                              event.preventDefault();
                              event.stopPropagation();
                              const target = profiles[index + (event.key === 'ArrowUp' ? -1 : 1)];
                              if (target) {
                                const handle = event.currentTarget;
                                moveModel(profile.id, target.id);
                                requestAnimationFrame(() => handle.focus({ preventScroll: true }));
                              }
                            }}
                          >
                            <span aria-hidden="true" />
                          </button>
                        )}
                        <strong>{displayName(profile, aliases)}</strong>
                        <button
                          type="button"
                          className="pi-model-alias-button"
                          aria-label="设置显示别名"
                          title="设置显示别名"
                          disabled={busy}
                          onClick={() => {
                            setPresentationError('');
                            setAliasEdit({ key: aliasKey(profile), text: aliases[aliasKey(profile)] || '' });
                          }}
                        >
                          <Icon name="compose" size={13} />
                        </button>
                        <button
                          type="button"
                          className="pi-model-detail-toggle"
                          aria-label={`模型详情 ${profile.model}`}
                          aria-expanded={detailOpenHere}
                          aria-controls={detailId}
                          title="查看模型详情"
                          onClick={() =>
                            setDetailOpen((previous) => (previous === profile.id ? undefined : profile.id))
                          }
                        >
                          <span
                            className={`pi-model-chevron${detailOpenHere ? ' is-expanded' : ''}`}
                            aria-hidden="true"
                          />
                          <span aria-hidden="true">详情</span>
                        </button>
                      </div>
                      {displayName(profile, aliases) !== profile.model && (
                        <span className="pi-model-original-id" title={profile.model}>
                          {profile.model}
                        </span>
                      )}
                      <div
                        className="pi-settings-hint"
                        title="本地配置会传给原生 Pi；文本连接测试不验证服务商实际上限、思考、图片输入或工具调用。"
                      >
                        配置声明：上下文 {formatTokenLimit(profile.contextWindow ?? defaultContextWindow)}{' '}
                        Token · 思考 {compactThinkingLabel(profile)} · 图片
                        {profile.supportsImages === false ? '不允许发送' : '允许发送'}；实际未验证 ·
                        工具调用：实际未验证
                      </div>
                      <div className="pi-settings-profile-status">
                        {profile.active && <span className="pi-settings-tag">默认</span>}
                        {profile.unlocking ? (
                          <span className="pi-settings-tag" role="status">正在恢复连接</span>
                        ) : profile.locked && (
                          <span className="pi-settings-tag is-unavailable">连接不可用</span>
                        )}
                        {!profile.unlocking && !profile.locked && testStatus === 'passed' && (
                          <span className="pi-model-test-status is-history">历史连接测试成功</span>
                        )}
                        {!profile.unlocking && !profile.locked && testStatus === 'failed' && (
                          <span className="pi-model-test-status is-failed" title={legacyReason || undefined}>
                            测试失败
                          </span>
                        )}
                        {!profile.unlocking && !profile.locked && testStatus === 'untested' && <span>未测试</span>}
                        {profile.id === 'environment' && <span>环境变量</span>}
                        {rowTesting && <span className="pi-model-probe-running">正在测试…</span>}
                      </div>
                    </div>
                    {!profile.unlocking && profile.locked ? (
                      <p className="pi-settings-notice is-error" role="alert">
                        请点击「测试连接」重试。若仍不可用，{profile.id === 'environment'
                          ? '请检查环境中的模型配置。'
                          : '请点击「编辑」检查服务地址和 API Key。'}
                      </p>
                    ) : !profile.unlocking && testStatus === 'failed' && (
                      <p className="pi-settings-notice is-error" role="alert">
                        {legacyReason || '连接测试失败。'}{' '}
                        请按提示检查相关配置、账户或网络／代理，修正后点击「测试连接」重试。
                      </p>
                    )}
                    <div className="pi-settings-profile-actions">
                      <button
                        aria-label="测试连接"
                        onClick={() => void testRow(profile)}
                        disabled={busy || profile.unlocking}
                      >
                        {rowTestingId === profile.id ? '测试中…' : '测试连接'}
                      </button>
                      {!profile.active && (
                        <button onClick={() => modelAction('select', profile)} disabled={busy || profile.locked || profile.unlocking}>
                          设为默认
                        </button>
                      )}
                      {profile.id === 'environment' && canImport && !importing && (
                        <button
                          disabled={busy}
                          onClick={() => {
                            setImporting(true);
                            setNotice(undefined);
                          }}
                        >
                          保存到本机
                        </button>
                      )}
                      {profile.id !== 'environment' && (
                        <>
                          <button data-model-origin={`edit-${profile.id}`} onClick={() => openModel(profile)} disabled={busy || profile.unlocking}>
                            编辑
                          </button>
                          <button
                            className="pi-settings-danger"
                            disabled={busy}
                            onClick={() => setConfirmRemove(profile.id)}
                          >
                            移除
                          </button>
                        </>
                      )}
                      <label
                        className="pi-model-menu-visibility"
                        title={
                          canHideModel(profile)
                            ? '在模型菜单中显示'
                            : '在模型菜单中显示（默认与环境模型始终显示）'
                        }
                      >
                        <input
                          type="checkbox"
                          role="switch"
                          className="pref-switch"
                          aria-label="在模型菜单中显示"
                          checked={modelMenuVisible(profile, hidden)}
                          disabled={!canHideModel(profile) || busy}
                          onChange={(event) => changeVisibility(profile, event.target.checked)}
                        />
                      </label>
                    </div>
                    {aliasEdit?.key === aliasKey(profile) && (
                      <form
                        className="pi-model-alias-editor"
                        onSubmit={(event) => {
                          event.preventDefault();
                          setPresentationError('');
                          try {
                            saveAlias(profile, aliasEdit.text);
                            setAliasEdit(undefined);
                          } catch {
                            setPresentationError('无法保存显示别名，请重试。');
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.key !== 'Escape') return;
                          event.preventDefault();
                          event.stopPropagation();
                          setAliasEdit(undefined);
                        }}
                      >
                        <label>
                          模型显示别名
                          <input
                            autoFocus
                            maxLength={60}
                            placeholder="留空使用原型号"
                            value={aliasEdit.text}
                            onChange={(event) => setAliasEdit({ ...aliasEdit, text: event.target.value })}
                          />
                        </label>
                        <button type="button" className="pi-button" onClick={() => setAliasEdit(undefined)}>
                          取消
                        </button>
                        <button type="submit" className="pi-button pi-primary">
                          保存
                        </button>
                      </form>
                    )}
                    {detailOpenHere && (
                      <dl className="pi-model-detail" id={detailId}>
                        <div>
                          <dt>模型 ID</dt>
                          <dd>{profile.model}</dd>
                        </div>
                        <div>
                          <dt>接口协议</dt>
                          <dd>{apiLabels[apiOf(profile)]}</dd>
                        </div>
                        <div>
                          <dt>思考模式</dt>
                          <dd>
                            {thinkingLabels[thinkingMode]}
                            <span className="pi-model-detail-note">
                              {thinkingHint(apiOf(profile), thinkingMode)} 配置声明；实际支持未验证。
                            </span>
                          </dd>
                        </div>
                        <div>
                          <dt>连接测试</dt>
                          <dd>
                            {testStatus === 'passed'
                              ? '历史连接测试成功'
                              : testStatus === 'failed'
                                ? '最近连接测试失败'
                                : '尚未测试'}
                            {profile.testedAt && (
                              <span className="pi-model-detail-note">
                                测试时间：
                                <time dateTime={profile.testedAt}>
                                  {new Date(profile.testedAt).toLocaleString()}
                                </time>
                              </span>
                            )}
                            <span className="pi-model-detail-note">
                              仅验证文本流式连接与文本返回；上下文、思考、图片输入和工具调用的实际支持未验证。
                            </span>
                          </dd>
                        </div>
                        <div>
                          <dt>推理档位</dt>
                          <dd>
                            {thinkingMode === 'reasoning-effort'
                              ? profile.reasoningEffort || '未设置'
                              : '未使用'}
                            {profile.reasoningEffortLevels !== undefined &&
                              profile.reasoningEffortLevels.length > 0 && (
                                <span className="pi-model-detail-note">
                                  可选档位：{profile.reasoningEffortLevels.join('、')}
                                </span>
                              )}
                          </dd>
                        </div>
                        <div>
                          <dt>上下文上限</dt>
                          <dd>
                            {profile.contextWindow !== undefined
                              ? `${formatTokenLimit(profile.contextWindow)} Token`
                              : `默认 ${formatTokenLimit(defaultContextWindow)} Token`}
                            <span className="pi-model-detail-note">本地有效配置；服务商实际上限未验证</span>
                          </dd>
                        </div>
                        <div>
                          <dt>输出上限</dt>
                          <dd>
                            {profile.maxOutputTokens !== undefined
                              ? `${formatTokenLimit(profile.maxOutputTokens)} Token`
                              : `默认 ${formatTokenLimit(defaultMaxOutputTokens)} Token`}
                          </dd>
                        </div>
                        <div>
                          <dt>图片输入</dt>
                          <dd>
                            {profile.supportsImages === false ? '仅文本' : '允许发送图片'}
                            <span className="pi-model-detail-note">仅为本地配置，不验证服务商是否支持</span>
                          </dd>
                        </div>
                      </dl>
                    )}
                    {profile.id === 'environment' && canImport && importing && (
                      <div className="pi-model-import">
                        <p>测试当前环境模型，成功后将密钥加密保存在本机，并将它设为默认模型。</p>
                        <div className="pi-settings-form-actions">
                          <button className="pi-button" disabled={busy} onClick={() => setImporting(false)}>
                            取消
                          </button>
                          <button
                            className="pi-button pi-primary"
                            disabled={busy}
                            onClick={() =>
                              void perform(
                                {
                                  type: 'model',
                                  op: 'importEnvironment',
                                },
                                () => setImporting(false),
                              )
                            }
                          >
                            {busy ? '正在测试连接…' : '测试并设为默认'}
                          </button>
                        </div>
                      </div>
                    )}
                    {confirmRemove === profile.id && (
                      <div className="pi-settings-remove-confirm">
                        <span>移除后，引用此型号的会话需要重新选择模型。</span>
                        <button
                          className="pi-button"
                          disabled={busy}
                          onClick={() => setConfirmRemove(undefined)}
                        >
                          取消
                        </button>
                        <button
                          className="pi-button pi-settings-danger"
                          disabled={busy}
                          onClick={() => modelAction('remove', profile)}
                        >
                          确认移除
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        );
      })}
      </div>
    </section>
  );
}

function ModelNotice({ notice }: { notice?: Notice }) {
  return notice ? (
    <p className={`pi-settings-notice pi-model-notice${notice.error ? ' is-error' : ''}`}
      role={notice.error ? 'alert' : 'status'}>
      {notice.text}
    </p>
  ) : null;
}

export function modelErrorField(text: string): keyof Form | undefined {
  if (/请求头/.test(text)) return 'headersText';
  if (/供应商标识/.test(text)) return 'provider';
  if (/推理档位/.test(text)) return 'reasoningEffort';
  if (/思考参数/.test(text)) return 'thinkingMode';
  if (/请求超时参数/.test(text)) return 'timeoutMs';
  if (/模型地址|服务地址/.test(text)) return 'baseUrl';
  if (/API Key|密钥/.test(text)) return 'apiKey';
  if (/型号 ID|该型号已保存/.test(text)) return 'model';
}

export function modelLimitIssue(contextWindow: string, maxOutputTokens: string): Notice | undefined {
  const limit = optionalNumber(contextWindow) ?? defaultContextWindow;
  const output = optionalNumber(maxOutputTokens) ?? defaultMaxOutputTokens;
  if (output >= limit) {
    return {
      text: '最大输出需小于上下文长度。', error: true,
      field: maxOutputTokens ? 'maxOutputTokens' : 'contextWindow',
    };
  }
}

// A template supplies a new connection, never credentials or headers from the previous one.
export function applyModelTemplate(previous: Form, id: string): Form {
  const preset = providerTemplates.find((item) => item.provider === id);
  const empty = asForm();
  return {
    ...previous,
    provider: preset?.provider ?? '',
    baseUrl: preset?.baseUrl ?? '',
    api: preset?.api ?? empty.api,
    apiKey: '',
    headersText: '',
    thinkingMode: empty.thinkingMode,
    reasoningEffort: '',
    reasoningEffortLevels: undefined,
    customEffort: '',
    outputTokenField: '',
  };
}

export function ModelEditor({
  editor, busy, perform, closeModel, notice, setNotice,
}: {
  editor: Editor;
  busy: boolean;
  perform: Perform;
  closeModel: () => void;
  notice?: Notice;
  setNotice: (notice?: Notice) => void;
}) {
  const [form, setForm] = useState(() => asForm(editor.profile, editor.sibling));
  const template = providerTemplates.find((item) =>
    item.provider === form.provider && item.api === form.api &&
    normalizeAddress(item.baseUrl) === normalizeAddress(form.baseUrl),
  )?.provider ?? '';
  const [advanced, setAdvanced] = useState(false);
  const [reuse, setReuse] = useState(!!editor.sibling && editor.sibling.id !== 'environment');
  const [discovered, setDiscovered] = useState<string[]>([]);
  const formRef = useRef<HTMLFormElement>(null);
  const formId = useId();
  const located = useRef<Notice>(undefined);
  const problem = notice?.error ? notice.field ?? modelErrorField(notice.text) : undefined;
  useLayoutEffect(() => {
    const box = formRef.current;
    const scroll = box?.closest('.pref-scroll');
    if (scroll) scroll.scrollTop = 0;
    box?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const box = formRef.current;
    if (!box || !problem || busy || located.current === notice) return;
    const field = box.elements.namedItem(problem);
    if (!(field instanceof HTMLElement)) return;
    if (field.closest('[hidden]')) {
      setAdvanced(true);
      return;
    }
    located.current = notice;
    field.focus({ preventScroll: true });
    field.scrollIntoView({ block: 'center' });
  }, [notice, busy, problem, advanced]);

  function setField<K extends keyof Form>(key: K, value: Form[K]) {
    const identityChanged = key === 'provider' || key === 'baseUrl';
    setForm((previous) => ({
      ...previous,
      [key]: value,
      ...(identityChanged && { apiKey: '' }),
    }));
    if (identityChanged) {
      setReuse(false);
    }
    if (['provider', 'baseUrl', 'api', 'apiKey'].includes(key)) setDiscovered([]);
  }

  function selectTemplate(id: string) {
    setForm((previous) => applyModelTemplate(previous, id));
    if (!id) formRef.current?.querySelector<HTMLInputElement>('[name="provider"]')?.focus();
    setReuse(false);
    setDiscovered([]);
    setNotice(undefined);
  }

  const provider = form.provider.trim() || genericProvider;
  const matchesConnection = (profile?: Profile) =>
    !!profile &&
    provider === providerOf(profile) &&
    normalizeAddress(form.baseUrl) === normalizeAddress(profile.baseUrl) &&
    form.api === apiOf(profile);
  const keepKey = matchesConnection(editor.profile);
  const canReuse =
    !!editor.sibling && !editor.sibling.locked && !editor.sibling.unlocking &&
    editor.sibling.id !== 'environment' && matchesConnection(editor.sibling);
  const reuseKey = canReuse && reuse;
  const modeOptions =
    form.api === 'openai-completions' ? thinkingModes : (['default', 'reasoning-effort'] as const);
  const effortLevels = form.reasoningEffortLevels;
  const effortOptions = [
    ...new Set([
      ...protocolReasoningEfforts(form.api),
      ...(effortLevels ?? []),
      ...(validReasoningEffort(form.api, form.reasoningEffort) ? [form.reasoningEffort] : []),
    ]),
  ];
  const configurableEfforts = configurableReasoningEfforts(form.api, effortOptions);
  const customEffort = form.customEffort.trim();
  function draft(op: 'testAndSave' | 'testDraft' | 'listModels'): Action {
    return {
      type: 'model',
      op,
      profileId: editor.profile?.id,
      provider,
      baseUrl: form.baseUrl.trim(),
      model: form.model.trim(),
      apiKey: reuseKey ? undefined : form.apiKey.trim() || undefined,
      reuseProfileId: reuseKey ? editor.sibling?.id : undefined,
      api: form.api,
      contextWindow: optionalNumber(form.contextWindow),
      maxOutputTokens: optionalNumber(form.maxOutputTokens),
      supportsImages: form.supportsImages,
      thinkingMode: form.thinkingMode,
      reasoningEffort: form.thinkingMode === 'reasoning-effort' ? form.reasoningEffort.trim() : undefined,
      reasoningEffortLevels:
        form.thinkingMode === 'reasoning-effort' ? form.reasoningEffortLevels : undefined,
      outputTokenField: form.api === 'openai-completions' ? form.outputTokenField || undefined : undefined,
      timeoutMs: optionalNumber(form.timeoutMs),
      headers: parseHeaderText(form.headersText),
    };
  }

  function draftOrNotice(op: 'testAndSave' | 'testDraft' | 'listModels'): Action | undefined {
    const invalid = formRef.current?.querySelector<HTMLInputElement | HTMLSelectElement>(
      op === 'listModels'
        ? '[name="provider"]:invalid, [name="baseUrl"]:invalid, [name="apiKey"]:invalid'
        : 'input:invalid, select:invalid',
    );
    if (invalid) {
      setNotice({ text: invalid.validationMessage, field: invalid.name as keyof Form, error: true });
      return;
    }
    const issue = op !== 'listModels' && modelLimitIssue(form.contextWindow, form.maxOutputTokens);
    if (issue) {
      setNotice(issue);
      return;
    }
    try {
      return draft(op);
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), error: true });
      return undefined;
    }
  }

  function saveModel(event: FormEvent) {
    event.preventDefault();
    const action = draftOrNotice('testAndSave');
    if (action) void perform(action, closeModel);
  }

  function testModel() {
    const action = draftOrNotice('testDraft');
    if (action) void perform(action);
  }

  function listModels() {
    const action = draftOrNotice('listModels');
    if (!action) return;
    void perform(action, (result) => {
      const { choices, single } = discoveredModels(result.models);
      setDiscovered(choices);
      if (single) setField('model', single);
      requestAnimationFrame(() => {
        const field = formRef.current?.querySelector<HTMLInputElement>('.pi-model-id-field input');
        field?.focus({ preventScroll: true });
        field?.scrollIntoView({ block: 'center' });
      });
      if (!choices.length) setNotice({ text: '服务未返回可选型号，可以手动填写型号 ID。' });
    });
  }

  return (
    <section className="pi-settings-section pi-model-settings pi-model-editing" aria-label="模型" aria-busy={busy}>
      <form
        className="pi-settings-form pi-model-form"
        ref={formRef}
        onSubmit={saveModel}
        onChangeCapture={() => setNotice(undefined)}
        noValidate
        aria-labelledby={`${formId}-title`}
      >
        <div className="me-scroll">
          <div className="me-connection">
            <h3 id={`${formId}-title`} tabIndex={-1}>
              {editor.profile ? '编辑模型' : editor.sibling ? '添加模型' : '添加供应商及首个模型'}
            </h3>
            <div className="me-provider-row" role="group" aria-label="基本连接">
              <div className="me-provider">
                <input
                  aria-label="供应商标识"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={64}
                  pattern="[a-z0-9][a-z0-9._\-]{0,63}"
                  name="provider" aria-invalid={problem === 'provider' || undefined}
                  value={form.provider}
                  disabled={busy}
                  title="供应商标识可自由填写。留空使用 openai-compatible，可使用小写字母、数字、点、下划线和连字符。"
                  placeholder="供应商"
                  onChange={(event) => setField('provider', event.target.value)}
                />
                <select
                  className="me-presets"
                  aria-label={editor.profile || editor.sibling ? '切换供应商' : '选择供应商'}
                  title="使用供应商预设地址和协议，清空原密钥输入与自定义请求头"
                  value={template}
                  disabled={busy}
                  onChange={(event) => selectTemplate(event.target.value)}
                >
                  <option value="">自定义</option>
                  {providerTemplates.map((item) => (
                    <option key={item.provider} value={item.provider}>{item.label}</option>
                  ))}
                </select>
              </div>
              <div className="me-protocol">
                <select
                  aria-label="API 协议" title="接口协议"
                  name="api" aria-invalid={problem === 'api' || undefined}
                  value={form.api}
                  disabled={busy}
                  onChange={(event) => {
                    const api = event.target.value as ModelApi;
                    setForm((previous) => ({
                      ...previous,
                      api,
                      apiKey: '',
                      thinkingMode: 'default',
                      reasoningEffort: '',
                      reasoningEffortLevels: undefined,
                      customEffort: '',
                      outputTokenField: '',
                    }));
                    setReuse(false);
                    setDiscovered([]);
                  }}
                >
                  {(Object.keys(apiLabels) as ModelApi[]).map((api) => (
                    <option key={api} value={api}>
                      {apiLabels[api]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <label className="me-line">
              服务地址
              <input
                required
                type="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                disabled={busy}
                name="baseUrl" aria-invalid={problem === 'baseUrl' || undefined}
                value={form.baseUrl}
                placeholder="填写服务地址"
                onChange={(event) => setField('baseUrl', event.target.value)}
              />
            </label>
            {canReuse && (
              <label className="pi-model-toggle">
                <input
                  type="checkbox"
                  checked={reuse}
                  disabled={busy}
                  onChange={(event) => {
                    setReuse(event.target.checked);
                    setDiscovered([]);
                  }}
                />
                使用此地址已保存的 API Key
              </label>
            )}
            {!reuseKey && (
              <label className="me-line">
                API Key
                <input
                  type="password"
                  required={!keepKey}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={8192}
                  name="apiKey" aria-invalid={problem === 'apiKey' || undefined}
                  value={form.apiKey}
                  disabled={busy}
                  placeholder={keepKey ? '留空以保留原密钥' : '粘贴服务商提供的密钥'}
                  onChange={(event) => setField('apiKey', event.target.value)}
                />
              </label>
            )}
            <div className="pi-model-id-field me-line">
              <label htmlFor={`${formId}-model`}>型号 ID</label>
              <div>
                <input
                  id={`${formId}-model`}
                  list={discovered.length ? `${formId}-options` : undefined}
                  required
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={256}
                  name="model" aria-invalid={problem === 'model' || undefined}
                  value={form.model}
                  disabled={busy}
                  placeholder="填写型号或从列表选择"
                  onChange={(event) => setField('model', event.target.value)}
                />
                <button
                  type="button"
                  className="pi-button"
                  disabled={busy || !form.baseUrl.trim() || (!form.apiKey.trim() && !keepKey && !reuseKey)}
                  onClick={listModels}
                >
                  {discovered.length ? '重新获取' : '获取模型'}
                </button>
              </div>
            </div>
            {discovered.length > 0 && (
              <>
                <datalist id={`${formId}-options`}>
                  {discovered.map((model) => <option key={model} value={model} />)}
                </datalist>
                <small className="model-discovery" role="status">
                  {discovered.length === 1 && form.model === discovered[0]
                    ? '已填入唯一型号，请核对或修改'
                    : `已获取 ${discovered.length} 个型号，可以选择或手动填写`}
                </small>
              </>
            )}
            <button
              type="button"
              className="pi-model-advanced-toggle"
              aria-label="高级设置"
              aria-expanded={advanced}
              aria-controls={`${formId}-advanced`}
              onClick={() => setAdvanced(!advanced)}
            >
              <span className={`pi-model-chevron${advanced ? ' is-expanded' : ''}`} aria-hidden="true" />{' '}
              高级设置
              <small aria-hidden="true">
                {form.thinkingMode === 'reasoning-effort' && form.reasoningEffort
                  ? form.reasoningEffort : thinkingLabels[form.thinkingMode]}
                {' · '}{formatTokenLimit(optionalNumber(form.contextWindow) ?? defaultContextWindow)} Token
                {' · '}{form.supportsImages ? '允许图片' : '仅文本'}
              </small>
            </button>
          </div>
          <div className="pi-model-advanced-fields" id={`${formId}-advanced`} hidden={!advanced}>
            <div className="me-limits">
              <label>
                上下文长度（Token）
                <input
                  type="number"
                  min={2}
                  step={1}
                  placeholder="32768"
                  name="contextWindow" aria-invalid={problem === 'contextWindow' || undefined}
                  value={form.contextWindow}
                  disabled={busy}
                  onChange={(event) => setField('contextWindow', event.target.value)}
                />
              </label>
              <label>
                最大输出（Token）
                <input
                  type="number"
                  min={1}
                  step={1}
                  placeholder="4096"
                  name="maxOutputTokens" aria-invalid={problem === 'maxOutputTokens' || undefined}
                  value={form.maxOutputTokens}
                  disabled={busy}
                  onChange={(event) => setField('maxOutputTokens', event.target.value)}
                />
              </label>
              <label className="me-option" title="仅控制是否允许发送图片，不验证服务商是否支持">
                允许图片输入
                <input
                  type="checkbox"
                  aria-label="允许发送图片输入"
                  className="pref-switch"
                  checked={form.supportsImages}
                  disabled={busy}
                  onChange={(event) => setField('supportsImages', event.target.checked)}
                />
              </label>
            </div>
            <div className="me-reasoning">
              <div className="me-pair">
                <label>
                  思考模式
                  <select
                    name="thinkingMode" aria-invalid={problem === 'thinkingMode' || undefined}
                    value={form.thinkingMode}
                    disabled={busy}
                    onChange={(event) => setField('thinkingMode', event.target.value as ThinkingMode)}
                  >
                    {modeOptions.map((mode) => (
                      <option key={mode} value={mode}>
                        {thinkingLabels[mode]}
                      </option>
                    ))}
                  </select>
                </label>
                {form.thinkingMode === 'reasoning-effort' && (
                  <label>
                    推理档位
                    {form.api === 'anthropic-messages' ||
                      form.api === 'google-generative-ai' ||
                      effortLevels !== undefined ? (
                      <select
                        aria-label="推理档位"
                        required
                        disabled={busy}
                        name="reasoningEffort" aria-invalid={problem === 'reasoningEffort' || undefined}
                        value={form.reasoningEffort}
                        onChange={(event) => setField('reasoningEffort', event.target.value)}
                      >
                        <option value="">选择档位</option>
                        {(effortLevels ?? effortOptions).map((effort) => (
                          <option value={effort} key={effort}>
                            {effort}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <>
                        <input
                          aria-label="推理档位"
                          required
                          list={`${formId}-efforts`}
                          autoComplete="off"
                          spellCheck={false}
                          maxLength={32}
                          pattern="[a-zA-Z][a-zA-Z0-9_.\-]{0,31}"
                          disabled={busy}
                          name="reasoningEffort" aria-invalid={problem === 'reasoningEffort' || undefined}
                          value={form.reasoningEffort}
                          placeholder="选择或填写服务商支持的档位"
                          onChange={(event) => setField('reasoningEffort', event.target.value)}
                        />
                        <datalist id={`${formId}-efforts`}>
                          {effortOptions.map((effort) => (
                            <option value={effort} key={effort} />
                          ))}
                        </datalist>
                      </>
                    )}
                  </label>
                )}
              </div>
              {form.thinkingMode !== 'default' && (
                <small className="pi-model-field-hint">{thinkingHint(form.api, form.thinkingMode)}</small>
              )}
              {form.thinkingMode === 'reasoning-effort' && (
                <div className="pi-model-effort-scope">
                  <label className="me-option">
                    限定可用推理档位
                    <input
                      type="checkbox"
                      className="pref-switch"
                      checked={effortLevels !== undefined}
                      disabled={busy}
                      onChange={(event) =>
                        setField('reasoningEffortLevels', event.target.checked ? effortOptions : undefined)
                      }
                    />
                  </label>
                  {effortLevels !== undefined && (
                    <>
                      <div className="pi-model-effort-options" role="group" aria-label="可用推理档位">
                        {configurableEfforts.map((effort) => {
                          const selected = effortLevels.includes(effort);
                          return (
                            <label className="me-level" key={effort} data-default={effort === form.reasoningEffort || undefined}>
                              <input
                                type="checkbox"
                                aria-label={effort}
                                checked={selected}
                                disabled={
                                  busy ||
                                  (selected &&
                                    (effort === form.reasoningEffort || effortLevels.length === 1))
                                }
                                onChange={(event) => {
                                  setField(
                                    'reasoningEffortLevels',
                                    event.target.checked
                                      ? configurableEfforts.filter(
                                        (value) => value === effort || effortLevels.includes(value),
                                      )
                                      : effortLevels.filter((value) => value !== effort),
                                  );
                                }}
                              />
                              <span>{effort}</span>
                              {effort === form.reasoningEffort && <small aria-hidden="true">默认</small>}
                            </label>
                          );
                        })}
                      </div>
                      <small className="pi-model-field-hint">
                        仅测试默认档位。{(form.api === 'openai-completions' || form.api === 'openai-responses') &&
                          '仅在服务支持时选择 ultra 或 persistent，按原值发送。'}
                      </small>
                      {form.api !== 'anthropic-messages' && form.api !== 'google-generative-ai' && (
                        <div className="pi-model-custom-effort">
                          <input
                            aria-label="自定义档位"
                            placeholder="自定义档位"
                            autoComplete="off"
                            spellCheck={false}
                            maxLength={32}
                            value={form.customEffort}
                            disabled={busy}
                            onChange={(event) => setField('customEffort', event.target.value)}
                          />
                          <button
                            type="button"
                            className="pi-button"
                            disabled={
                              busy ||
                              !validReasoningEffort(form.api, customEffort) ||
                              effortLevels.includes(customEffort)
                            }
                            onClick={() =>
                              setForm((previous) => ({
                                ...previous,
                                reasoningEffortLevels: [...effortLevels, customEffort],
                                customEffort: '',
                              }))
                            }
                          >
                            添加档位
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="me-transport">
              <div className="me-pair">
                {form.api === 'openai-completions' && (
                  <label>
                    最大输出参数
                    <select
                      disabled={busy}
                      name="outputTokenField" aria-invalid={problem === 'outputTokenField' || undefined}
                      value={form.outputTokenField}
                      onChange={(event) =>
                        setField('outputTokenField', event.target.value as Form['outputTokenField'])
                      }
                    >
                      <option value="">自动</option>
                      <option value="max_tokens">max_tokens</option>
                      <option value="max_completion_tokens">max_completion_tokens</option>
                    </select>
                  </label>
                )}
                <label>
                  请求超时（毫秒）
                  <input
                    type="number"
                    min={1}
                    max={2147483647}
                    step={1}
                    name="timeoutMs" aria-invalid={problem === 'timeoutMs' || undefined}
                    value={form.timeoutMs}
                    placeholder="90000"
                    disabled={busy}
                    onChange={(event) => setField('timeoutMs', event.target.value)}
                  />
                </label>
              </div>
              <label>
                自定义请求头
                <textarea
                  aria-label="自定义请求头"
                  rows={2}
                  name="headersText" aria-invalid={problem === 'headersText' || undefined}
                  value={form.headersText}
                  disabled={busy}
                  placeholder="X-Organization: team-a"
                  spellCheck={false}
                  onChange={(event) => setField('headersText', event.target.value)}
                />
                <small className="pi-model-field-hint">
                  每行填写一条，请求头随测试、获取模型和对话发送，并保存在本机。
                </small>
              </label>
            </div>
          </div>
        </div>
        <div className="me-footer">
          <ModelNotice notice={notice} />
          <div className="me-save">
            <p className="pi-settings-hint model-scope">
              文本连接测试通过后才保存，密钥由系统加密。<br />
              测试不验证图片输入和工具调用。
            </p>
            <div className="pi-settings-form-actions">
              <button className="pi-button" type="button" onClick={() => { setNotice(undefined); closeModel(); }} disabled={busy}>
                取消
              </button>
              <button className="pi-button" type="button" onClick={testModel} disabled={busy}>
                测试连接
              </button>
              <button className="pi-button pi-primary" type="submit"
                disabled={busy || !form.model.trim() || !form.baseUrl.trim() || (!form.apiKey.trim() && !keepKey && !reuseKey)}>
                {busy ? '正在处理…' : '保存模型'}
              </button>
            </div>
          </div>
        </div>
      </form>
    </section>
  );
}
