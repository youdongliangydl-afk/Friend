import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import {
  classLabels, dataClasses, sourceLabels, sources, type CompanionCommand, type CompanionPrefs,
  type CompanionProps, type CompanionRun, type CompanionView, type ProfileOption, type SenseRule, type SourceKind,
} from '../companion-contract';
import { sourceObjects, watchedObjects } from '../companion-source-access';
import { personalCalendarSeparator } from '../companion-calendar-scope';
import { CompanionSensePreview } from './CompanionSensePreview';
import { CompanionData } from './CompanionData';
import { FriendMark } from './FriendMark';
import { errorText } from './personal-bridge';
import './companion-settings.css';
import './companion-source-settings.css';

export const companionSettingsSections = [
  ['主动服务', '主动工作', 'smart'],
  ['主动服务', '主动偏好', 'settings'],
  ['主动服务', '主动提醒', 'schedule'],
  ['权限与数据', '应用与服务', 'workbench'],
  ['权限与数据', '电脑感知', 'eye'],
  ['权限与数据', '外部模型', 'shield'],
  ['权限与数据', '数据管理', 'archive'],
  ['使用方式', '快捷键与后台', 'keyboard'],
] as const satisfies readonly (readonly [string, string, IconName])[];
export type CompanionSettingsSection = (typeof companionSettingsSections)[number][1];

const descriptions: Record<CompanionSettingsSection, string> = {
  主动工作: '让 Friend 在授权范围内为你准备工作和生活事项。',
  主动偏好: '告诉 Friend 你想优先关注什么，或排除不想收到的推荐。',
  主动提醒: '决定什么值得打扰你，以及在哪里提醒。',
  应用与服务: '逐项决定 Friend 能读取哪些资料、主动关注哪些更新。',
  电脑感知: '开启后，Friend 可在你允许的应用范围内了解当前正在处理的事项。',
  外部模型: '选择允许各个外部模型服务使用的数据。',
  数据管理: '导出、备份和删除保存在本机的助理数据。',
  快捷键与后台: '设置个人助理的唤起方式，以及关窗后如何运行。',
};

type SettingsUpdate = Extract<CompanionCommand, {op:'update'}>['patch'];
type Notice = {text:string; error?:boolean};
type PageProps = {
  view: CompanionView;
  disabled: boolean;
  send: (command: CompanionCommand, success?: string) => Promise<CompanionView | undefined>;
  update: (patch: SettingsUpdate, success?: string) => Promise<CompanionView | undefined>;
};

function useSettingsAction(run: CompanionRun) {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  async function send(command: CompanionCommand, success?: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await run(command);
      const message = result.message || success;
      if (message) setNotice({ text: message });
      return result;
    } catch (error) {
      setNotice({ text: errorText(error), error: true });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return { busy, notice, send, update: (patch: SettingsUpdate, success?: string) => send({ op: 'update', patch }, success) };
}

function Feedback({ notice }: {notice?:Notice}) {
  return notice && <p className="cmp-feedback" role={notice.error ? 'alert' : 'status'}>{notice.text}</p>;
}

function Switch({ label, checked, disabled, change }: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  change: (checked: boolean) => void;
}) {
  return (
    <button type="button" className="pref-switch cmp-switch" role="switch" aria-label={label} aria-checked={checked}
      disabled={disabled} onClick={() => change(!checked)} />
  );
}

function Badge({ children, tone = 'muted', dot }: {
  children: ReactNode; tone?: 'muted'|'green'|'blue'; dot?: boolean;
}) {
  return <span className="cmp-badge" data-tone={tone}>{dot && <i aria-hidden="true" />}{children}</span>;
}

function Row({ icon, title, subtitle, children, accent, anchor }: {
  icon?: IconName; title: ReactNode; subtitle?: ReactNode; children?: ReactNode; accent?: boolean; anchor?: string;
}) {
  return (
    <div className="pref-row cmp-row" data-pref-anchor={anchor ?? (typeof title === 'string' ? title : undefined)}>
      {icon && <span className="cmp-icon" data-accent={accent || undefined}><Icon name={icon} size={18} /></span>}
      <div className="cmp-row-copy">
        <strong>{title}</strong>
        {subtitle && <small>{subtitle}</small>}
      </div>
      {children && <div className="cmp-row-actions">{children}</div>}
    </div>
  );
}

function Group({ title, children }: {title?:string; children:ReactNode}) {
  return (
    <section className="pref-block cmp-group">
      {title && <h2>{title}</h2>}
      <div className="pref-block-rows cmp-card">{children}</div>
    </section>
  );
}

function Segmented<T extends string>({ label, value, choices, disabled, change }: {
  label: string;
  value: T;
  choices: ReadonlyArray<readonly [T, string]>;
  disabled?: boolean;
  change: (value: T) => void;
}) {
  return (
    <div className="cmp-segmented" role="group" aria-label={label}>
      {choices.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={value === id} disabled={disabled}
          onClick={() => value !== id && change(id)}>{text}</button>
      ))}
    </div>
  );
}

const workModes = [['light', '节制'], ['balanced', '均衡'], ['active', '积极']] as const;
const workRhythms = {
  light: '只准备值得优先处理的事项。',
  balanced: '通常每天准备 3–5 个高价值事项，有价值才推荐。',
  active: '更积极地关注已授权范围内的更新。',
};
const formatTokens = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:4});
const tokenUnit = 10_000;

function shortcutError(view: CompanionView) {
  return view.status?.startsWith('全局快捷键') ? view.status : undefined;
}

function DailyLimit({ view, disabled, update }: PageProps) {
  const limit = view.prefs.dailyLimit;
  const [custom, setCustom] = useState(limit !== undefined);
  const [draft, setDraft] = useState(limit === undefined ? '' : String(limit / tokenUnit));
  const value = Math.round(Number(draft) * tokenUnit);
  const valid = draft.trim() !== '' && Number.isSafeInteger(value) && value > 0;
  return (
    <Row title="每日资源上限" subtitle="达上限后暂停新的自主探索" icon="settings">
      <Segmented label="每日资源上限" value={custom ? 'custom' : 'unlimited'}
        choices={([['unlimited', '不设上限（默认）'], ['custom', '自定义']] as const)}
        disabled={disabled} change={async (next) => {
          if (next === 'custom' || limit === undefined || await update({ dailyLimit: undefined }, '已取消每日资源上限。'))
            setCustom(next === 'custom');
        }} />
      {custom && (
        <form className="cmp-inline-form" onSubmit={(event) => {
          event.preventDefault();
          if (valid) void update({ dailyLimit: value }, '每日上限已保存。');
        }}>
          <label className="cmp-unit">
            <input aria-label="每日资源上限（万 tokens）" type="number" min="0.0001" step="0.0001"
              value={draft} disabled={disabled} onChange={(event) => setDraft(event.target.value)} />
            <span>万 tokens</span>
          </label>
          <button className="cmp-button" type="submit" disabled={disabled || !valid || value === limit}>保存</button>
        </form>
      )}
    </Row>
  );
}

function ProactiveWork({ view, disabled, update, ...rest }: PageProps) {
  const { prefs, profiles, used } = view;
  const limit = prefs.dailyLimit;
  return (
    <>
      <Group title="工作模式">
        <Row title="推荐节奏" subtitle={workRhythms[prefs.mode]} icon="smart" accent>
          <Segmented label="推荐节奏" value={prefs.mode} choices={workModes} disabled={disabled}
            change={(mode) => void update({ mode })} />
        </Row>
      </Group>
      <Group title="模型与资源">
        <Row title="主动工作的模型" subtitle="用于你没有发起新请求时的自主准备" icon="context">
          <select aria-label="主动工作的模型" value={prefs.modelId} disabled={disabled}
            onChange={(event) => void update({ modelId: event.target.value })}>
            <option value="">默认模型</option>
            {prefs.modelId && !profiles.some(({id}) => id === prefs.modelId) &&
              <option value={prefs.modelId} disabled>原模型不可用</option>}
            {profiles.map(({id, label}) => <option key={id} value={id}>{label}</option>)}
          </select>
        </Row>
        <DailyLimit key={limit} view={view} disabled={disabled} update={update} {...rest} />
      </Group>
      <section className="pref-block-rows cmp-card cmp-usage" aria-label="今日已用资源">
        <h2>今日已用</h2>
        <p><strong>{formatTokens.format(used / tokenUnit)}</strong> 万 tokens
          {limit !== undefined && <> / {formatTokens.format(limit / tokenUnit)} 万上限</>}</p>
        {limit !== undefined && (
          <progress className="cmp-progress" max={limit} value={Math.min(limit, used)} aria-label="今日资源上限使用进度" />
        )}
        <div className="cmp-card-foot">
          {limit !== undefined && used >= limit && <Badge tone="blue">已达上限 · 暂停新的自主探索</Badge>}
          <small>明确交办的工作单独处理</small>
        </div>
        {prefs.proactive && view.status && !shortcutError(view) && <p className="cmp-note" role="status">{view.status}</p>}
      </section>
    </>
  );
}

function PreferenceList({ values, title, icon, disabled, save }: {
  values: string[]; title: string; icon: IconName; disabled: boolean;
  save: (values: string[]) => Promise<CompanionView | undefined>;
}) {
  const [draft, setDraft] = useState('');
  const value = draft.trim();
  return (
    <Group title={title}>
      {values.map((item) => (
        <Row key={item} icon={icon} title={item}>
          <button className="cmp-button cmp-quiet" type="button" aria-label={'移除' + title + '中的' + item}
            disabled={disabled} onClick={() => void save(values.filter((value) => value !== item))}>移除</button>
        </Row>
      ))}
      <form className="cmp-inline-form cmp-card-form" onSubmit={async (event) => {
        event.preventDefault();
        if (value && !values.includes(value) && await save([...values, value])) setDraft('');
      }}>
        <input aria-label={'添加' + title} placeholder={title === '重点关注' ? '输入想优先关注的主题' : '输入想排除的主题'}
          value={draft} onChange={(event) => setDraft(event.target.value)} disabled={disabled} maxLength={512} />
        <button type="submit" className="cmp-button" disabled={disabled || !value || values.includes(value)}>添加</button>
      </form>
    </Group>
  );
}

function Preferences({ view, disabled, update }: PageProps) {
  const { focus, exclude } = view.prefs;
  const now = Date.now();
  const suggestions = view.preparations
    .filter((item) => item.state === 'ready' && item.expires > now && !focus.includes(item.title) && !exclude.includes(item.title))
    .filter((item, index, all) => all.findIndex((other) => other.title === item.title) === index)
    .slice(0, 3);
  return (
    <>
      <PreferenceList values={focus} title="重点关注" icon="pin" disabled={disabled}
        save={(focus) => update({ focus }, '重点关注已保存。')} />
      <Group title="助理推测">
        {suggestions.length === 0 && <p className="cmp-empty">暂无可设为重点的准备事项。</p>}
        {suggestions.map((item) => (
          <Row key={item.id} title={item.title} subtitle={item.reason} icon="smart" accent>
            <button type="button" className="cmp-button cmp-tinted" disabled={disabled}
              onClick={() => void update({ focus: [...focus, item.title] }, '已设为重点。')}>设为重点</button>
          </Row>
        ))}
      </Group>
      <PreferenceList values={exclude} title="不推荐" icon="shield" disabled={disabled}
        save={(exclude) => update({ exclude }, '推荐排除范围已保存。')} />
      <p className="cmp-note">排除仅作用于主动推荐。</p>
    </>
  );
}

const toTime = (minutes: number) =>
  [Math.floor(minutes / 60), minutes % 60].map((part) => String(part).padStart(2, '0')).join(':');
const fromTime = (time: string) => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};
const defaultQuietStart = 22 * 60;
const defaultQuietEnd = 8 * 60;

function QuietHours({ view, disabled, update }: PageProps) {
  const { quietStart, quietEnd } = view.prefs;
  const enabled = quietStart !== undefined && quietEnd !== undefined;
  const [start, setStart] = useState(toTime(quietStart ?? defaultQuietStart));
  const [end, setEnd] = useState(toTime(quietEnd ?? defaultQuietEnd));
  const [editing, setEditing] = useState(false);
  const valid = Boolean(start && end && start !== end);
  const saved = enabled && toTime(quietStart) === start && toTime(quietEnd) === end;
  const from = fromTime(start);
  const to = fromTime(end);
  const ranges = !enabled || !valid ? [] : from < to ? [[from, to]] : [[0, to], [from, 1440]];
  const summary = !enabled ? '全天按规则提醒' : !valid ? '请设置两个不同的起止时间' :
    '每天 ' + start + ' 至' + (to < from ? '次日 ' : ' ') + end + (saved ? '' : ' · 预览，尚未保存');
  return (
    <>
      <Group title="免打扰">
        <Row title="每天免打扰" anchor="免打扰" subtitle={summary}>
          <Switch label="免打扰" checked={enabled} disabled={disabled} change={(next) => void update({
            quietStart: next ? defaultQuietStart : undefined, quietEnd: next ? defaultQuietEnd : undefined,
          })} />
        </Row>
        <div className="cmp-time-band">
          <div className="cmp-timeline" role="img" aria-label={'全天时段 · ' + summary}>
            {ranges.filter(([a,b]) => a < b).map(([a,b]) =>
              <i key={a} style={{left: a / 1440 * 100 + '%', width: (b-a) / 1440 * 100 + '%'}} />)}
          </div>
          <div className="cmp-scale">{['00', '06', '12', '18', '24'].map(hour => <span key={hour}>{hour} 时</span>)}</div>
          <div className="cmp-inline-form cmp-time-legend">
            <span>静默</span><span>按规则提醒</span>
            {enabled && !editing && <button className="cmp-button" type="button" disabled={disabled}
              onClick={() => setEditing(true)}>更改时段</button>}
          </div>
        </div>
        {enabled && editing && (
          <form className="cmp-inline-form cmp-card-form" onSubmit={async event => {
            event.preventDefault();
            if (valid && !saved && await update({ quietStart: from, quietEnd: to }, '免打扰时段已保存。')) setEditing(false);
          }}>
            <label>开始 <input aria-label="免打扰开始时间" type="time" required value={start} disabled={disabled}
              onChange={(event) => setStart(event.target.value)} /></label>
            <label>结束 <input aria-label="免打扰结束时间" type="time" required value={end} disabled={disabled}
              onChange={(event) => setEnd(event.target.value)} /></label>
            <button className="cmp-button" type="button" disabled={disabled} onClick={() => {
              setStart(toTime(quietStart)); setEnd(toTime(quietEnd)); setEditing(false);
            }}>取消</button>
            <button className="cmp-button cmp-primary" type="submit" disabled={disabled || saved || !valid}>保存时段</button>
          </form>
        )}
      </Group>
      <p className="cmp-note">静默时不主动推送，待确认事项仍会保留。系统通知还受 macOS 专注模式影响。</p>
    </>
  );
}

const reminderScenes = [['work', '工作'], ['life', '生活']] as const;
const sceneOptions = [['default', '按提醒档位'], ['urgent', '仅紧急提醒'], ['none', '仅在列表展示']] as const;
type SceneOption = (typeof sceneOptions)[number][0];

function Reminders(props: PageProps) {
  const { view: { prefs }, disabled, update } = props;
  return (
    <>
      <Group title="通知">
        <Row icon="chat" title="重要事项" subtitle="提醒发到主对话，普通成果只放在「为你准备」。">
          <Switch label="重要事项提醒" checked={prefs.important} disabled={disabled}
            change={(important) => void update({ important })} />
        </Row>
        <Row icon="schedule" title="紧急事项" subtitle="主对话与 macOS 通知。日程冲突通知隐藏标题和参与人。">
          <Switch label="紧急事项提醒" checked={prefs.urgent} disabled={disabled}
            change={(urgent) => void update({ urgent })} />
        </Row>
      </Group>
      <QuietHours key={[prefs.quietStart, prefs.quietEnd].join('/')} {...props} />
      <Group title="按场景">
        {reminderScenes.map(([scene, label]) => (
          <Row key={scene} icon={scene === 'work' ? 'folder' : 'schedule'} title={label}>
            <select aria-label={label + '场景提醒'} value={prefs.sceneReminders?.[scene] ?? 'default'} disabled={disabled}
              onChange={(event) => void update({
                sceneReminders: { ...prefs.sceneReminders, [scene]: event.target.value as SceneOption },
              })}>
              {sceneOptions.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
            </select>
          </Row>
        ))}
      </Group>
    </>
  );
}

const sourceIcons: Record<SourceKind, IconName> = {
  lark: 'forward', files: 'folder', browser: 'globe', calendar: 'schedule', mail: 'reply', work: 'terminal',
};
const sourceHints: Record<SourceKind, {label:string; placeholder:string; hint:string}> = {
  lark: {
    label: '文档与会话', placeholder: '输入飞书文档链接或 oc_ 开头的会话 ID',
    hint: '每行填写一个文档链接或会话 ID，最多 6 项。文档和会话分别按所填范围读取。',
  },
  files: { label: '文件夹', placeholder: '通过系统选择器选取文件夹', hint: '只读取所选文件夹内可访问的资料。' },
  browser: { label: '网页地址', placeholder: '输入已打开的网页完整 URL', hint: '打开网页会访问该地址。核对页面后，再单独授权读取。' },
  calendar: { label: '日历名称', placeholder: '输入 macOS「日历」中的准确名称', hint: '仅使用已有权限。填写两份日历时，第一份为工作日历，第二份为个人日历。只核对忙闲时段，不读取备注或与会人。' },
  mail: { label: '邮件账户与邮箱', placeholder: '账户名称 / 邮箱名称', hint: '需要本机已有的 Apple Mail 访问权限。' },
  work: { label: '项目文件夹', placeholder: '通过系统选择器选取项目文件夹', hint: '默认只读普通会话的标题、状态和构建错误。更改文件权限后需重新开启主动关注。' },
};

function AccessReview({ title, children, confirm, disabled, cancel, submit }: {
  title: string; children: ReactNode; confirm: string; disabled: boolean; cancel: () => void; submit: () => void;
}) {
  return (
    <section className="cmp-access-review" role="group" aria-label={title}>
      <strong>{title}</strong>
      <p>{children}</p>
      <div className="cmp-form-actions">
        <button type="button" className="cmp-button" disabled={disabled} onClick={cancel}>取消</button>
        <button type="button" className="cmp-button cmp-primary" disabled={disabled} onClick={submit}>{confirm}</button>
      </div>
    </section>
  );
}

type SourceProps = PageProps & {kind: SourceKind};
function SourceEditor({ kind, view, disabled, send, close }: SourceProps & {close:()=>void}) {
  const grant = view.prefs.grants[kind];
  const hints = sourceHints[kind];
  const [review, setReview] = useState(false);
  const [scope, setScope] = useState(grant.scope);
  const [workFiles, setWorkFiles] = useState(!!grant.workFiles);
  const scopeHelp = useId();
  const folder = kind === 'files' || kind === 'work';
  const [firstCalendar, secondCalendar = ''] = scope.split(personalCalendarSeparator);
  const scopeValue = folder ? scope : kind === 'calendar'
    ? firstCalendar.trim() + (secondCalendar.trim() ? personalCalendarSeparator + secondCalendar.trim() : '')
    : scope.trim();
  if (review) return (
    <AccessReview title={'确认' + sourceLabels[kind] + '读取范围？'} confirm="确认范围" disabled={disabled}
      cancel={() => setReview(false)} submit={async () => {
        if (await send({ op: 'source', kind, enabled: true, scope: scopeValue, ...(kind === 'work' && { workFiles }) },
          '读取范围已保存，可测试读取。')) close();
      }}>
      {scopeValue}{kind === 'work' && (workFiles ? ' · 含项目资料文件' : ' · 仅会话状态')}
      <br />此范围会替换原有授权。更换范围或来源身份后，需要重新开启主动关注。
    </AccessReview>
  );
  return (
    <form className="cmp-source-form" onSubmit={event => {
      event.preventDefault();
      if (scopeValue) setReview(true);
    }}>
      <label>
        {hints.label}
        {kind === 'lark' ? (
          <textarea rows={3} value={scope} placeholder={hints.placeholder} aria-describedby={scopeHelp}
            disabled={disabled} onChange={(event) => setScope(event.target.value)} required />
        ) : (
          <input value={kind === 'calendar' ? firstCalendar : scope} placeholder={hints.placeholder} aria-describedby={scopeHelp}
            spellCheck={false} disabled={disabled} readOnly={folder} required={!folder}
            onChange={(event) => setScope(event.target.value + (kind === 'calendar' && secondCalendar
              ? personalCalendarSeparator + secondCalendar : ''))} />
        )}
      </label>
      {kind === 'calendar' && (
        <label>个人日历（可选）
          <input value={secondCalendar} aria-label="个人日历（可选）" placeholder="留空则只读取第一份日历"
            spellCheck={false} disabled={disabled}
            onChange={event => setScope(firstCalendar + personalCalendarSeparator + event.target.value)} />
        </label>
      )}
      <small id={scopeHelp}>{hints.hint}</small>
      {kind === 'work' && <Row title="同时读取项目资料文件" subtitle="允许读取此项目文件夹内的文档和表格，用于摘要或比较版本。">
        <Switch label="同时读取项目资料文件" checked={workFiles} disabled={disabled || !scopeValue}
          change={setWorkFiles} />
      </Row>}
      <div className="cmp-form-actions">
        {kind === 'browser' && (
          <button type="button" className="cmp-button cmp-spacer" disabled={disabled || !scopeValue}
            onClick={() => void send({ op: 'openSourcePage', scope: scopeValue }, '网页已打开，读取权限未变。')}>
            在内置浏览器打开
          </button>
        )}
        {folder && (
          <button type="button" className="cmp-button cmp-spacer" disabled={disabled} onClick={async () => {
            const result = await send({ op: 'pickSourceScope', kind });
            if (result?.pickedScope?.kind === kind) {
              setScope(result.pickedScope.scope);
              setWorkFiles(false);
            }
          }}>选择文件夹</button>
        )}
        <button type="button" className="cmp-button" disabled={disabled} onClick={close}>取消</button>
        <button type="submit" className="cmp-button cmp-primary" disabled={disabled || !scopeValue}>核对范围</button>
      </div>
    </form>
  );
}

function objectDescription(kind: SourceKind, value: string, index: number, workFiles?: boolean) {
  switch (kind) {
    case 'lark': return value.startsWith('oc_') ? '飞书会话' : '飞书文档';
    case 'calendar': return index ? '个人日历' : '工作日历';
    case 'work': return workFiles ? '会话状态和项目资料文件' : '仅会话标题、状态和构建错误';
    default: return sourceHints[kind].label;
  }
}

function SourceScope(props: SourceProps) {
  const { kind, view, disabled, send } = props;
  const grant = view.prefs.grants[kind];
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState<string>();
  const label = sourceLabels[kind];
  const objects = sourceObjects(kind, grant.scope);
  const watched = watchedObjects(kind, grant);
  const status = view.sourceStatus?.[kind];
  const checks = view.sourceChecks?.[kind];
  const restricted = status?.includes('「外部模型」');
  const error = !!status && !checks && !restricted && !/^(已核对 |刚刚核对 · )/.test(status);
  const failed = (index: number) => error || checks?.failed.includes(index);
  const partial = !!checks?.failed.length || status?.startsWith('部分来源不可用');
  const issue = partial || error;
  const setWatch = async (value: string, watch: boolean) => {
    const command: CompanionCommand = kind === 'lark' || kind === 'calendar'
      ? { op: 'watchObjects', kind, scope: grant.scope,
          objects: watch ? [...watched, value] : watched.filter(item => item !== value) }
      : { op: 'source', kind, enabled: true, scope: grant.scope, watch };
    if (await send(command, watch ? '已开启此项主动关注。' : '已关闭此项主动关注。')) setPending(undefined);
  };
  const openEditor = () => { setPending(undefined); setEditing(true); };
  return (
    <>
      <Group title="读取范围">
        <Row icon={sourceIcons[kind]} title={label} subtitle={grant.enabled ? objects.length + ' 项已授权' : '选择允许读取的对象后才能连接。'}>
          {!editing && <button type="button" className="cmp-button" disabled={disabled}
            onClick={openEditor}>{grant.enabled ? '修改范围' : '连接'}</button>}
        </Row>
        {editing ? <SourceEditor {...props} close={() => setEditing(false)} /> : grant.enabled && <>
          {objects.map((value,index) => !failed(index) && (
            <Row key={value} title={value} subtitle={objectDescription(kind,value,index,grant.workFiles)}>
              {checks?.checked.includes(index) ? <Badge tone="green">可读</Badge> : <Badge>已授权</Badge>}
            </Row>
          ))}
          {issue && <div className="cmp-source-error" role="alert">
            <strong>连接异常</strong>
            {objects.map((value,index) => failed(index) && <div key={value}>{value}</div>)}
            <p>{status}</p>
            <button type="button" className="cmp-button" disabled={disabled} onClick={openEditor}>重新连接</button>
          </div>}
          <div className="cmp-source-controls">
            <span className="cmp-note" role="status">{issue ? '恢复连接后可重新核对。' : status ?? '读取尚未核对'}</span>
            <button type="button" className="cmp-button" disabled={disabled} onClick={() => void send({ op: 'sample', kind })}>
              {issue ? '重新测试' : '测试读取'}
            </button>
            <button type="button" className="cmp-button cmp-danger" disabled={disabled}
              onClick={() => void send({ op: 'source', kind, enabled: false, scope: '' }, '已撤销读取与主动关注。')}>
              撤销授权
            </button>
          </div>
        </>}
      </Group>
      {!editing && <>
        <Group title="主动关注">
          {!objects.length && <Row title={label} subtitle="请先授权读取">
            <Switch label={label + '主动关注'} disabled checked={false} change={() => {}} />
          </Row>}
          {objects.map((value,index) => {
            const active = watched.includes(value);
            const unavailable = !!failed(index);
            return <div key={value} className="cmp-watch-item">
              <Row title={objectDescription(kind,value,index,grant.workFiles)} subtitle={value}>
                {unavailable && <Badge>连接异常</Badge>}
                <Switch label={label + '主动关注' + (objects.length > 1 ? ' · ' + value : '')} checked={active}
                  disabled={disabled || (!active && unavailable)}
                  change={watch => watch ? setPending(value) : void setWatch(value, false)} />
              </Row>
              {pending === value && !active && !unavailable && <AccessReview title="允许主动关注？" confirm="允许"
                disabled={disabled} cancel={() => setPending(undefined)} submit={() => void setWatch(value, true)}>
                助理可在后台主动查看「{value}」的变化。其他对象的关注设置保持不变。
              </AccessReview>}
            </div>;
          })}
        </Group>
        <p className="cmp-note">关闭主动关注，仍可按需读取。{!view.prefs.proactive && '主动工作已关闭，开启后才会自动检查。'}</p>
        <Group title="修改与外发">
          <Row icon="shield" title="修改资料或发送消息" subtitle="每次核对具体内容和对象，不能自动代答。">
            <Badge>由你确认</Badge>
          </Row>
        </Group>
      </>}
    </>
  );
}

function Sources(props: PageProps) {
  const [kind, setKind] = useState<SourceKind>('lark');
  const { view } = props;
  const grant = view.prefs.grants[kind];
  const checks = view.sourceChecks?.[kind];
  const status = view.sourceStatus?.[kind];
  const state = !grant.enabled ? '未连接' : checks?.failed.length || status?.startsWith('部分来源不可用') ? '部分可用'
    : checks?.checked.length || /^(已核对 |刚刚核对 · )/.test(status ?? '') ? '已连接'
    : status?.includes('「外部模型」') ? '待授权模型' : status ? '连接异常' : '已授权';
  return (
    <>
      <div className="cmp-source-picker cmp-inline-form" data-pref-anchor="服务授权">
        <select aria-label="切换资料来源" value={kind} disabled={props.disabled}
          onChange={event => setKind(event.target.value as SourceKind)}>
          {sources.map(value => <option key={value} value={value}>{sourceLabels[value]}</option>)}
        </select>
        <Badge tone={state === '已连接' ? 'green' : 'muted'} dot>{state}</Badge>
      </div>
      <SourceScope key={kind + '/' + grant.updatedAt} kind={kind} {...props} />
    </>
  );
}

const levels = [['deny', '禁止'], ['app', '仅应用'], ['window', '应用与窗口'], ['content', '窗口内容']] as const;
const levelDescriptions = {app:'应用名称', window:'应用名称与窗口标题', content:'获准窗口内容'};
const sameBundle = (left: string, right?: string) => left.toLowerCase() === right?.toLowerCase();

function SensingApplications({ view, disabled, send, update }: PageProps) {
  const { apps } = view.prefs;
  const [adding, setAdding] = useState(false);
  const [appList, setAppList] = useState(view.apps ?? []);
  const [bundle, setBundle] = useState('');
  const choices = appList.filter((app) => !apps.some((rule) => sameBundle(rule.bundle, app.bundle)));
  const selected = choices.find((item) => item.bundle === bundle) ?? choices[0];
  const change = (rule: SenseRule) =>
    update({ apps: apps.map((item) => item.bundle === rule.bundle ? rule : item) }, '应用权限已保存。');
  async function refresh() {
    const result = await send({ op: 'applications' });
    if (!result) return;
    setAppList(result.apps ?? []);
    setAdding(true);
  }
  return (
    <Group title="按应用">
      {apps.length === 0 && !adding && <p className="cmp-empty">尚未设置应用权限。</p>}
      {apps.map((app) => (
        <Row key={app.bundle} title={app.name} subtitle={app.level === 'deny' ? '已排除' : levelDescriptions[app.level]}
          icon="workbench" accent={app.level !== 'deny'}>
          <select aria-label={app.name + '的感知权限'} value={app.level} disabled={disabled} onChange={(event) => {
            const level = event.target.value as SenseRule['level'];
            void change({ ...app, level, vision: level === 'deny' || level === 'app' ? false : app.vision });
          }}>
            {levels.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <label className="cmp-check">
            <input type="checkbox" checked={app.vision} aria-label={app.name + '的屏幕画面'}
              disabled={disabled || app.level === 'deny' || (app.level === 'app' && !app.vision) || (!app.vision && !view.senseStatus?.vision)}
              onChange={(event) => void change({ ...app, vision: event.target.checked })} />
            屏幕画面
          </label>
        </Row>
      ))}
      <div className="cmp-card-form">
        {adding ? (
          <div className="cmp-inline-form">
            {selected ? (
              <select aria-label="选择应用" value={selected.bundle} disabled={disabled} onChange={(event) => setBundle(event.target.value)}>
                {choices.map((app) => <option key={app.bundle} value={app.bundle}>{app.name} · {app.bundle}</option>)}
              </select>
            ) : <span className="cmp-note">没有可添加的应用。可打开目标应用后刷新。</span>}
            <button type="button" className="cmp-button" disabled={disabled} onClick={() => void refresh()}>刷新</button>
            <button type="button" className="cmp-button" disabled={disabled} onClick={() => setAdding(false)}>取消</button>
            <button type="button" className="cmp-button cmp-primary" disabled={disabled || !selected} onClick={async () => {
              if (selected && await update({ apps: [...apps, { ...selected, level: 'deny', vision: false }] })) {
                setAdding(false);
                setBundle('');
              }
            }}>添加</button>
          </div>
        ) : (
          <button type="button" className="cmp-button" disabled={disabled} onClick={() => void refresh()}>
            <Icon name="plus" size={16} /> 添加应用
          </button>
        )}
      </div>
    </Group>
  );
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour:'2-digit', minute:'2-digit', hour12:false });
const oneHour = 3_600_000;

function Sensing({ view, disabled, send, update, ...rest }: PageProps & {recordRequested?:boolean}) {
  const [tab, setTab] = useState<'setup'|'history'>(rest.recordRequested ? 'history' : 'setup');
  const [confirm, setConfirm] = useState(false);
  const { prefs, senseStatus, sensingHistory = [] } = view;
  const until = prefs.suspendedUntil;
  const paused = until !== undefined ? until > Date.now() : prefs.suspended;
  const vision = prefs.apps.some((rule) => (rule.level === 'window' || rule.level === 'content') && rule.vision);
  const visionActive = prefs.sensing && vision && senseStatus?.vision === true && !paused && !senseStatus.locked;
  const windowRule = prefs.apps.some((rule) => rule.level === 'window' || rule.level === 'content');
  const recordView = useRef(send);
  recordView.current = send;
  useEffect(() => {
    if (until === undefined || until <= Date.now() || !prefs.sensing) return;
    const timer = setTimeout(() => void recordView.current({ op: 'view' }), Math.min(until - Date.now() + 25, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [until, prefs.sensing]);

  const stop = () => update({ sensing: false, suspended: false, suspendedUntil: undefined });
  const state = !prefs.sensing ? '感知已关闭' : paused ? '感知已暂停' : senseStatus?.app === false
    ? '系统感知不可用' : senseStatus?.locked ? '锁屏时已暂停感知' : '感知已开启';
  const status = (available: boolean | undefined, allowed: boolean) => {
    if (available === false) return <Badge>系统权限不可用</Badge>;
    if (!prefs.sensing) return <Badge>感知关闭</Badge>;
    return allowed ? <Badge tone="blue">已按应用授权</Badge> : <Badge>未授权</Badge>;
  };
  return (
    <>
      <Segmented label="电脑感知页面" value={tab} choices={([['setup', '感知设置'], ['history', '感知记录']] as const)}
        change={setTab} />
      {tab === 'setup' ? (
        <>
          <Group>
            <Row icon="eye" title="主动感知（L3）" subtitle="仅在获准的应用范围内生效" accent>
              <Badge dot tone={prefs.sensing && !paused && senseStatus?.app === true && !senseStatus.locked ? 'green' : 'muted'}>{state}</Badge>
              <Switch label="主动感知（L3）" checked={prefs.sensing} disabled={disabled}
                change={(next) => { if (next) setConfirm(true); else void stop(); }} />
            </Row>
          </Group>
          {confirm && !prefs.sensing && (
            <section className="cmp-callout">
              <h2>开启电脑感知</h2>
              <p>Friend 只使用你的应用授权和本机已有的 macOS 权限。窗口内容及屏幕画面可按应用单独授权。</p>
              <div className="cmp-form-actions">
                <button type="button" className="cmp-button" disabled={disabled} onClick={() => setConfirm(false)}>取消</button>
                <button type="button" className="cmp-button cmp-primary" disabled={disabled} onClick={async () => {
                  if (await update({ sensing: true, suspended: false, suspendedUntil: undefined })) setConfirm(false);
                }}>开启电脑感知</button>
              </div>
            </section>
          )}
          <Group title="权限范围">
            <Row icon="workbench" title="应用与窗口" subtitle="应用名称、获准窗口的标题">
              {windowRule && senseStatus?.window === false ? <Badge>窗口权限不可用</Badge> :
                status(senseStatus?.app, prefs.apps.some((rule) => rule.level !== 'deny'))}
            </Row>
            <Row icon="file" title="窗口内容" subtitle="限获准应用与内容">
              {status(senseStatus?.content, prefs.apps.some((rule) => rule.level === 'content'))}
            </Row>
            <Row icon="eye" title="屏幕画面" subtitle="允许窗口后单独开启，仅在你选择预览时读取">
              {visionActive ? <Badge tone="blue">已按应用开启</Badge>
                : <Badge>{senseStatus?.vision === false ? '系统权限不可用' : '关闭'}</Badge>}
            </Row>
            <div className="cmp-card-form cmp-row-actions">
              <button type="button" className="cmp-button" disabled={disabled}
                onClick={() => void send({ op: 'applications' }, '已检查当前系统权限。')}>检查系统权限</button>
            </div>
          </Group>
          <SensingApplications view={view} disabled={disabled} send={send} update={update} />
          <p className="cmp-note">键盘输入和剪贴板仅在你主动选择或粘贴时提供。</p>
          {prefs.sensing && !paused && !senseStatus?.locked && windowRule && (
            <Group title="本机预览">
              <div className="cmp-card-form">
                <p className="cmp-note">预览 1 分钟后关闭。仅在你选择另存时保存，不发送给模型。</p>
                <CompanionSensePreview key={[view.owner,view.revision,view.senseEpoch].join('/')} disabled={disabled} send={send} />
              </div>
            </Group>
          )}
        </>
      ) : (
        <>
          <Group>
            <Row icon={paused ? 'history' : 'eye'} title={state} accent
              subtitle={paused && until !== undefined ? clock.format(until) + ' 自动恢复' : undefined}>
              {prefs.sensing && (
                <>
                  <button type="button" className="cmp-button cmp-tinted" disabled={disabled} onClick={() => void update({
                    suspended: false, suspendedUntil: paused ? undefined : Date.now() + oneHour,
                  })}>{paused ? '立即恢复' : '暂停 1 小时'}</button>
                  <button type="button" className="cmp-button" disabled={disabled} onClick={() => void stop()}>关闭感知</button>
                </>
              )}
              {!visionActive && <Badge>{prefs.sensing && vision && (paused || senseStatus?.locked) ? '屏幕画面已暂停' : '屏幕画面关闭'}</Badge>}
            </Row>
          </Group>
          <Group title="最近的感知记录">
            {sensingHistory.length === 0 && <p className="cmp-empty">暂无感知记录。</p>}
            {sensingHistory.map((record, index) => (
              <Row key={record.at + '/' + index} icon={record.skipped ? 'shield' : 'workbench'} title={record.name}
                subtitle={record.skipped ? '检测到敏感信息，未采集' :
                  [record.level && levelDescriptions[record.level], record.vision && '屏幕画面'].filter(Boolean).join('、')}>
                {record.skipped && <Badge>已跳过</Badge>}
                {record.bundle && !record.skipped && !prefs.apps.some((app) => sameBundle(app.bundle, record.bundle) && app.level === 'deny') && (
                  <button type="button" className="cmp-button cmp-quiet" aria-label={'排除感知来源 ' + record.name}
                    disabled={disabled} onClick={() => {
                      const bundle = record.bundle;
                      if (!bundle) return;
                      const rule: SenseRule = { bundle, name: record.name, level: 'deny', vision: false };
                      void update({ apps: [...prefs.apps.filter((app) => !sameBundle(app.bundle, bundle)), rule] }, '已排除此应用。');
                    }}>排除来源</button>
                )}
                <time className="cmp-note" dateTime={new Date(record.at).toISOString()}>{clock.format(record.at)}</time>
              </Row>
            ))}
          </Group>
          <p className="cmp-note">原始截图与窗口正文默认不长期保存。</p>
        </>
      )}
    </>
  );
}

const dataInfo = {
  chat: { icon:'chat', hint:'用于处理你发出的请求' },
  memory: { icon:'smart', hint:'个人记忆和长期偏好' },
  apps: { icon:'context', hint:'应用资料、文档标题及日历信息等' },
  context: { icon:'workbench', hint:'来自已获准应用或窗口的信息' },
  vision: { icon:'eye', hint:'截图和屏幕画面' },
} as const satisfies Record<(typeof dataClasses)[number], {icon:IconName; hint:string}>;

function ModelScope({ profile, disabled, saved, send }: {
  profile: ProfileOption;
  disabled: boolean;
  saved: (typeof dataClasses)[number][];
  send: PageProps['send'];
}) {
  const [allow, setAllow] = useState(saved);
  const additions = allow.filter((item) => !saved.includes(item));
  const changed = allow.length !== saved.length || additions.length > 0;
  return (
    <>
      <div className="cmp-check-list" role="group" aria-label={profile.label + '的数据用途'}>
        {dataClasses.map((item) => (
          <label className="cmp-check" key={item}>
            <input type="checkbox" checked={allow.includes(item)} disabled={disabled}
              onChange={(event) => setAllow(event.target.checked ? [...allow, item] : allow.filter((value) => value !== item))} />
            {classLabels[item]}
          </label>
        ))}
      </div>
      {additions.length > 0 && (
        <div className="cmp-review"><strong>新增数据用途</strong><p>{additions.map((item) => classLabels[item]).join('、')}</p></div>
      )}
      <div className="cmp-form-actions">
        <button type="button" className="cmp-button" disabled={!changed || disabled} onClick={() => setAllow(saved)}>取消修改</button>
        <button type="button" className="cmp-button cmp-primary" disabled={!changed || disabled}
          onClick={() => void send({ op: 'model', identity: profile.identity, allow: dataClasses.filter((item) => allow.includes(item)) },
            '模型数据授权已保存。')}>确认数据范围</button>
      </div>
    </>
  );
}

function ModelData({ view, disabled, send, requested }: PageProps & {requested?:string}) {
  const current = view.mainProfileId
    ? view.profiles.find((profile) => profile.id === view.mainProfileId)
    : view.profiles.find((profile) => profile.active);
  const [selected, setSelected] = useState(requested ?? current?.id ?? view.profiles[0]?.id ?? '');
  const target = view.profiles.find((profile) => profile.id === selected);
  const currentAllow = current ? view.prefs.modelGrants[current.identity] ?? [] : [];
  const targetAllow = target ? view.prefs.modelGrants[target.identity] ?? [] : [];
  return (
    <>
      <Group>
        <Row icon="context" title="当前模型服务"
          subtitle={current?.label ?? (view.mainProfileId ? '当前配置的模型不可用' : '尚未配置模型服务')} accent>
          {current && <Badge tone={currentAllow.length ? 'green' : 'muted'}>
            {currentAllow.length ? '已授权 ' + currentAllow.length + ' 类数据' : '等待你确认'}
          </Badge>}
        </Row>
      </Group>
      <div className="cmp-grid cmp-model-grid">
        <Group title="当前数据范围">
          {dataClasses.map((item) => (
            <Row key={item} icon={dataInfo[item].icon} title={classLabels[item]} subtitle={dataInfo[item].hint}>
              <Badge tone={currentAllow.includes(item) ? 'green' : 'muted'}>{currentAllow.includes(item) ? '允许' : '关闭'}</Badge>
            </Row>
          ))}
        </Group>
        <section className="pref-block cmp-group">
          <h2>管理模型授权</h2>
          <div className="cmp-callout">
            {view.profiles.length > 0 ? (
              <>
                <label className="cmp-field">
                  模型服务
                  <select value={target?.id ?? ''} disabled={disabled} onChange={(event) => setSelected(event.target.value)}>
                    {!target && <option value="" disabled>请选择可用的模型服务</option>}
                    {view.profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
                  </select>
                </label>
                {target && <ModelScope key={target.identity + '/' + targetAllow.join(',')} profile={target}
                  saved={targetAllow} send={send} disabled={disabled} />}
              </>
            ) : <p>请在「模型」中配置服务后，再确认其可以使用的数据。</p>}
          </div>
          <p className="cmp-note">每个模型服务独立授权。服务地址或模型变更时需要重新确认相应数据范围。</p>
        </section>
      </div>
    </>
  );
}

const modifierLabels: Record<string, string> = {
  Command:'⌘', Cmd:'⌘', CommandOrControl:'⌘', CmdOrCtrl:'⌘', Control:'⌃', Ctrl:'⌃', Alt:'⌥', Option:'⌥', Shift:'⇧',
};
const acceleratorKeys: Record<string, string> = {
  Space:'Space', Enter:'Return', NumpadEnter:'Return', Tab:'Tab', Backspace:'Backspace', Delete:'Delete',
  ArrowLeft:'Left', ArrowRight:'Right', ArrowUp:'Up', ArrowDown:'Down', Home:'Home', End:'End',
  PageUp:'PageUp', PageDown:'PageDown', Insert:'Insert', Comma:',', Period:'.', Minus:'-',
};

function shortcutFromKey(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.nativeEvent.isComposing || !(event.metaKey || event.ctrlKey || event.altKey)) return;
  const modifiers = [
    event.metaKey && 'Command', event.ctrlKey && 'Control', event.altKey && 'Option', event.shiftKey && 'Shift',
  ].filter(Boolean);
  const code = event.code;
  const key = acceleratorKeys[code] ?? (/^Key[A-Z]$|^Digit[0-9]$/.test(code) ? code.at(-1) :
    /^F(?:[1-9]|1[0-9]|20)$/.test(code) ? code : undefined);
  return key && [...modifiers, key].join('+');
}

function Desktop({ view, disabled, send, update }: PageProps) {
  const { prefs } = view;
  const [edit, setEdit] = useState(false);
  const [recording, setRecording] = useState(false);
  const [draft, setDraft] = useState(prefs.shortcut);
  const issue = shortcutError(view);
  function close() {
    setRecording(false);
    setEdit(false);
  }
  return (
    <>
      <Group title="快捷唤起">
        <Row title="全局快捷键" subtitle="打开同一主对话的悬浮窗，支持文字和语音" icon="keyboard" accent>
          <span className="cmp-keyset">
            {prefs.shortcut.split('+').filter(Boolean).map((key, index) => <kbd key={index}>{modifierLabels[key] ?? key}</kbd>)}
          </span>
          <button className="cmp-button" type="button" aria-expanded={edit} disabled={disabled} onClick={() => {
            if (edit) close();
            else { setDraft(prefs.shortcut); setEdit(true); }
          }}>更改</button>
        </Row>
        {issue && <p className="cmp-feedback cmp-shortcut-issue" role="alert">{issue}</p>}
        {edit && (
          <form className="cmp-source-form" onSubmit={async (event) => {
            event.preventDefault();
            if (draft.trim() && await update({ shortcut: draft.trim() }, '全局快捷键已保存。')) close();
          }}>
            <label>全局快捷键
              <input value={draft} placeholder="Option+Space" spellCheck={false} disabled={disabled}
                onChange={(event) => setDraft(event.target.value)} required />
            </label>
            <div className="cmp-form-actions">
              <button type="button" className="cmp-button cmp-spacer" aria-pressed={recording} disabled={disabled}
                onClick={() => setRecording(!recording)} onBlur={() => setRecording(false)}
                onKeyDown={(event) => {
                  if (!recording || (event.key === 'Tab' && !(event.metaKey || event.ctrlKey || event.altKey))) return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === 'Escape') setRecording(false);
                  else {
                    const value = shortcutFromKey(event);
                    if (value) { setDraft(value); setRecording(false); }
                  }
                }}>{recording ? '请按快捷键，Esc 取消' : '录入按键'}</button>
              <button type="button" className="cmp-button" disabled={disabled} onClick={close}>取消</button>
              <button type="submit" className="cmp-button cmp-primary" disabled={disabled || !draft.trim()}>保存</button>
            </div>
          </form>
        )}
        <Row title="唤起时关联上下文" subtitle="默认附上当前获准的内容，可在悬浮窗移除或手动选择" icon="workbench">
          <Switch label="唤起时关联上下文" checked={prefs.autoContext} disabled={disabled}
            change={(autoContext) => void update({ autoContext })} />
        </Row>
        <div className="cmp-card-form">
          <button type="button" className="cmp-button cmp-tinted" disabled={disabled}
            onClick={() => void send({ op: 'openOverlay' })}>打开悬浮窗</button>
        </div>
      </Group>
      <Group title="后台运行">
        <Row title="菜单栏" subtitle="关主窗口后继续工作，完全退出时停止" icon="workbench">
          {view.trayActive !== undefined &&
            <Badge tone={view.trayActive ? 'green' : 'muted'} dot>{view.trayActive ? '运行中' : '未显示'}</Badge>}
        </Row>
        <Row title="登录时自动启动" subtitle="登录 macOS 时启动 Friend" icon="settings">
          <Switch label="登录时自动启动" checked={prefs.login} disabled={disabled} change={(login) => void update({ login })} />
        </Row>
      </Group>
      <p className="cmp-note">即时关联仅在唤起时使用，电脑感知另行设置。</p>
    </>
  );
}

export function CompanionSettings({
  view, run, onChat, section = '主动工作', modelRequest, searchAnchor, embedded,
}: CompanionProps & {section?:CompanionSettingsSection; modelRequest?:string; searchAnchor?:string; embedded?:boolean}) {
  return <SettingsContent key={view.owner + '/' + section} {...{ view, run, onChat, section, modelRequest, searchAnchor, embedded }} />;
}

function SettingsContent({ view, run, onChat, section, modelRequest, searchAnchor, embedded }: CompanionProps & {
  section: CompanionSettingsSection; modelRequest?: string; searchAnchor?: string; embedded?: boolean;
}) {
  const { busy, notice, send, update } = useSettingsAction(run);
  const [confirmProactive, setConfirmProactive] = useState(false);
  const props = { view, disabled: busy, send, update };
  const { proactive, proactiveConsent } = view.prefs;
  const title = section === '外部模型' ? '外部模型数据' : section;
  return (
    <div className="companion-settings" aria-label={title} aria-busy={busy || undefined}>
      <header className="cmp-heading">
        <div>{!embedded && <h1>{title}</h1>}<p>{descriptions[section]}</p></div>
        {section === '主动工作' && (
          <div className="cmp-row-actions">
            <Badge tone={proactive ? 'green' : 'muted'} dot>{proactive ? '已启用' : '未启用'}</Badge>
            <Switch label="主动服务" checked={proactive} disabled={busy} change={(enabled) => {
              if (enabled && proactiveConsent !== 'granted') setConfirmProactive(true);
              else void update({ proactive: enabled });
            }} />
          </div>
        )}
        {section === '主动偏好' && (
          <button type="button" className="cmp-button" onClick={() => onChat()}>
            <Icon name="chat" size={17} /> 在主对话修改
          </button>
        )}
      </header>
      <Feedback notice={notice} />
      {section === '主动工作' && confirmProactive && !proactive && (
        <section className="cmp-callout">
          <h2>开启主动服务</h2>
          <p>Friend 可以在已授权范围内主动准备成果。将以均衡模式使用已配置的模型，可能产生费用。电脑感知单独开启。</p>
          <div className="cmp-form-actions">
            <button type="button" className="cmp-button" disabled={busy} onClick={() => setConfirmProactive(false)}>取消</button>
            <button type="button" className="cmp-button cmp-primary" disabled={busy} onClick={async () => {
              if (await update({ proactive: true, proactiveConsent: 'granted', mode: 'balanced' }))
                setConfirmProactive(false);
            }}>开启均衡模式</button>
          </div>
        </section>
      )}
      {section === '主动工作' && <ProactiveWork {...props} />}
      {section === '主动偏好' && <Preferences {...props} />}
      {section === '主动提醒' && <Reminders {...props} />}
      {section === '应用与服务' && <Sources {...props} />}
      {section === '电脑感知' && (
        <Sensing key={searchAnchor === '感知记录' ? 'history' : 'setup'} recordRequested={searchAnchor === '感知记录'} {...props} />
      )}
      {section === '外部模型' && <ModelData key={modelRequest} requested={modelRequest} {...props} />}
      {section === '数据管理' && <CompanionData view={view} run={run} onChat={onChat} />}
      {section === '快捷键与后台' && <Desktop {...props} />}
    </div>
  );
}

export function companionWelcomeStep(prefs: CompanionPrefs): 'questionnaire'|'consent'|undefined {
  if (prefs.welcome === 'new') return 'questionnaire';
  if (prefs.proactiveConsent === undefined) return 'consent';
}

const focusChoices = ['工作与项目', '学习与研究', '日常安排', '出行与生活'];

export function CompanionWelcome({ view, run, onClose }: CompanionProps & {onClose:()=>void}) {
  const { prefs } = view;
  const [name, setName] = useState(prefs.name);
  const [role, setRole] = useState(prefs.role);
  const [focus, setFocus] = useState(prefs.focus);
  const [recentGoal, setRecentGoal] = useState(prefs.recentGoal ?? '');
  const { busy, notice, update } = useSettingsAction(run);
  const title = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const step = companionWelcomeStep(prefs);
  useEffect(() => {
    if (step === 'consent') heading.current?.focus();
  }, [step]);

  function submitQuestionnaire(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void update({ welcome: 'complete', name: name.trim(), role: role.trim(), focus, recentGoal: recentGoal.trim() });
  }
  async function decide(proactive: boolean) {
    const result = await update(proactive ?
      { proactive, proactiveConsent: 'granted', mode: 'balanced' } :
      { proactive, proactiveConsent: 'declined' });
    if (result) onClose();
  }
  if (!step) return null;
  if (step === 'questionnaire') {
    return (
      <form className="companion-welcome cmp-questionnaire" aria-labelledby={title} aria-busy={busy || undefined}
        onSubmit={submitQuestionnaire}>
        <FriendMark size={30} />
        <header>
          <h1 id={title}>你好，希望我怎么称呼你？</h1>
          <p>下面都可以不填。以后也能在「关于你」里补充或修改。</p>
        </header>
        <input aria-label="希望我怎么称呼你" placeholder="例如，小林" autoComplete="nickname" maxLength={160}
          value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
        <label>平时主要做什么？
          <input placeholder="例如，产品设计" maxLength={320} value={role} disabled={busy}
            onChange={(event) => setRole(event.target.value)} />
        </label>
        <fieldset disabled={busy}>
          <legend>希望我优先帮你做什么？</legend>
          <div className="cmp-focus-options">
            {focusChoices.map((choice) => (
              <button key={choice} type="button" className="cmp-button" aria-pressed={focus.includes(choice)}
                onClick={() => setFocus((values) => values.includes(choice) ? values.filter((value) => value !== choice) : [...values, choice])}>
                {choice}{focus.includes(choice) && <Icon name="check" size={15} />}
              </button>
            ))}
          </div>
        </fieldset>
        <label>近期最想完成什么？
          <input placeholder="例如，把周五的产品评审准备好。" maxLength={1024} value={recentGoal} disabled={busy}
            onChange={(event) => setRecentGoal(event.target.value)} />
        </label>
        <Feedback notice={notice} />
        <footer className="cmp-welcome-actions">
          <button className="cmp-button cmp-quiet" type="button" disabled={busy}
            onClick={() => void update({ welcome: 'skipped' })}>跳过问卷</button>
          <button className="cmp-button cmp-primary" type="submit" disabled={busy}>继续</button>
        </footer>
      </form>
    );
  }
  return (
    <section className="companion-welcome cmp-consent" aria-labelledby={title} aria-busy={busy || undefined}>
      <header>
        <h1 id={title} ref={heading} tabIndex={-1}>{prefs.name && prefs.name + '，'}欢迎使用 Friend。</h1>
        <p>{prefs.recentGoal ? <>你提到想完成「{prefs.recentGoal}」。可以先发来相关资料。</>
          : '你可以发来一份资料、交代一件事，也可以先聊聊最近的安排。'}</p>
      </header>
      <div className="cmp-consent-card">
        <h2>需要我主动为你准备吗？</h2>
        <p>即使你没有发起新对话，我也可以在已授权范围内调用 Work，准备值得你看的成果。</p>
        <dl>
          <div><dt>工作模式</dt><dd>均衡</dd></div>
          <div><dt>每日资源上限</dt><dd>{prefs.dailyLimit === undefined ? '未设置' : formatTokens.format(prefs.dailyLimit / tokenUnit) + ' 万 tokens'}</dd></div>
          <div><dt>电脑感知</dt><dd>{prefs.sensing ? '已单独开启' : '关闭'}</dd></div>
        </dl>
        <p className="cmp-note">会使用你配置的模型，可能产生费用。可在设置中更换模型或限制用量。</p>
        <p className="cmp-note">外部模型的数据用途可在设置中分别授权。你可以先使用主对话。</p>
        <Feedback notice={notice} />
        <div className="cmp-welcome-choices">
          <button className="cmp-button cmp-primary" type="button" disabled={busy}
            onClick={() => void decide(true)}>开启均衡模式</button>
          <button className="cmp-button" type="button" disabled={busy}
            onClick={() => void decide(false)}>暂不开启</button>
        </div>
      </div>
    </section>
  );
}
