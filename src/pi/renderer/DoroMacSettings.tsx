import { useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  ChatSignal,
  ChatSource,
  ForegroundIssue,
  MacPolicy,
  MacSettingAction,
  MacState,
  WatchBinding,
  WatchChange,
  WatchChoice,
} from '../doro-mac-types';
import './doro-mac.css';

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
  | 'connectFolder'
  | 'disconnectFolder'
  | 'watchChat'
  | 'linkTask';
type Choice<K extends keyof MacPolicy> = { value: MacPolicy[K]; label: string };
type WatchTarget = 'folder' | ChatSource;
type WatchTargetChange = WatchChange & { source: WatchTarget };
type SettingsRequest =
  | { action: Exclude<MacAction, 'linkTask' | 'watchChat'>; patch?: Partial<MacPolicy> }
  | { action: 'watchChat'; source: ChatSource; enabled: boolean }
  | { action: 'linkTask'; link: WatchTargetChange };
type PendingRequest = { ownerId: string; action: MacAction; source?: WatchTarget };
type RetryRequest = { ownerId: string; request: SettingsRequest; expectedTaskId?: string | null };
const chatSources = ['feishu', 'wechat'] as const;
const watchSources = ['folder', ...chatSources] as const;
const chatMeta: Record<ChatSource, string> = { feishu: '飞书', wechat: '微信' };
const watchMeta: Record<WatchTarget, { label: string; content: string; interval: string }> = {
  folder: { label: '目录动态摘要联动', content: '目录变化', interval: '每小时最多一次' },
  feishu: { label: '飞书消息联动', content: '飞书角标增长', interval: '每小时最多联动一次' },
  wechat: { label: '微信消息联动', content: '微信角标增长', interval: '每小时最多联动一次' },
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
    default: return '设置实时生效';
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
        <>
          <rect x="5" y="5" width="14" height="14" rx="3" />
          <path d="M10 9v6m4-6v6" />
        </>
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

function canEnableWatch(state: MacState, source: WatchTarget) {
  if (state.paused) return false;
  return source === 'folder' || (state.accessibility && state.policy.control !== 'off');
}

function canRetryLink(retry: RetryRequest, state: MacState | null) {
  const request = retry.request;
  if (!state || request.action !== 'linkTask') return false;
  const { link } = request;
  const binding = state.triggers?.[link.source];
  if (!binding) return false;
  if (link.taskId === null) {
    return retry.expectedTaskId !== undefined && binding.linked?.taskId === retry.expectedTaskId;
  }
  const { taskId, stamp } = link;
  return (
    canEnableWatch(state, link.source) &&
    !binding.linked &&
    binding.choices.some((choice) => choice.taskId === taskId && choice.stamp === stamp)
  );
}

function retryLabel(retry: RetryRequest) {
  if (retry.request.action !== 'linkTask') return '重试';
  const { link } = retry.request;
  return `${link.taskId === null ? '重试解除' : '重试启用'}${watchMeta[link.source].label}`;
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
  checked,
  disabled,
  onChange,
}: {
  label: string;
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
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
    />
  );
}

function Row({
  title,
  description,
  children,
}: {
  title: string;
  description: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="doro-mac-row">
      <div className="doro-mac-description">
        <h4>{title}</h4>
        <p>{description}</p>
      </div>
      {children}
    </div>
  );
}

export function DoroMacSettings({ ownerId }: { ownerId: string }) {
  const [state, setState] = useState<MacState | null>(null);
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState<RetryRequest | null>(null);
  const [selected, setSelected] = useState<Partial<Record<WatchTarget, string>>>({});
  const active = useRef<{ id: number; ownerId: string } | null>(null);
  const requestSeq = useRef(0);
  const mounted = useRef(true);
  const latestOwner = useRef(ownerId);
  latestOwner.current = ownerId;

  useEffect(() => {
    active.current = null;
    setSelected({});
    setState(null);
    setError('');
    setRetry(null);
    setPending(null);
  }, [ownerId]);

  async function submit(request: SettingsRequest, expectedTaskId?: string | null) {
    const requestOwner = ownerId;
    if (active.current?.ownerId === requestOwner) return;
    const id = ++requestSeq.current;
    active.current = { id, ownerId: requestOwner };
    setPending({
      ownerId: requestOwner,
      action: request.action,
      ...(request.action === 'linkTask' || request.action === 'watchChat'
        ? { source: request.action === 'linkTask' ? request.link.source : request.source }
        : {}),
    });
    setError('');
    setRetry(null);
    try {
      const arg: MacSettingAction =
        request.action === 'linkTask'
          ? { ownerId: requestOwner, action: 'linkTask', link: request.link }
          : request.action === 'watchChat'
          ? {
              ownerId: requestOwner,
              action: 'watchChat',
              chat: { source: request.source, enabled: request.enabled },
            }
          : {
              ownerId: requestOwner,
              action: request.action,
              ...(request.patch ? { patch: request.patch } : {}),
            };
      const next = await Promise.resolve().then(() => window.friendPi.doroMac(arg));
      if (mounted.current && latestOwner.current === requestOwner && active.current?.id === id) {
        setState(next);
        setRetry(null);
        setSelected((current) => {
          let changed = false;
          const nextSelected = { ...current };
          for (const source of watchSources) {
            const taskId = nextSelected[source];
            if (!taskId) continue;
            const choices = next.triggers?.[source]?.choices;
            if (
              (request.action === 'linkTask' && request.link.source === source) ||
              !choices?.some((choice) => choice.taskId === taskId)
            ) {
              delete nextSelected[source];
              changed = true;
            }
          }
          return changed ? nextSelected : current;
        });
      }
    } catch (reason) {
      if (mounted.current && latestOwner.current === requestOwner && active.current?.id === id) {
        setError(errorMessage(reason));
        setRetry({
          ownerId: requestOwner,
          request,
          ...(request.action === 'linkTask' ? { expectedTaskId: expectedTaskId ?? null } : {}),
        });
      }
    } finally {
      if (active.current?.id === id) active.current = null;
      if (mounted.current && latestOwner.current === requestOwner) {
        setPending((current) => (current?.ownerId === requestOwner ? null : current));
      }
    }
  }

  function run(action: Exclude<MacAction, 'linkTask' | 'watchChat'>, patch?: Partial<MacPolicy>) {
    return submit({ action, ...(patch ? { patch } : {}) });
  }

  function runChat(source: ChatSource, enabled: boolean) {
    return submit({ action: 'watchChat', source, enabled });
  }

  function runLink(link: WatchChange, expectedTaskId: string | null) {
    return submit({ action: 'linkTask', link }, expectedTaskId);
  }

  function choose(source: WatchTarget, taskId: string) {
    setSelected((current) => ({ ...current, [source]: taskId }));
    setError('');
    setRetry(null);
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
  const save = (patch: Partial<MacPolicy>) => void run('save', patch);
  const accessNeeded = state !== null && !state.accessibility && policy?.control !== 'off';
  const inputAccessNeeded = state?.inputMonitoring === false && policy?.foreground && !accessNeeded;
  const screenAccessNeeded = state !== null && !state.screenCapture && policy?.visual === true;
  const folderTrigger = state?.triggers?.folder;
  const retryReady =
    retry !== null &&
    retry.ownerId === ownerId &&
    (retry.request.action === 'linkTask'
      ? canRetryLink(retry, state)
      : retry.request.action === 'watchChat' && retry.request.enabled
        ? state !== null && canEnableWatch(state, retry.request.source)
        : true);
  const retryNow = () => {
    if (!retry || retry.ownerId !== ownerId || !retryReady) return;
    if (retry.request.action === 'linkTask') {
      if (!canRetryLink(retry, state)) return;
      void submit(retry.request, retry.expectedTaskId);
    } else {
      void submit(retry.request);
    }
  };

  return (
    <section className="doro-mac-settings" aria-labelledby="doro-mac-heading" aria-busy={busy}>
      <header className="doro-mac-heading">
        <div>
          <span className="doro-mac-eyebrow">个人助理</span>
          <h3 id="doro-mac-heading">电脑操作 · Computer Use</h3>
        </div>
        {state && (
          <span className={`doro-mac-state${state.paused ? ' is-paused' : ''}`}>
            <i aria-hidden="true" />
            {macStateLabel(state)}
          </span>
        )}
      </header>
      <p className="doro-mac-intro">
        {policy?.foreground
          ? '只在个人助理主对话中发起。请点名应用和要做的动作，例如“在计算器中点击数字 3”。'
          : state?.virtualPointer === false
            ? '当前环境支持后台窗口控件。需要鼠标时，可授权个人助理使用前台。'
            : '个人助理使用虚拟鼠标操作后台窗口。你切回目标应用时，个人助理会停止后台操作。'}
      </p>

      {state && (accessNeeded || screenAccessNeeded || inputAccessNeeded || !state.freefallReady || state.inputPosting === false) && (
        <button className="pi-button" type="button" onClick={() => void run('read')} disabled={busy}>
          <Icon name="refresh" size={15} />
          刷新权限
        </button>
      )}
      {state && (accessNeeded || screenAccessNeeded || inputAccessNeeded || !state.freefallReady || state.inputPosting === false) && (
        <button className="pi-button" type="button" onClick={() => void run('reveal')} disabled={busy}>
          在访达中显示授权应用
        </button>
      )}
      {!state ? (
        <div className="doro-mac-loading" role="status">
          <span>{error ? '暂时无法读取设置' : '正在读取电脑操作设置…'}</span>
          {error && (
            <button type="button" className="pi-button" disabled={busy} onClick={() => void run('read')}>
              <Icon name="refresh" size={15} />
              重试
            </button>
          )}
        </div>
      ) : policy ? (
        <>
          <div className="doro-mac-list">
            <Row
              title="当前窗口"
              description="可读取窗口控件。开启操作后，还可在后台点按、滚动、拖动和输入文字。"
            >
              <ChoiceGroup
                label="当前窗口操作"
                value={policy.control}
                choices={controlChoices}
                disabled={busy}
                onChange={(control) => save({ control })}
              />
            </Row>
            {accessNeeded && (
              <div className="doro-mac-access">
                <Icon name="shield" size={20} />
                <div>
                  <strong>需要 macOS 辅助功能权限</strong>
                  <p>在「辅助功能」中开启 Friend Computer Use，返回后刷新权限。</p>
                </div>
                <button
                  type="button"
                  className="pi-button"
                  disabled={busy}
                  onClick={() => void run('access')}
                >
                  {activePending?.action === 'access' ? '正在请求…' : '请求权限'}
                </button>
              </div>
            )}
            <Row
              title="Freefall 前台操作"
              description={state.freefallReady !== true ? '原生组件未就绪，请检查已安装的 Friend 版本并刷新权限。' :
                state.inputPosting === false ? '事件投递未获准。请本人在系统设置中核对辅助功能权限。' :
                '内置于 Friend Computer Use，同时开启窗口操作。主对话按次确认目标，最多两分钟。你一动键鼠即停止，不记录按键。'}
            >
              <Switch
                label="Freefall 前台操作"
                checked={policy.foreground === true}
                disabled={busy || (!policy.foreground && state.freefallReady !== true)}
                onChange={() => save(policy.foreground ? { foreground: false } : { control: 'interact', foreground: true })}
              />
            </Row>
            {inputAccessNeeded && (
              <div className="doro-mac-access">
                <Icon name="shield" size={20} />
                <div>
                  <strong>需要 macOS 输入监控权限</strong>
                  <p>请在「输入监控」中允许 Friend Computer Use 检测你何时接管。未授权时只使用后台。</p>
                </div>
                <button type="button" className="pi-button" disabled={busy} onClick={() => void run('inputAccess')}>
                  {activePending?.action === 'inputAccess' ? '正在请求…' : '请求权限'}
                </button>
              </div>
            )}
            <Row title="当前窗口截图" description="本轮明确要求截图后，才会把目标窗口截图发送给支持图片的对话模型。">
              <Switch
                label="当前窗口截图"
                checked={policy.visual}
                disabled={busy}
                onChange={() => save({ visual: !policy.visual })}
              />
            </Row>
            {screenAccessNeeded && (
              <div className="doro-mac-access">
                <Icon name="shield" size={20} />
                <div>
                  <strong>需要 macOS 录屏权限</strong>
                  <p>在「屏幕与系统音频录制」里允许 Friend Computer Use 读取屏幕。仅截取目标窗口。</p>
                </div>
                <button
                  type="button"
                  className="pi-button"
                  disabled={busy}
                  onClick={() => void run('screenAccess')}
                >
                  {activePending?.action === 'screenAccess' ? '正在请求…' : '请求权限'}
                </button>
              </div>
            )}
            {state.sharedDesktop !== undefined && (
              <Row
                title="共享桌面"
                description="开启后，完整授权的标准或 PTC 会话及其子任务可依次操作后台应用。新会话生效，关闭后立即撤销。"
              >
                <Switch
                  label="共享桌面"
                  checked={state.sharedDesktop}
                  disabled={
                    busy || (!state.sharedDesktop && (state.paused || state.policy.control !== 'interact'))
                  }
                  onChange={() => void run(state.sharedDesktop ? 'unshareDesktop' : 'shareDesktop')}
                />
              </Row>
            )}
            {state.voiceReady !== undefined && (
              <Row
                title="语音模型"
                description={
                  state.voiceReady
                    ? '本地语音模型已就绪。需要修复时可重新离线安装。'
                    : '尚未安装本地语音模型。安装时可自动导入已有缓存，或选择本机模型文件夹。'
                }
              >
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
              </Row>
            )}
            <Row
              title="消息感知"
              description={
                <>
                  仅查看程序坞数字角标。增加时，个人助理将应用名称和时间用于动态摘要。不会读取聊天内容、联系人或发送消息。
                  <span>需要辅助功能和本机读取权限，可随时关闭。</span>
                </>
              }
            >
              <span className="doro-mac-chat-frequency">每分钟一次</span>
            </Row>
            {chatSources.map((source) => (
              <ChatWatcher
                key={source}
                source={source}
                state={state}
                busy={busy}
                pending={activePending}
                selectedTaskId={selected[source]}
                onToggle={(enabled) => void runChat(source, enabled)}
                onSelect={(taskId) => choose(source, taskId)}
                onConfirm={(choice) =>
                  void runLink({ source, taskId: choice.taskId, stamp: choice.stamp }, null)
                }
                onUnlink={(taskId) => void runLink({ source, taskId: null }, taskId)}
              />
            ))}
            <Row
              title="Apple 邮件"
              description="读取邮件标题和发件人，或新建待发送草稿；不读取正文，不参与定时动态摘要。"
            >
              <ChoiceGroup
                label="Apple 邮件"
                value={policy.mail}
                choices={mailChoices}
                disabled={busy}
                onChange={(mail) => save({ mail })}
              />
            </Row>
            <Row
              title="目录动态摘要"
              description={
                <>
                  仅把变动文件数和类型提供给模型，生成动态摘要，不读取内容。
                  {state.folder !== undefined && <span>路径：{state.folder || '未选择目录'}</span>}
                  {(state.folder !== undefined || state.folderError !== undefined) && (
                    <span className={state.folderError ? 'doro-mac-folder-error' : undefined}>
                      状态：{state.folderError || (state.folder ? '目录已连接。' : '未选择目录。')}
                    </span>
                  )}
                  {state.lastArrival !== undefined && <LastArrival at={state.lastArrival} />}
                </>
              }
            >
              <button
                type="button"
                className="pi-button doro-mac-folder-action"
                disabled={busy}
                onClick={() => void run(state.folder ? 'disconnectFolder' : 'connectFolder')}
              >
                {activePending?.action === 'connectFolder'
                  ? '正在选择…'
                  : activePending?.action === 'disconnectFolder'
                    ? '正在解除…'
                    : state.folder
                      ? '解除连接'
                      : '选择目录'}
              </button>
            </Row>
            {folderTrigger && (
              <WatchLink
                source="folder"
                binding={folderTrigger}
                paused={state.paused}
                canEnable={canEnableWatch(state, 'folder')}
                busy={busy}
                pending={activePending}
                selectedTaskId={selected.folder}
                onSelect={(taskId) => choose('folder', taskId)}
                onConfirm={(choice) =>
                  void runLink(
                    { source: 'folder', taskId: choice.taskId, stamp: choice.stamp },
                    null,
                  )
                }
                onUnlink={(taskId) =>
                  void runLink({ source: 'folder', taskId: null }, taskId)
                }
              />
            )}
          </div>

          <div className="doro-mac-footer">
            <button
              type="button"
              className={`pi-button doro-mac-halt${state.paused ? ' is-resume' : ''}`}
              disabled={busy}
              onClick={() => (state.paused ? save({}) : run('halt'))}
            >
              <Icon name={state.paused ? 'play' : 'pause'} size={17} />
              {state.paused
                ? activePending?.action === 'save'
                  ? '正在恢复…'
                  : '恢复电脑操作'
                : activePending?.action === 'halt'
                  ? '正在暂停…'
                  : '暂停电脑操作'}
            </button>
            <p>{state.paused ? '恢复后继续按上方各项设置执行。' : '暂停电脑操作，保留各项设置。'}</p>
            {state.lastAction && <LastAction action={state.lastAction} />}
          </div>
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

function ChatWatcher({
  source,
  state,
  busy,
  pending,
  selectedTaskId,
  onToggle,
  onSelect,
  onConfirm,
  onUnlink,
}: {
  source: ChatSource;
  state: MacState;
  busy: boolean;
  pending: PendingRequest | null;
  selectedTaskId?: string;
  onToggle: (enabled: boolean) => void;
  onSelect: (taskId: string) => void;
  onConfirm: (choice: WatchChoice) => void;
  onUnlink: (taskId: string) => void;
}) {
  const signal = state.chatSignals?.[source];
  const enabled = signal?.enabled ?? false;
  const binding = state.triggers?.[source];
  const canEnable = canEnableWatch(state, source);
  const label = chatMeta[source];
  return (
    <>
      <Row title={label} description={<ChatSignalStatus source={source} signal={signal} />}>
        <Switch
          label={`${label}消息感知${busy && pending?.action === 'watchChat' && pending.source === source ? '，正在更改' : ''}`}
          checked={enabled}
          disabled={busy || (!enabled && !canEnable)}
          onChange={() => onToggle(!enabled)}
        />
      </Row>
      {binding && (binding.choices.length > 0 || binding.linked) && (
        <WatchLink
          source={source}
          binding={binding}
          paused={state.paused}
          canEnable={canEnable}
          busy={busy}
          pending={pending}
          selectedTaskId={selectedTaskId}
          onSelect={onSelect}
          onConfirm={onConfirm}
          onUnlink={onUnlink}
        />
      )}
    </>
  );
}

function ChatSignalStatus({ source, signal }: { source: ChatSource; signal?: ChatSignal }) {
  const status = signal?.state ?? 'off';
  const observedAt = moment(signal?.observedAt);
  const lastIncrease = moment(signal?.lastIncrease);
  return (
    <>
      <span
        id={`doro-mac-chat-${source}-status`}
        role="status"
        aria-live="polite"
        className={status === 'unavailable' ? 'doro-mac-chat-unavailable' : undefined}
      >
        {status === 'sampled'
          ? '已检测到角标状态'
          : status === 'waiting'
            ? '等待首次角标采样'
            : status === 'unavailable'
              ? '暂不可用，请确认应用已运行且已开启数字角标'
              : '未开启'}
        {observedAt ? (
          <>
            {status === 'unavailable' ? '，状态时间：' : '，上次检查：'}
            <time dateTime={observedAt.iso}>{observedAt.text}</time>
          </>
        ) : (
          ''
        )}
      </span>
      {lastIncrease && (
        <span>
          角标最近增长：<time dateTime={lastIncrease.iso}>{lastIncrease.text}</time>
        </span>
      )}
    </>
  );
}

function WatchLink({
  source,
  binding,
  paused,
  canEnable,
  busy,
  pending,
  selectedTaskId,
  onSelect,
  onConfirm,
  onUnlink,
}: {
  source: WatchTarget;
  binding: WatchBinding;
  paused: boolean;
  canEnable: boolean;
  busy: boolean;
  pending: PendingRequest | null;
  selectedTaskId?: string;
  onSelect: (taskId: string) => void;
  onConfirm: (choice: WatchChoice) => void;
  onUnlink: (taskId: string) => void;
}) {
  const meta = watchMeta[source];
  const linked = binding.linked;
  const linkPending = pending?.action === 'linkTask' && pending.source === source;

  if (linked) {
    const linkedChoice = binding.choices.find((choice) => choice.taskId === linked.taskId);
    const queued = moment(linked.queuedAt);
    const lastRun = moment(linked.lastRun);
    return (
      <div className="doro-mac-watch is-linked" role="group" aria-label={`${meta.label}（已开启）`}>
        <div className="doro-mac-watch-head">
          <span className="doro-mac-watch-title">联动任务</span>
          <span className="doro-mac-watch-badge is-on">已开启</span>
        </div>
        <div className="doro-mac-watch-linked">
          <div>
            <span className="doro-mac-watch-linked-label">已联动周期任务</span>
            <strong>{linkedChoice?.title || linked.taskId}</strong>
            {linkedChoice?.schedule && (
              <span className="doro-mac-watch-schedule">原定时：{linkedChoice.schedule}</span>
            )}
          </div>
          <button
            type="button"
            className="pi-button doro-mac-watch-unlink"
            aria-label={`解除${meta.label}`}
            disabled={busy}
            onClick={() => onUnlink(linked.taskId)}
          >
            {linkPending ? '正在解除…' : `解除${meta.label}`}
          </button>
        </div>
        <p className="doro-mac-watch-status" aria-live="polite">
          <span className={queued ? 'is-queued' : undefined}>
            排队：{queued ? <time dateTime={queued.iso}>{queued.text}</time> : '无'}
          </span>
          <span>
            上次启动：{lastRun ? <time dateTime={lastRun.iso}>{lastRun.text}</time> : '尚未启动'}
          </span>
        </p>
        {paused && (
          <p className="doro-mac-watch-hint">电脑操作已暂停，仍可解除联动；恢复后才能重新启用。</p>
        )}
        <WatchRules source={source} label={meta.label} />
      </div>
    );
  }

  const selectedChoice = selectedTaskId
    ? binding.choices.find((choice) => choice.taskId === selectedTaskId)
    : undefined;

  return (
    <div className="doro-mac-watch" role="group" aria-label={`${meta.label}（未开启）`}>
      <div className="doro-mac-watch-head">
        <span className="doro-mac-watch-title">联动任务</span>
        <span className="doro-mac-watch-badge">未开启</span>
      </div>
      {binding.choices.length === 0 ? (
        <p className="doro-mac-watch-empty">暂无可用任务。请先让个人助理安排一项周期任务。</p>
      ) : (
        <>
          <p className="doro-mac-watch-note">
            默认只更新动态摘要。选择任务后可预览，确认后才会自动执行。
          </p>
          <label className="doro-mac-watch-field">
            <span>{`选择${meta.label}任务`}</span>
            <select
              aria-label={`选择${meta.label}任务`}
              value={selectedChoice ? selectedChoice.taskId : ''}
              disabled={busy}
              onChange={(event) => onSelect(event.target.value)}
            >
              <option value="">选择已有周期任务</option>
              {binding.choices.map((choice) => (
                <option key={choice.taskId} value={choice.taskId}>
                  {choice.schedule
                    ? `${choice.title || choice.taskId} · ${choice.schedule}`
                    : choice.title || choice.taskId}
                </option>
              ))}
            </select>
          </label>
          {selectedChoice && (
            <div
              className="doro-mac-watch-preview"
              role="group"
              aria-label={`${meta.label}预览`}
              aria-live="polite"
            >
              <dl className="doro-mac-watch-facts">
                <div>
                  <dt>目标</dt>
                  <dd>{selectedChoice.title || selectedChoice.taskId}</dd>
                </div>
                {selectedChoice.goal && (
                  <div>
                    <dt>任务说明</dt>
                    <dd>{selectedChoice.goal}</dd>
                  </div>
                )}
                {selectedChoice.schedule && (
                  <div>
                    <dt>原定时</dt>
                    <dd>{selectedChoice.schedule}</dd>
                  </div>
                )}
              </dl>
              <WatchRules source={source} label={meta.label} />
            </div>
          )}
          <div className="doro-mac-watch-actions">
            {!canEnable && (
              <span className="doro-mac-watch-hint">启用联动的权限或运行条件尚未满足，仍可保留当前选择。</span>
            )}
            <button
              type="button"
              className="pi-button doro-mac-watch-confirm"
              aria-label={`确认启用${meta.label}`}
              disabled={busy || !canEnable || !selectedChoice}
              onClick={() => selectedChoice && onConfirm(selectedChoice)}
            >
              {linkPending ? '正在启用…' : `确认启用${meta.label}`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function WatchRules({ source, label }: { source: WatchTarget; label: string }) {
  const meta = watchMeta[source];
  const isChat = source === 'feishu' || source === 'wechat';
  return (
    <ul className="doro-mac-watch-rules" aria-label={`${label}规则`}>
      <li>{meta.content}时额外执行一次，不改变原计划。{meta.interval}，多次事件合并。</li>
      <li>{isChat ? '只使用角标变化，不读取聊天内容。' : `不新增${meta.content}读取权限。`}不运行终端命令。</li>
      <li>暂停或接管任务会解除联动。执行结果请在助理工作台查看。</li>
    </ul>
  );
}

function LastArrival({ at }: { at: number }) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const time = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
  return (
    <span className="doro-mac-last-arrival">
      最近事件：<time dateTime={date.toISOString()}>{time}</time>
    </span>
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
