import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type {
  ChatSource,
  ForegroundIssue,
  MacPolicy,
  MacSettingAction,
  MacState,
  WatchBinding,
  WatchSource,
} from '../doro-mac-types';
import { Icon as Glyph } from '../../renderer/Icons';
import { MacSettingsIcon } from './MacSettingsEntry';
import { macSection } from './mac-settings-search';
import { computerCapabilities } from './computer-capabilities';
import { FreefallPermission } from './FreefallPermission';
import './doro-mac.css';
import './computer-capabilities.css';

type MacAction =
  | 'read'
  | 'save'
  | 'halt'
  | 'access'
  | 'screenAccess'
  | 'inputAccess'
  | 'reveal'
  | 'installVoice'
  | 'shareDesktop'
  | 'unshareDesktop'
  | 'disconnectFolder'
  | 'watchChat'
  | 'linkTask';
type Choice<K extends keyof MacPolicy> = { value: MacPolicy[K]; label: string };
type SettingsRequest =
  | { action: Exclude<MacAction, 'linkTask' | 'watchChat'>; patch?: Partial<MacPolicy> }
  | { action: 'watchChat'; source: ChatSource }
  | { action: 'linkTask'; source: WatchSource };
type PendingRequest = { ownerId: string; action: MacAction; source?: WatchSource };
type RetryRequest = { ownerId: string; request: SettingsRequest; expectedTaskId?: string };
const chatSources = ['feishu', 'wechat'] as const;
const chatMeta: Record<ChatSource, string> = { feishu: '飞书', wechat: '微信' };
const watchLabels: Record<WatchSource, string> = {
  folder: '目录动态摘要联动',
  feishu: '飞书消息联动',
  wechat: '微信消息联动',
};

const controlChoices: Choice<'control'>[] = [
  { value: 'off', label: '关闭' },
  { value: 'read', label: '读取' },
  { value: 'interact', label: '操作' },
];
const mailChoices: Choice<'mail'>[] = [
  { value: 'off', label: '关闭' },
  { value: 'read', label: '读取' },
  { value: 'draft', label: '拟草稿' },
];
const foregroundIssueLabels: Record<ForegroundIssue, string> = {
  permission: '前台已停止 · 系统权限不足',
  locked: '前台已停止 · 桌面已锁定或不可用',
  changed: '前台已停止 · 目标窗口已变化',
  expired: '前台已停止 · 操作超时',
  unavailable: '前台已停止 · 状态无法核实',
  stopped: '前台已停止',
  restarted: '上次前台操作随应用退出而停止',
};

function macStateLabel(state: MacState) {
  if (state.paused) return '电脑操作已暂停';
  switch (state.foregroundState) {
    case 'preparing': return '正在核对前台窗口';
    case 'waiting': return '已让出前台，等待空闲';
    case 'active': return '正在使用前台';
    case 'blocked': return foregroundIssueLabels[state.foregroundActivity?.issue ?? 'unavailable'];
    default: return computerCapabilities(state).off ? '全部关闭' : '设置实时生效';
  }
}

function Icon({ name, size = 20 }: { name: 'pause' | 'play' | 'shield' | 'refresh'; size?: number }) {
  return (
    <svg
      className="doro-mac-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {name === 'pause' ? (
        <path d="M8 5v14m8-14v14" />
      ) : name === 'play' ? (
        <>
          <rect x="5" y="5" width="14" height="14" rx="3" />
          <path d="m10 9 5 3-5 3Z" />
        </>
      ) : name === 'shield' ? (
        <path d="M12 3 5.5 5.5v5.8c0 4.1 2.7 7.7 6.5 9.7 3.8-2 6.5-5.6 6.5-9.7V5.5ZM9 12l2 2 4-4" />
      ) : (
        <>
          <path d="M20 11a8 8 0 1 0-2.3 6M20 5v6h-6" />
        </>
      )}
    </svg>
  );
}

function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^.*Error: /, '').trim() || '操作未完成，请重试。';
}

function moment(at: number | undefined) {
  if (at === undefined) return null;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  return {
    iso: date.toISOString(),
    text: new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date),
  };
}

function canRetryLink(retry: RetryRequest, state: MacState | null) {
  const request = retry.request;
  return request.action === 'linkTask' && retry.expectedTaskId !== undefined &&
    state?.triggers?.[request.source]?.linked?.taskId === retry.expectedTaskId;
}

function retryLabel(retry: RetryRequest) {
  return retry.request.action === 'linkTask' ? '重试解除' + watchLabels[retry.request.source] : '重试';
}

function ChoiceGroup<K extends keyof MacPolicy>({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  label: string;
  value: MacPolicy[K];
  choices: Choice<K>[];
  disabled: boolean;
  onChange: (value: MacPolicy[K]) => void;
}) {
  return (
    <div className="doro-mac-choices" role="group" aria-label={label}>
      {choices.map((choice) => (
        <button
          key={String(choice.value)}
          type="button"
          aria-pressed={value === choice.value}
          disabled={disabled}
          onClick={() => onChange(choice.value)}
        >
          {choice.label}
        </button>
      ))}
    </div>
  );
}

function Switch({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      className="doro-mac-switch"
      role="switch"
      aria-label={label}
      aria-describedby={description}
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
    />
  );
}

function Row({ title, description, children }: {
  title?: string; description: ReactNode; children: ReactNode;
}) {
  return (
    <div className="doro-mac-row" data-pref-anchor={title}>
      <div className="doro-mac-description">
        {title && <h4>{title}</h4>}
        <p>{description}</p>
      </div>
      {children}
    </div>
  );
}

/** Both settings pages edit the same Host policy. No model or system grants are written here. */
function DesktopPermissions({ state, info, pending, save, onOpenModel, onOpenSystem }: {
  state: MacState;
  info: ReturnType<typeof computerCapabilities>;
  pending?: MacAction;
  save: (patch: Partial<MacPolicy>) => void;
  onOpenModel?: () => void;
  onOpenSystem?: () => void;
}) {
  const screen = state.policy.screenPerception === true;
  const sensitive = state.policy.allowSensitive === true;
  const screenBusy = !!pending && !(pending === 'read' && screen);
  const sensitiveBusy = !!pending && !(pending === 'read' && sensitive);
  const screenText = useId();
  const sensitiveText = useId();
  return (
    <div className="mac-task-permissions">
      <section className="mac-task-rule" data-pref-anchor="屏幕感知">
        <header>
          <MacSettingsIcon label="屏幕感知" />
          <h4>屏幕感知</h4>
          <Switch label="屏幕感知" description={screenText} checked={screen} disabled={screenBusy}
            onChange={() => save({ screenPerception: !screen })} />
        </header>
        <p id={screenText}>优先读控件，按需查看局部、窗口或屏幕画面。已授权范围内无需逐次确认。</p>
        <div className="mac-task-status">
          <span role="status" data-active={info.screenReady}>
            {info.screenStatus}
          </span>
          {screen && <button type="button" disabled={screenBusy} onClick={() => save({ screenPerception: false })}>
            撤销屏幕感知
          </button>}
        </div>
      </section>
      <section className="mac-task-rule" data-pref-anchor="允许操作敏感场景">
        <header>
          <MacSettingsIcon label="允许操作敏感场景" />
          <h4>允许操作敏感场景</h4>
          <Switch label="允许操作敏感场景" description={sensitiveText} checked={sensitive} disabled={sensitiveBusy}
            onChange={() => save({ allowSensitive: !sensitive })} />
        </header>
        <p id={sensitiveText}>遇到敏感场景时，在原任务许可内继续操作。不会自动开启读屏、收音或新增模型权限。</p>
        <div className="mac-task-status">
          <span role="status" data-active={sensitive && !state.paused}>
            {sensitive ? state.paused ? '已开启 · 暂停中' : '已开启 · 仅限有效任务' : '遇到敏感场景暂停'}
          </span>
        </div>
      </section>
      <div className="mac-task-boundaries">
        <div><strong>当前模型</strong><span>{info.model}</span>
          {onOpenModel && <button type="button" onClick={onOpenModel}>管理数据授权</button>}
        </div>
        <div><strong>系统权限</strong><span>{info.system}</span>
          {onOpenSystem && <button type="button" onClick={onOpenSystem}>查看系统权限</button>}
        </div>
        <p>看屏不授予控制权，系统保护仍生效。外发前由你确认收件人和全文。撤销后停止后续读取或敏感操作，已提交的内容不会撤回。</p>
      </div>
    </div>
  );
}

type Navigation = { expanded?: string; select: (title?: string) => void };

export function MacOption({ title, value, navigation, children, warning }: {
  title: string; value: string; navigation: Navigation; children: ReactNode; warning?: boolean;
}) {
  const id = useId();
  const open = navigation.expanded === title;
  return (
    <section className="mac-option" data-pref-anchor={title}>
      <button type="button" className="mac-option-label" aria-expanded={open} aria-controls={id}
        aria-label={title} aria-describedby={id + '-value'} onClick={() => navigation.select(open ? undefined : title)}>
        <strong>{title}</strong>
        <span id={id + '-value'} data-warning={warning || undefined}>{value}</span>
        <span className="mac-option-chevron" aria-hidden="true">›</span>
      </button>
      <div id={id} className="mac-option-body" hidden={!open}>
        {children}
      </div>
    </section>
  );
}

export function MacComputerHeading({ state, overview, busy, pending, toggle, open, perceptionOnly }: {
  perceptionOnly?: boolean;
  state: MacState | null;
  overview: boolean;
  busy: boolean;
  pending?: MacAction;
  toggle: () => void;
  open: () => void;
}) {
  const info = state && computerCapabilities(state);
  return (
    <header className="doro-mac-heading ff-header" data-overview={overview || undefined}
      data-pref-anchor="电脑操作">
      <div className="ff-heading">
        <div>
          <MacSettingsIcon label="电脑操作" />
          <h3 id="doro-mac-heading">{perceptionOnly ? '电脑感知与操作' : '电脑操作'}</h3>
          {state && !overview && <span className={'doro-mac-state' + (state.paused ? ' is-paused' : '')}>
            {macStateLabel(state)}
          </span>}
        </div>
        {info && state && <p>{overview ? '当前窗口、前台操作、截图均已关闭。' :
          state.paused ? info.preferences : perceptionOnly ? '两项权限独立设置，默认都关闭。' : '暂停会保留各项设置。'}</p>}
      </div>
      {info && state && (overview ? (
        <button type="button" className="mac-open-settings" onClick={open}>查看设置</button>
      ) : (
        <button type="button" className="pi-button doro-mac-halt" disabled={busy && (pending !== 'read' || state.paused)} onClick={toggle}>
          <Icon name={state.paused ? 'play' : 'pause'} size={17} />
          {state.paused ? pending === 'save' ? '正在恢复…' :
            info.off ? '解除暂停' : '恢复电脑操作' :
            pending === 'halt' ? '正在暂停…' : '暂停电脑操作'}
        </button>
      ))}
      {state?.paused && <p className="ff-resume-note">解除暂停沿用现有设置，不会新增权限，也不会重放旧指令。</p>}
    </header>
  );
}

export function DoroMacSettings({ ownerId, onStateChange, searchAnchor, searchSerial, onOpenSources,
  perceptionOnly, onOpenModel, onOpenSystem }: {
  perceptionOnly?: boolean;
  onOpenModel?: () => void;
  onOpenSystem?: () => void;
  ownerId: string;
  onStateChange?: (state: MacState) => void;
  searchAnchor?: string;
  searchSerial?: number;
  onOpenSources?: () => void;
}) {
  const [expanded, select] = useState(() => macSection(searchAnchor));
  useLayoutEffect(() => {
    if (searchAnchor) select(macSection(searchAnchor));
  }, [searchAnchor, searchSerial]);
  const navigation = { expanded, select };
  const [state, setState] = useState<MacState | null>(null);
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState<RetryRequest | null>(null);
  const active = useRef<{ id: number; ownerId: string; action: MacAction } | null>(null);
  const requestSeq = useRef(0);
  const mounted = useRef(true);
  const latestOwner = useRef(ownerId);
  latestOwner.current = ownerId;

  useEffect(() => {
    active.current = null;
    setState(null);
    setError('');
    setRetry(null);
    setPending(null);
  }, [ownerId]);

  async function submit(request: SettingsRequest, expectedTaskId?: string) {
    const requestOwner = ownerId;
    // A slow focus refresh must not block a stop or a revocation.
    const stopping = request.action === 'halt' || (request.action === 'save' &&
      (request.patch?.screenPerception === false || request.patch?.allowSensitive === false));
    if (active.current?.ownerId === requestOwner && !(active.current.action === 'read' && stopping)) return;
    const id = ++requestSeq.current;
    active.current = { id, ownerId: requestOwner, action: request.action };
    setPending({
      ownerId: requestOwner,
      action: request.action,
      ...('source' in request && { source: request.source }),
    });
    setError('');
    setRetry(null);
    try {
      const arg: MacSettingAction =
        request.action === 'linkTask'
          ? { ownerId: requestOwner, action: 'linkTask', link: { source: request.source, taskId: null } }
          : request.action === 'watchChat'
          ? {
              ownerId: requestOwner,
              action: 'watchChat',
              chat: { source: request.source, enabled: false },
            }
          : {
              ownerId: requestOwner,
              action: request.action,
              ...(request.patch ? { patch: request.patch } : {}),
            };
      const next = await Promise.resolve().then(() => window.friendPi.doroMac(arg));
      if (mounted.current && latestOwner.current === requestOwner && active.current?.id === id) {
        setState(next);
        onStateChange?.(next);
        setRetry(null);
      }
    } catch (reason) {
      if (mounted.current && latestOwner.current === requestOwner && active.current?.id === id) {
        // A save can persist before the subsequent macOS status check fails.
        // Never offer to replay an unverified permission change. Reload the Host state first.
        if (request.action === 'save' && request.patch &&
            ('screenPerception' in request.patch || 'allowSensitive' in request.patch)) {
          setState(null);
          setError('暂时无法核对权限更改，请重新读取设置。');
          return;
        }
        setError(errorMessage(reason));
        setRetry({
          ownerId: requestOwner,
          request,
          expectedTaskId,
        });
      }
    } finally {
      if (active.current?.id === id) {
        active.current = null;
        if (mounted.current && latestOwner.current === requestOwner) setPending(null);
      }
    }
  }

  function run(action: Exclude<MacAction, 'linkTask' | 'watchChat'>, patch?: Partial<MacPolicy>) {
    return submit({ action, ...(patch ? { patch } : {}) });
  }

  useEffect(() => {
    mounted.current = true;
    void run('read');
    const refresh = () => {
      if (!active.current || active.current.ownerId !== ownerId) void run('read');
    };
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      mounted.current = false;
    };
  }, [ownerId]);

  const activePending = pending && pending.ownerId === ownerId ? pending : null;
  const busy = activePending !== null;
  const policy = state?.policy;
  const info = state && computerCapabilities(state);
  const save = (patch: Partial<MacPolicy>) => void run('save', patch);
  const accessNeeded = state !== null && !state.accessibility && (policy?.control !== 'off' || policy?.screenPerception === true);
  const inputAccessNeeded = state?.inputMonitoring === false && policy?.foreground && !accessNeeded;
  const screenAccessNeeded = state !== null && !state.screenCapture && (policy?.visual === true || policy?.screenPerception === true);
  const folderTrigger = state?.triggers?.folder;
  const legacyFolder = !!state?.folder || !!state?.folderError;
  const legacyChats = chatSources.filter((source) => state?.chatSignals?.[source]?.enabled || state?.triggers?.[source]?.linked);
  const retryReady =
    retry !== null &&
    retry.ownerId === ownerId &&
    (retry.request.action !== 'linkTask' || canRetryLink(retry, state));
  const retryNow = () => {
    if (!retry || retry.ownerId !== ownerId || !retryReady) return;
    void submit(retry.request, retry.expectedTaskId);
  };

  const overview = !perceptionOnly && expanded === '电脑操作' && !!info?.off && !state?.paused && !state?.freefallSession &&
    !state?.foregroundState;
  const missing = info?.missing.split(' · ').filter(Boolean) ?? [];
  const permissionStatus = accessNeeded ? '需要辅助功能权限' : inputAccessNeeded ? '需要输入监控权限' :
    screenAccessNeeded ? '需要录屏权限' : missing.length > 1 ? `${missing.length} 项待核对` :
    missing[0] ?? '已就绪';

  return (
    <section className="doro-mac-settings mac-preferences" aria-labelledby="doro-mac-heading" aria-busy={busy}>
      <MacComputerHeading perceptionOnly={perceptionOnly} state={state} overview={overview} busy={busy} pending={activePending?.action}
        toggle={() => state?.paused ? save({}) : void run('halt')} open={() => select(undefined)} />
      {!state ? (
        <div className="doro-mac-loading" role="status">
          <span>{error ? retry ? '暂时无法读取设置' : error : '正在读取电脑操作设置…'}</span>
          {error && (
            <button type="button" className="pi-button" disabled={busy} onClick={() => void run('read')}>
              <Icon name="refresh" size={15} />
              重试
            </button>
          )}
        </div>
      ) : policy && info ? (
        <>
          {state.freefallSession && <FreefallPermission key={state.freefallSession.token} ownerId={ownerId}
            grant={state.freefallSession} onChange={() => void run('read')}/>}
          {!overview && <div className="mac-computer-options">
            <DesktopPermissions state={state} info={info} pending={activePending?.action} save={save}
              onOpenModel={onOpenModel} onOpenSystem={onOpenSystem} />
            {!perceptionOnly && <>
            <MacOption title="当前窗口" navigation={navigation}
              value={{ off: '关闭', read: '读取', interact: '操作' }[policy.control]}>
              <Row description="读取可查看目标窗口控件。操作还允许点按、滚动、拖动和输入。你切回目标应用时，助理会停止后台操作。">
                <ChoiceGroup label="当前窗口操作" value={policy.control} choices={controlChoices}
                  disabled={busy} onChange={(control) => save({ control })}/>
              </Row>
            </MacOption>
            <MacOption title="Freefall 前台操作" navigation={navigation} value={policy.foreground ? '开启' : '关闭'}>
              <Row description={state.freefallReady !== true ? '原生组件未就绪，请检查 Friend 版本并刷新权限。' :
                  '开启后将同时允许后台窗口操作。首次操作前须在主对话确认目标和范围。接手键鼠即可停止。'}>
                <Switch label="Freefall 前台操作" checked={policy.foreground === true}
                  disabled={busy || (!policy.foreground && state.freefallReady !== true)}
                  onChange={() => save(policy.foreground ? { foreground: false } : { control: 'interact', foreground: true })}/>
              </Row>
            </MacOption>
            <MacOption title="当前窗口截图" navigation={navigation} value={policy.visual ? '开启' : '关闭'}>
              <Row description="需同时允许读取窗口。仅在本轮明确要求截图时，才把目标窗口截图交给支持图片且已获授权的对话模型。此项不会开启屏幕感知。">
                <Switch label="当前窗口截图" checked={policy.visual} disabled={busy} onChange={() => save({ visual: !policy.visual })}/>
              </Row>
            </MacOption>
            {state.sharedDesktop !== undefined && (
              <MacOption title="共享桌面" navigation={navigation} value={state.sharedDesktop ? '开启' : '关闭'}>
                <Row description="开启后，完整授权的标准或 PTC 会话及其子任务可依次操作后台应用。仅对新会话生效，关闭后立即撤销。">
                  <Switch label="共享桌面" checked={state.sharedDesktop}
                    disabled={busy || (!state.sharedDesktop && (state.paused || state.policy.control !== 'interact'))}
                    onChange={() => void run(state.sharedDesktop ? 'unshareDesktop' : 'shareDesktop')}/>
                </Row>
              </MacOption>
            )}
            <div className="ff-system">
              <MacOption title="系统权限" navigation={navigation} value={permissionStatus} warning={!!info.missing}>
                <div className="ff-system-actions-panel">
                  <div className="ff-system-copy">
                    <span role="status" data-ready={!info.missing}>{info.missing || '辅助功能、输入监控与键鼠事件可用'}</span>
                    <p>请本人在「系统设置」的「隐私与安全性」中核对 Friend Computer Use，返回后刷新权限。</p>
                  </div>
                  <div className="ff-system-actions">
                    <button className="pi-button" type="button" onClick={() => void run('reveal')} disabled={busy}>
                      <Glyph name="folder" size={15}/>在访达中显示待授权应用
                    </button>
                    <button className="pi-button" type="button" onClick={() => void run('read')} disabled={busy}>
                      <Icon name="refresh" size={15}/>刷新权限
                    </button>
                  </div>
                  {accessNeeded && <button className="pi-button" type="button" onClick={() => void run('access')} disabled={busy}>
                    请求辅助功能权限
                  </button>}
                  {inputAccessNeeded && <button className="pi-button" type="button" onClick={() => void run('inputAccess')} disabled={busy}>
                    请求输入监控权限
                  </button>}
                  {screenAccessNeeded && <button className="pi-button" type="button" onClick={() => void run('screenAccess')} disabled={busy}>
                    请求录屏权限
                  </button>}
                </div>
              </MacOption>
            </div>
            {!info.off && !state.paused && <p className="doro-mac-intro">{info.ability}</p>}
            </>}
          </div>}
          {!perceptionOnly && <div className="doro-mac-list mac-other-options">
            {state.voiceReady !== undefined && (
              <div className="mac-voice-option" data-pref-anchor="语音模型">
                <div>
                  <strong>语音模型</strong>
                  <span>{state.voiceReady ? '已就绪' : '未安装'}</span>
                  <p>听写只填入草稿，通话时可以连续说。</p>
                </div>
                <button
                  type="button"
                  className="pi-button doro-mac-voice-action"
                  disabled={busy}
                  onClick={() => void run('installVoice')}
                >
                  {activePending?.action === 'installVoice'
                    ? state.voiceReady
                      ? '正在修复…'
                      : '正在安装…'
                    : state.voiceReady
                      ? '修复语音模型'
                      : '安装语音模型'}
                </button>
              </div>
            )}
            <MacOption title="消息感知" navigation={navigation} value={legacyChats.length ? '升级后已停用' : '已停用'}>
              <Row description="旧版飞书和微信角标感知已停用。飞书资料可在「应用与服务」另行授权读取。">
                {onOpenSources && <button className="pi-button" type="button" disabled={busy} onClick={onOpenSources}>
                  前往应用与服务
                </button>}
              </Row>
              {chatSources.map((source) => {
                const authorized = state.chatSignals?.[source]?.enabled === true;
                const binding = state.triggers?.[source];
                const revoking = activePending?.action === 'watchChat' && activePending.source === source;
                return (
                  <div key={source}>
                    <Row title={chatMeta[source]} description={authorized ? '旧授权可撤销。' : '无旧角标授权。'}>
                      {authorized && (
                        <button className="pi-button" type="button" disabled={busy}
                          aria-label={'撤销' + chatMeta[source] + '旧角标授权'}
                          onClick={() => void submit({ action: 'watchChat', source })}>
                          {revoking ? '正在撤销…' : '撤销旧授权'}
                        </button>
                      )}
                    </Row>
                    <LegacyWatchLink source={source} binding={binding} busy={busy} pending={activePending}
                      onUnlink={(taskId) => void submit({ action: 'linkTask', source }, taskId)} />
                  </div>
                );
              })}
            </MacOption>
            <MacOption title="Apple 邮件" navigation={navigation}
              value={{ off: '关闭', read: '读取', draft: '拟草稿' }[policy.mail]}>
              <Row
                description="仅按你的请求读取邮件标题和发件人，或新建待发送草稿。"
              >
                <ChoiceGroup
                  label="Apple 邮件"
                  value={policy.mail}
                  choices={mailChoices}
                  disabled={busy}
                  onChange={(mail) => save({ mail })}
                />
              </Row>
            </MacOption>
            <MacOption title="目录动态摘要" navigation={navigation}
              value={legacyFolder || folderTrigger?.linked ? '升级后已停用' : '已停用'}>
              <Row
                description={
                  <>
                    旧版目录动态摘要已停用。可以在「应用与服务」指定要读取的文件夹。
                    {state.folder && <span>旧目录：{state.folder}</span>}
                  </>
                }
              >
                {onOpenSources && <button className="pi-button" type="button" disabled={busy} onClick={onOpenSources}>
                  前往应用与服务
                </button>}
              </Row>
              {legacyFolder && (
                <Row description="解除旧目录连接">
                  <button type="button" className="pi-button doro-mac-folder-action" disabled={busy}
                    onClick={() => void run('disconnectFolder')}>
                    {activePending?.action === 'disconnectFolder' ? '正在解除…' : '解除连接'}
                  </button>
                </Row>
              )}
              <LegacyWatchLink source="folder" binding={folderTrigger} busy={busy} pending={activePending}
                onUnlink={(taskId) => void submit({ action: 'linkTask', source: 'folder' }, taskId)} />
            </MacOption>
          </div>}

          {!perceptionOnly && state.lastAction && <div className="doro-mac-footer"><LastAction action={state.lastAction}/></div>}
        </>
      ) : null}
      {error && state && (
        <div className="doro-mac-error" role="alert">
          <span>
            {error}{' '}
            {retry?.request.action === 'installVoice'
              ? '语音模型安装未完成。'
              : retry?.request.action === 'linkTask'
                ? '联动未更改。'
                : '设置未更改。'}
          </span>
          {retry && retryReady && (
            <button type="button" disabled={busy} onClick={retryNow}>
              {retryLabel(retry)}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function LegacyWatchLink({ source, binding, busy, pending, onUnlink }: {
  source: WatchSource;
  binding?: WatchBinding;
  busy: boolean;
  pending: PendingRequest | null;
  onUnlink: (taskId: string) => void;
}) {
  if (!binding?.linked) return null;
  const { linked } = binding;
  const label = watchLabels[source];
  const choice = binding.choices.find((item) => item.taskId === linked.taskId);
  const lastRun = moment(linked.lastRun);
  const unlinking = pending?.action === 'linkTask' && pending.source === source;
  return (
    <div className="doro-mac-watch" role="group" aria-label={label + '（已停用）'}>
      <div className="doro-mac-watch-head">
        <span className="doro-mac-watch-title">旧联动任务</span>
        <span className="doro-mac-watch-badge">升级后已停用</span>
      </div>
      <div className="doro-mac-watch-linked">
        <div>
          <strong>{choice?.title || linked.taskId}</strong>
          {choice?.schedule && <span className="doro-mac-watch-schedule">原定时：{choice.schedule}</span>}
        </div>
        <button type="button" className="pi-button doro-mac-watch-unlink"
          aria-label={'解除' + label} disabled={busy} onClick={() => onUnlink(linked.taskId)}>
          {unlinking ? '正在解除…' : '解除联动'}
        </button>
      </div>
      {lastRun && <p className="doro-mac-watch-status">
        <span>上次联动：<time dateTime={lastRun.iso}>{lastRun.text}</time></span>
      </p>}
    </div>
  );
}

function LastAction({ action }: { action: NonNullable<MacState['lastAction']> }) {
  const date = new Date(action.at);
  if (Number.isNaN(date.getTime())) return null;
  const time = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return (
    <p className="doro-mac-last-action">
      最近操作：<span>{action.label}</span>
      <time dateTime={date.toISOString()}>{time}</time>
    </p>
  );
}
