import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import {
  classLabels, dataClasses, sourceLabels, sources, type CompanionCommand, type CompanionPrefs,
  type CompanionProps, type CompanionRun, type CompanionView, type ProfileOption, type SenseRule, type SourceKind,
} from '../companion-contract';
import { sourceObjects, watchedObjects } from '../companion-source-access';
import { millions } from '../companion-budget';
import { CompanionBudget } from './CompanionBudget';
import { personalCalendarSeparator } from '../companion-calendar-scope';
import { CompanionSensePreview } from './CompanionSensePreview';
import { CompanionData } from './CompanionData';
import { WakeShortcut } from './WakeShortcut';
import { FriendMark } from './FriendMark';
import { errorText } from './personal-bridge';
import './companion-settings.css';
import './companion-source-settings.css';

export const companionSettingsSections = [
  ['主动服务', '主动工作', 'smart'],
  ['主动服务', '主动提醒', 'schedule'],
  ['权限与数据', '应用与服务', 'workbench'],
  ['权限与数据', '电脑感知', 'eye'],
  ['权限与数据', '外部模型', 'shield'],
  ['权限与数据', '数据管理', 'archive'],
  ['使用方式', '快捷键与后台', 'keyboard'],
] as const satisfies readonly (readonly [string, string, IconName])[];
export type CompanionSettingsSection = (typeof companionSettingsSections)[number][1];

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
  return { busy, notice, send, clearNotice: () => setNotice(undefined), update: (patch: SettingsUpdate, success?: string) => send({ op: 'update', patch }, success) };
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

function Group({ title, children, anchor }: {title?:string; children:ReactNode; anchor?:string}) {
  return (
    <section className="pref-block cmp-group" data-pref-anchor={anchor}>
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

type BudgetLinks = { openScope?: (section:'应用与服务'|'主动提醒') => void };

function shortcutError(view: CompanionView) {
  return view.status?.startsWith('全局快捷键') ? view.status : undefined;
}

function ProactiveWork({ view, disabled, update, openScope }: PageProps & BudgetLinks) {
  const { prefs, profiles } = view;
  return (
    <>
      <CompanionBudget key={prefs.monthlyLimit ?? 'none'} view={view} disabled={disabled}
        save={monthlyLimit => void update({monthlyLimit}, monthlyLimit === undefined ? '已取消上限' : '预算已保存')} />
      <Group>
        {openScope && <>
          <Row title="已授权资料" icon="workbench">
            <button className="cmp-button" type="button" onClick={() => openScope('应用与服务')}>管理来源</button>
          </Row>
          <Row title="提醒与免打扰" icon="schedule">
            <button className="cmp-button cmp-quiet" type="button" onClick={() => openScope('主动提醒')}>调整提醒</button>
          </Row>
        </>}
        <Row title="主动工作的模型" icon="context">
          <select aria-label="主动工作的模型" value={prefs.modelId} disabled={disabled}
            onChange={(event) => void update({ modelId: event.target.value })}>
            <option value="">默认模型</option>
            {prefs.modelId && !profiles.some(({id}) => id === prefs.modelId) &&
              <option value={prefs.modelId} disabled>原模型不可用</option>}
            {profiles.map(({id, label}) => <option key={id} value={id}>{label}</option>)}
          </select>
        </Row>
      </Group>
      {prefs.proactive && view.status && !shortcutError(view) && <p className="cmp-note" role="status">{view.status}</p>}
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
  const summary = !enabled ? undefined : !valid ? '起止时间不能相同' :
    '每天 ' + start + ' 至' + (to < from ? '次日 ' : ' ') + end + (saved ? '' : ' · 未保存');
  return (
    <>
      <Group>
        <Row title="免打扰" subtitle={summary}>
          <Switch label="免打扰" checked={enabled} disabled={disabled} change={(next) => void update({
            quietStart: next ? defaultQuietStart : undefined, quietEnd: next ? defaultQuietEnd : undefined,
          })} />
        </Row>
        {enabled && <div className="cmp-time-band">
          <div className="cmp-timeline" role="img" aria-label={summary}>
            {ranges.filter(([a,b]) => a < b).map(([a,b]) =>
              <i key={a} style={{left: a / 1440 * 100 + '%', width: (b-a) / 1440 * 100 + '%'}} />)}
          </div>
          <div className="cmp-scale">{['00', '06', '12', '18', '24'].map(hour => <span key={hour}>{hour} 时</span>)}</div>
          <div className="cmp-inline-form cmp-time-legend">
            <span>静默</span><span>按规则提醒</span>
            {enabled && !editing && <button className="cmp-button" type="button" disabled={disabled}
              onClick={() => setEditing(true)}>更改时段</button>}
          </div>
        </div>}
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
        <Row icon="chat" title="重要事项" subtitle="主对话">
          <Switch label="重要事项提醒" checked={prefs.important} disabled={disabled}
            change={(important) => void update({ important })} />
        </Row>
        <Row icon="schedule" title="紧急事项" subtitle="主对话和 macOS 通知">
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
const sourceHints: Record<SourceKind, {label:string; placeholder?:string; hint?:string}> = {
  lark: {
    label: '文档与会话', placeholder: '飞书文档链接或会话 ID',
    hint: '每行一项，最多 6 项',
  },
  files: { label: '文件夹' },
  browser: { label: '网页地址', placeholder: 'https://…' },
  calendar: { label: '工作日历', placeholder: 'macOS 日历名称', hint: '仅忙闲时段' },
  mail: { label: '邮件账户与邮箱', placeholder: '账户名称 / 邮箱名称' },
  work: { label: '项目文件夹' },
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
function SourceEditor({ kind, view, disabled, send, close, reconnect }: SourceProps & {close:()=>void; reconnect:boolean}) {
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
  const changedScope = !grant.enabled || scopeValue !== grant.scope || (kind === 'work' && workFiles !== !!grant.workFiles);
  const changed = reconnect || changedScope;
  if (review && changed) return (
    <AccessReview title={'确认' + sourceLabels[kind] + '读取范围？'} confirm="确认范围" disabled={disabled}
      cancel={() => setReview(false)} submit={async () => {
        if (await send({ op: 'source', kind, enabled: true, scope: scopeValue, ...(kind === 'work' && { workFiles }) },
          '读取范围已保存')) close();
      }}>
      {scopeValue}{kind === 'work' && (workFiles ? ' · 含项目资料文件' : ' · 仅会话状态')}
      {grant.enabled && <><br />{changedScope ? '替换授权 · 需重新开启主动关注' : '来源变更时需重新开启主动关注'}</>}
    </AccessReview>
  );
  return (
    <form className="cmp-source-form" onSubmit={event => {
      event.preventDefault();
      if (scopeValue && changed) setReview(true);
    }}>
      <label>
        {hints.label}
        {kind === 'lark' ? (
          <textarea rows={3} value={scope} placeholder={hints.placeholder} aria-describedby={hints.hint ? scopeHelp : undefined}
            disabled={disabled} onChange={(event) => setScope(event.target.value)} required />
        ) : (
          <input value={kind === 'calendar' ? firstCalendar : scope} placeholder={hints.placeholder} aria-describedby={hints.hint ? scopeHelp : undefined}
            spellCheck={false} disabled={disabled} readOnly={folder} required={!folder}
            onChange={(event) => setScope(event.target.value + (kind === 'calendar' && secondCalendar
              ? personalCalendarSeparator + secondCalendar : ''))} />
        )}
      </label>
      {kind === 'calendar' && (
        <label>个人日历（可选）
          <input value={secondCalendar} aria-label="个人日历（可选）"
            spellCheck={false} disabled={disabled}
            onChange={event => setScope(firstCalendar + personalCalendarSeparator + event.target.value)} />
        </label>
      )}
      {hints.hint && <small id={scopeHelp}>{hints.hint}</small>}
      {kind === 'work' && <Row title="读取项目文件">
        <Switch label="读取项目文件" checked={workFiles} disabled={disabled || !scopeValue}
          change={setWorkFiles} />
      </Row>}
      <div className="cmp-form-actions">
        {kind === 'browser' && (
          <button type="button" className="cmp-button cmp-spacer" disabled={disabled || !scopeValue}
            onClick={() => void send({ op: 'openSourcePage', scope: scopeValue }, '网页已打开')}>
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
        <button type="submit" className="cmp-button cmp-primary" disabled={disabled || !scopeValue || !changed}>核对范围</button>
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

function sourceState(view: CompanionView, kind: SourceKind) {
  if (!view.prefs.grants[kind].enabled) return '未连接';
  const checks = view.sourceChecks?.[kind];
  const status = view.sourceStatus?.[kind];
  if (checks?.failed.length || status?.startsWith('部分来源不可用')) return '部分可用';
  if (checks) return checks.checked.length ? '已连接' : '已授权';
  if (!status) return '已授权';
  if (/^(已核对 |刚刚核对 · )/.test(status)) return '已连接';
  return status.includes('「外部模型」') ? '待授权模型' : '连接异常';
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
  const state = sourceState(view,kind);
  const failed = (index: number) => state === '连接异常' || checks?.failed.includes(index);
  const issue = state === '部分可用' || state === '连接异常';
  // Background checks can cover only the watched subset of the authorized scope.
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
        {editing ? <SourceEditor {...props} reconnect={issue} close={() => setEditing(false)} /> : !grant.enabled ?
          <Row icon={sourceIcons[kind]} title={label}>
            <button type="button" className="cmp-button" disabled={disabled} onClick={openEditor}>连接</button>
          </Row> : <>
          {objects.map((value,index) => !failed(index) && (
            <Row key={value} title={value} subtitle={objectDescription(kind,value,index,grant.workFiles)}>
              {checks?.checked.includes(index) ? <Badge tone="green">可读</Badge> : <Badge>已授权</Badge>}
            </Row>
          ))}
          {issue && <div className="cmp-source-error" role="alert">
            {state === '部分可用' && <strong>连接异常</strong>}
            {objects.map((value,index) => failed(index) && <div key={value}>{value}</div>)}
            <p>{status || '读取失败'}</p>
            <button type="button" className="cmp-button" disabled={disabled} onClick={openEditor}>重新连接</button>
          </div>}
          <div className="cmp-source-controls">
            {!issue && <span className="cmp-note" role="status">{checks?.checked.length ? '已测试 ' + checks.checked.length + ' 项' : '未测试读取'}</span>}
            <button type="button" className="cmp-button" disabled={disabled} onClick={() => void send({ op: 'sample', kind })}>
              {issue ? '重新测试' : '测试读取'}
            </button>
            {!issue && <button type="button" className="cmp-button" disabled={disabled} onClick={openEditor}>修改范围</button>}
            <button type="button" className="cmp-button cmp-danger" disabled={disabled}
              onClick={() => void send({ op: 'source', kind, enabled: false, scope: '' }, '已撤销授权')}>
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
                {unavailable && state === '部分可用' && <Badge>连接异常</Badge>}
                <Switch label={label + '主动关注' + (objects.length > 1 ? ' · ' + value : '')} checked={active}
                  disabled={disabled || (!active && unavailable)}
                  change={watch => watch ? setPending(value) : void setWatch(value, false)} />
              </Row>
              {pending === value && !active && !unavailable && <AccessReview title="允许主动关注？" confirm="允许"
                disabled={disabled} cancel={() => setPending(undefined)} submit={() => void setWatch(value, true)}>
                后台读取 · {value}
              </AccessReview>}
            </div>;
          })}
        </Group>
        {grant.enabled&&!view.prefs.proactive&&<p className="cmp-note">主动工作已关闭</p>}
      </>}
    </>
  );
}

function Sources(props: PageProps) {
  const [kind, setKind] = useState<SourceKind>('lark');
  const { view } = props;
  const grant = view.prefs.grants[kind];
  const state = sourceState(view,kind);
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

const levels = [['deny', '禁止'], ['app', '仅应用名'], ['window', '窗口标题'], ['content', '窗口文字']] as const;
const levelDescriptions = {app:'应用名称', window:'应用名称与窗口标题', content:'获准窗口内容'};
const sameBundle = (left: string, right?: string) => left.toLowerCase() === right?.toLowerCase();

function applicationLabel(app: { name: string; bundle: string }, applications: { name: string; bundle: string }[]) {
  const matches = applications.filter(option => option.name === app.name);
  return matches.length > 1 ? app.name + ' · ' + (matches.findIndex(option => option.bundle === app.bundle) + 1) : app.name;
}

const levelHelp = {
  deny: '禁止读取',
  app: '应用名称',
  window: '应用名称、窗口标题',
  content: '窗口文字与选区',
};

function AppRule({ app, view, disabled, update }: PageProps & {app:SenseRule}) {
  const [review, setReview] = useState<SenseRule>();
  const { senseStatus } = view;
  const canPreview = app.level === 'window' || app.level === 'content';
  const limited = app.level !== 'deny' && senseStatus?.[app.level] === false;
  const save = async (next: SenseRule) => {
    const apps = view.prefs.apps.map(rule => rule.bundle === app.bundle ? next : rule);
    if (await update({ apps }, '应用权限已保存。')) setReview(undefined);
  };
  const changeLevel = (level: SenseRule['level']) => {
    const next = { ...app, level, vision: (level === 'window' || level === 'content') && app.vision };
    if (levels.findIndex(([id]) => id === level) > levels.findIndex(([id]) => id === app.level)) setReview(next);
    else void save(next);
  };
  return (
    <>
      <Row title="可见范围">
        <Segmented label={app.name + '的感知权限'} value={app.level} choices={levels}
          disabled={disabled || !!review} change={changeLevel} />
      </Row>
      {limited && <p className="cmp-access-hint" role="status">macOS 权限不足</p>}
      <Row title="手动预览画面" subtitle={!canPreview ? '需要窗口权限' :
        !senseStatus?.vision ? '需要 macOS 屏幕权限' : undefined}>
        <Switch label={app.name + '的屏幕画面'} checked={app.vision}
          disabled={disabled || !!review || (!app.vision && (!canPreview || !senseStatus?.vision))}
          change={vision => vision ? setReview({...app, vision}) : void save({...app, vision})} />
      </Row>
      {review && <AccessReview title={review.vision && !app.vision ? '允许手动预览画面？' : '扩大可见范围？'}
        confirm="允许" disabled={disabled || (review.vision && !app.vision && !senseStatus?.vision)}
        cancel={() => setReview(undefined)} submit={() => void save(review)}>
        {applicationLabel(app, view.prefs.apps)} · {review.vision && !app.vision ? '手动预览所选窗口画面' : levelHelp[review.level]}
      </AccessReview>}
    </>
  );
}

function SensingApplications(props: PageProps) {
  const { view, disabled, send, update } = props;
  const { apps } = view.prefs;
  const [adding, setAdding] = useState(false);
  const [selection, setSelection] = useState('');
  const [bundle, setBundle] = useState('');
  const choices = (view.apps ?? []).filter(app => !apps.some(rule => sameBundle(rule.bundle, app.bundle)));
  const selected = choices.find(item => item.bundle === bundle) ?? choices[0];
  const app = apps.find(item => item.bundle === selection) ?? apps[0];
  async function refresh() {
    if (await send({ op: 'applications' })) setAdding(true);
  }
  return (
    <Group title="应用规则">
      <div className="cmp-card-form cmp-inline-form cmp-app-picker">
        {app ? (
          <select aria-label="选择应用" value={app.bundle} disabled={disabled || adding}
            onChange={event => setSelection(event.target.value)}>
            {apps.map(rule => <option key={rule.bundle} value={rule.bundle}>{applicationLabel(rule, apps)}</option>)}
          </select>
        ) : <span className="cmp-note">暂无应用规则</span>}
        {!adding && <button type="button" className="cmp-button" disabled={disabled} onClick={() => void refresh()}>
          <Icon name="plus" size={16} /> 添加应用
        </button>}
      </div>
      {adding ? (
        <div className="cmp-card-form cmp-inline-form">
          {selected ? (
            <select aria-label="选择要添加的应用" value={selected.bundle} disabled={disabled}
              onChange={event => setBundle(event.target.value)}>
              {choices.map(item => <option key={item.bundle} value={item.bundle}>{applicationLabel(item, choices)}</option>)}
            </select>
          ) : <span className="cmp-note">暂无可添加应用</span>}
          <button type="button" className="cmp-button" disabled={disabled} onClick={() => void refresh()}>刷新</button>
          <button type="button" className="cmp-button" disabled={disabled} onClick={() => setAdding(false)}>取消</button>
          <button type="button" className="cmp-button cmp-primary" disabled={disabled || !selected} onClick={async () => {
            if (selected && await update({ apps: [...apps, { ...selected, level: 'deny', vision: false }] })) {
              setSelection(selected.bundle);
              setAdding(false);
              setBundle('');
            }
          }}>添加</button>
        </div>
      ) : app && <AppRule key={app.bundle + '/' + view.revision} {...props} app={app} />}
    </Group>
  );
}

const clock = new Intl.DateTimeFormat('zh-CN', {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false});
const oneHour = 3_600_000;

function RecentActivity({ view, disabled, update, recordRequested }: PageProps & {recordRequested?:boolean}) {
  const [expanded, setExpanded] = useState(!!recordRequested);
  const records = view.sensingHistory ?? [];
  const { apps } = view.prefs;
  return (
    <section className="pref-block cmp-group" data-pref-anchor="感知记录">
      <div className="pref-block-head">
        <h2>最近活动</h2>
        {records.length > 1 && <button type="button" className="pref-block-action" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '全部记录'}</button>}
      </div>
      <div className="pref-block-rows cmp-card">
        {!records.length && <p className="cmp-empty">暂无感知记录</p>}
        {(expanded ? records : records.slice(0, 1)).map((record, index) => (
          <Row key={record.at + '/' + index} icon={record.skipped ? 'shield' : 'workbench'} title={record.name}
            subtitle={record.skipped ? undefined :
              [record.level && levelDescriptions[record.level], record.vision && '屏幕画面'].filter(Boolean).join(' · ')}>
            {record.skipped && <Badge>已跳过敏感内容</Badge>}
            {record.bundle && !record.skipped && !apps.some(app => sameBundle(app.bundle, record.bundle) && app.level === 'deny') && (
              <button type="button" className="cmp-button cmp-quiet" aria-label={'排除感知来源 ' + record.name}
                disabled={disabled} onClick={() => {
                  const bundle = record.bundle;
                  if (!bundle) return;
                  const rule: SenseRule = { bundle, name: record.name, level: 'deny', vision: false };
                  void update({ apps: [...apps.filter(app => !sameBundle(app.bundle, bundle)), rule] }, '已排除');
                }}>排除来源</button>
            )}
            <time className="cmp-note" dateTime={new Date(record.at).toISOString()}>{clock.format(record.at)}</time>
          </Row>
        ))}
      </div>
    </section>
  );
}

function Sensing(props: PageProps & {recordRequested?:boolean}) {
  const { view, disabled, send, update } = props;
  const [confirm, setConfirm] = useState(false);
  const { prefs, senseStatus } = view;
  const until = prefs.suspendedUntil;
  const paused = until !== undefined ? until > Date.now() : prefs.suspended;
  const permitted = prefs.apps.filter(rule => rule.level !== 'deny');
  const windows = permitted.some(rule => rule.level === 'window' || rule.level === 'content');
  const refresh = useRef(send);
  refresh.current = send;
  useEffect(() => {
    if (until === undefined || until <= Date.now() || !prefs.sensing) return;
    const timer = setTimeout(() => void refresh.current({ op: 'view' }), Math.min(until - Date.now() + 25, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [until, prefs.sensing]);
  const state = paused ? '感知已暂停' : senseStatus?.locked ? '锁屏时已暂停感知' :
    senseStatus?.app === false ? 'macOS 应用权限不可用' : '感知已开启';
  const summary = paused ? (until === undefined ? '需手动恢复' : clock.format(until) + ' 自动恢复')
    : !permitted.length ? '暂无授权应用' : undefined;
  const historyFirst = paused || props.recordRequested;
  const unavailable = senseStatus && ([['app','应用名称'],['window','窗口标题'],['content','窗口内容'],['vision','屏幕画面']] as const)
    .filter(([key]) => !senseStatus[key]).map(([,name]) => name);
  return (
    <>
      <Group>
        <Row icon="eye" title="主动感知" accent>
          <Switch label="主动感知" checked={prefs.sensing} disabled={disabled} change={next => {
            if (next) setConfirm(true);
            else void update({ sensing: false, suspended: false, suspendedUntil: undefined });
          }} />
        </Row>
        {prefs.sensing && <Row title={state} subtitle={summary}>
          {paused ? (
            <button type="button" className="cmp-button cmp-primary" disabled={disabled}
              onClick={() => void update({ suspended: false, suspendedUntil: undefined })}>立即恢复</button>
          ) : <>
            <button type="button" className="cmp-button" disabled={disabled}
              onClick={() => void update({ suspended: true, suspendedUntil: undefined })}>手动暂停</button>
            <button type="button" className="cmp-button" disabled={disabled}
              onClick={() => void update({ suspended: false, suspendedUntil: Date.now() + oneHour })}>暂停 1 小时</button>
          </>}
        </Row>}
        {confirm && !prefs.sensing && <AccessReview title="开启主动感知？" confirm="开启主动感知"
          disabled={disabled} cancel={() => setConfirm(false)} submit={async () => {
            if (await update({ sensing: true, suspended: false, suspendedUntil: undefined })) setConfirm(false);
          }}>
          {permitted.length ? permitted.map(app => <span className="cmp-review-line" key={app.bundle}>
            {applicationLabel(app, prefs.apps)} · {app.level !== 'deny' && levelDescriptions[app.level]}
            {app.vision && ' · 手动预览画面'}
          </span>) : '暂无授权应用'}
        </AccessReview>}
      </Group>
      {(prefs.sensing || props.recordRequested) && historyFirst && <RecentActivity {...props} />}
      {prefs.sensing && <>
        <SensingApplications {...props} />
        {!historyFirst && <RecentActivity {...props} />}
        <Group title="本机预览">
          <Row title="macOS 权限" subtitle={!unavailable ? '未检查' :
            unavailable.length ? '不可用 · ' + unavailable.join('、') : '全部可用'}>
            <button type="button" className="cmp-button" disabled={disabled}
              onClick={() => void send({ op: 'applications' })}>检查系统权限</button>
          </Row>
          {paused || senseStatus?.locked || !windows ? <p className="cmp-empty">
            {paused ? '感知已暂停' : senseStatus?.locked ? '屏幕已锁定' : '暂无授权窗口'}
          </p> : <div className="cmp-card-form">
            <CompanionSensePreview key={[view.owner,view.revision,view.senseEpoch].join('/')} disabled={disabled} send={send} />
          </div>}
        </Group>
      </>}
    </>
  );
}

const dataIcons: Record<(typeof dataClasses)[number], IconName> = {
  chat: 'chat', memory: 'smart', apps: 'context', context: 'workbench', vision: 'eye',
};

type AccessNavigation = {openScope?: (section: '应用与服务'|'电脑感知'|'主动提醒') => void};

function ModelScope({ profile, disabled, saved, send, close }: {
  profile: ProfileOption;
  disabled: boolean;
  saved: (typeof dataClasses)[number][];
  send: PageProps['send'];
  close: () => void;
}) {
  const [allow, setAllow] = useState(saved);
  const [review, setReview] = useState(false);
  const additions = allow.filter(item => !saved.includes(item));
  const removed = saved.filter(item => !allow.includes(item));
  const changed = additions.length + removed.length > 0;
  const selected = dataClasses.filter(item => allow.includes(item));
  return (
    <>
      <Group>
        <Row title={profile.label}>
          <Badge tone={saved.length ? 'green' : 'muted'}>已授权 {saved.length} 类数据</Badge>
        </Row>
        <div role="group" aria-label={profile.label + '的数据用途'} className="cmp-service-fields">
          {dataClasses.map(item =>
            <Row key={item} title={classLabels[item]} icon={dataIcons[item]}>
              <Switch label={classLabels[item]} checked={allow.includes(item)} disabled={disabled || review}
                change={next => setAllow(next ? [...allow, item] : allow.filter(value => value !== item))} />
            </Row>)}
        </div>
        {review && <AccessReview title={'核对 ' + profile.label + ' 的授权'} confirm="确认授权" disabled={disabled}
          cancel={() => setReview(false)} submit={async () => {
            if (await send({op:'model', identity:profile.identity, allow:selected}, '授权已保存')) close();
          }}>
          {additions.length > 0 && <span className="cmp-review-line">新增 · {additions.map(item => classLabels[item]).join('、')}</span>}
          {removed.length > 0 && <span className="cmp-review-line">撤销 · {removed.map(item => classLabels[item]).join('、')}</span>}
        </AccessReview>}
      </Group>
      {!review && <div className="cmp-form-actions">
        <button type="button" className="cmp-button" disabled={disabled} onClick={close}>取消</button>
        <button type="button" className="cmp-button cmp-primary" disabled={!changed || disabled}
          onClick={() => setReview(true)}>核对授权</button>
      </div>}
    </>
  );
}

function ModelData({ view, disabled, send, requested, openScope }: PageProps & AccessNavigation & {requested?:string}) {
  const { prefs } = view;
  const profiles = view.profiles.map((profile, index) =>
    view.profiles.some(other => other.label === profile.label && other.id !== profile.id)
      ? {...profile, label: profile.label + ' · 服务 ' + (index + 1)} : profile);
  const current = view.mainProfileId
    ? profiles.find(profile => profile.id === view.mainProfileId)
    : profiles.find(profile => profile.active);
  const [selection, setSelection] = useState(() => profiles.find(profile => profile.id === requested));
  const [requestedMissing, setRequestedMissing] = useState(!!requested && !selection);
  const target = selection && profiles.find(profile => profile.id === selection.id && profile.identity === selection.identity);
  const edit = (profile: ProfileOption | undefined) => { setSelection(profile); setRequestedMissing(false); };
  if (target) {
    const saved = prefs.modelGrants[target.identity] ?? [];
    return <ModelScope key={target.identity + '/' + saved.join(',')} profile={target}
      saved={saved} send={send} disabled={disabled} close={() => edit(undefined)} />;
  }
  return (
    <>
      {(requestedMissing || selection || (view.mainProfileId && !current)) && (
        <p className="cmp-feedback" role="alert">当前模型不可用，请选择其他服务</p>
      )}
      <Group title="当前数据范围" anchor="当前数据范围">
        {!profiles.length ? <p className="cmp-empty">暂无模型服务</p> :
          <div className="cmp-matrix-scroll" role="region" aria-label="按服务核对数据授权" tabIndex={0}>
            <table className="cmp-access-matrix" aria-label="各服务的五类数据授权">
              <thead><tr>
                <th scope="col">资料类别</th>
                {profiles.map(profile => <th scope="col" key={profile.id}>
                  <button type="button" disabled={disabled} onClick={() => edit(profile)}>
                    {profile.label}{profile.id === current?.id && <small>当前模型</small>}
                  </button>
                </th>)}
              </tr></thead>
              <tbody>{dataClasses.map(item =>
                <tr key={item}>
                  <th scope="row">{classLabels[item]}</th>
                  {profiles.map(profile => {
                    const allowed = prefs.modelGrants[profile.identity]?.includes(item) === true;
                    const state = allowed ? '允许' : '关闭';
                    return <td key={profile.id}>
                      <button type="button" aria-label={profile.label + ' · ' + classLabels[item] + ' · ' + state + '，编辑授权'}
                        data-allowed={allowed} disabled={disabled} onClick={() => edit(profile)}>
                        {allowed && <Icon name="check" size={15} />}{state}
                      </button>
                    </td>;
                  })}
                </tr>)}</tbody>
            </table>
          </div>}
      </Group>
      {openScope && <Group title="来源权限">
        <Row title="资料来源">
          <button className="cmp-button" type="button" disabled={disabled}
            onClick={() => openScope('应用与服务')}>查看范围</button>
        </Row>
        <Row title="电脑感知" subtitle={'主动感知' + (!prefs.sensing ? '已关闭' : prefs.suspended ? '已暂停' : '已开启') }>
          <button className="cmp-button" type="button" disabled={disabled}
            onClick={() => openScope('电脑感知')}>查看规则</button>
        </Row>
      </Group>}
    </>
  );
}

export function QuickWakeShortcut({ view, run }: Pick<CompanionProps, 'view' | 'run'>) {
  const { busy, update, notice } = useSettingsAction(run);
  return <>
    <WakeShortcut value={view.prefs.shortcut} status={shortcutError(view)} disabled={busy}
      save={shortcut => update({ shortcut }, '全局快捷键已保存。')} />
    <Feedback notice={notice} />
  </>;
}

function Desktop({ view, disabled, send, update }: PageProps) {
  const { prefs } = view;
  return (
    <>
      <Group title="快捷唤起">
        <WakeShortcut value={prefs.shortcut} status={shortcutError(view)} disabled={disabled}
          save={shortcut => update({ shortcut }, '全局快捷键已保存。')} />
        <Row title="唤起时关联上下文" icon="workbench">
          <Switch label="唤起时关联上下文" checked={prefs.autoContext} disabled={disabled}
            change={(autoContext) => void update({ autoContext })} />
        </Row>
        <div className="cmp-card-form">
          <button type="button" className="cmp-button cmp-tinted" disabled={disabled}
            onClick={() => void send({ op: 'openOverlay' })}>打开悬浮窗</button>
        </div>
      </Group>
      <Group title="后台运行">
        <Row title="菜单栏" icon="workbench">
          {view.trayActive !== undefined &&
            <Badge tone={view.trayActive ? 'green' : 'muted'} dot>{view.trayActive ? '运行中' : '未显示'}</Badge>}
        </Row>
        <Row title="登录时自动启动" icon="settings">
          <Switch label="登录时自动启动" checked={prefs.login} disabled={disabled} change={(login) => void update({ login })} />
        </Row>
      </Group>
    </>
  );
}

export function CompanionSettings({
  view, run, onChat, section = '主动工作', modelRequest, searchAnchor, embedded, openScope,
}: CompanionProps & AccessNavigation & {section?:CompanionSettingsSection; modelRequest?:string; searchAnchor?:string; embedded?:boolean}) {
  return <SettingsContent key={view.owner + '/' + section} {...{ view, run, onChat, section, modelRequest, searchAnchor, embedded, openScope }} />;
}

function SettingsContent({ view, run, onChat, section, modelRequest, searchAnchor, embedded, openScope }: CompanionProps & AccessNavigation & {
  section: CompanionSettingsSection; modelRequest?: string; searchAnchor?: string; embedded?: boolean;
}) {
  const { busy, notice, send, update, clearNotice } = useSettingsAction(run);
  const [confirmProactive, setConfirmProactive] = useState(false);
  const props = { view, disabled: busy, send, update };
  const { proactive, proactiveConsent, monthlyLimit } = view.prefs ?? {};
  const title = section === '外部模型' ? '外部模型数据' : section;
  return (
    <div className="companion-settings" aria-label={title} aria-busy={busy || undefined}
      onInput={section === '主动工作' ? clearNotice : undefined}>
      {!embedded && <header className="cmp-heading"><h1>{title}</h1></header>}
      <Feedback notice={notice} />
      {section === '主动工作' && <Group>
        <Row title="允许主动工作" icon="smart" accent>
          <Switch label="允许主动工作" checked={proactive} disabled={busy} change={enabled => {
            if (!enabled) void update({ proactive: false });
            else if (proactiveConsent === 'granted') void send({ op: 'update', patch: { proactive: true }, reuseProactiveGrant: true });
            else setConfirmProactive(true);
          }} />
        </Row>
      </Group>}
      {section === '主动工作' && confirmProactive && !proactive && (
        <section className="cmp-callout">
          <h2>允许主动工作？</h2>
          <p>读取已授权资料并调用模型，可能产生费用。</p>
          <p>月预算 · {monthlyLimit === undefined ? '无上限' : millions(monthlyLimit) + ' 百万 Token'}</p>
          <div className="cmp-form-actions">
            <button type="button" className="cmp-button" disabled={busy} onClick={() => setConfirmProactive(false)}>取消</button>
            <button type="button" className="cmp-button cmp-primary" disabled={busy} onClick={async () => {
              if (await update({ proactive: true, proactiveConsent: 'granted' }))
                setConfirmProactive(false);
            }}>允许</button>
          </div>
        </section>
      )}
      {section === '主动工作' && <ProactiveWork {...props} openScope={openScope} />}
      {section === '主动提醒' && <Reminders {...props} />}
      {section === '应用与服务' && <Sources {...props} />}
      {section === '电脑感知' && (
        <Sensing key={searchAnchor === '感知记录' ? 'history' : 'setup'} recordRequested={searchAnchor === '感知记录'} {...props} />
      )}
      {section === '外部模型' && <ModelData key={modelRequest} requested={modelRequest} openScope={openScope} {...props} />}
      {section === '数据管理' && <CompanionData key={searchAnchor} view={view} run={run} onChat={onChat}
        embedded={embedded} erasePage={searchAnchor ? searchAnchor === '清除个人数据' : undefined} />}
      {section === '快捷键与后台' && <Desktop {...props} />}
    </div>
  );
}

export function companionWelcomeStep(prefs: CompanionPrefs): 'questionnaire' | undefined {
  return prefs.welcome === 'new' ? 'questionnaire' : undefined;
}

export function CompanionWelcome({ view, run, onClose }: CompanionProps & {onClose:()=>void}) {
  const { prefs } = view;
  const [name, setName] = useState(prefs.name);
  const { busy, notice, update } = useSettingsAction(run);
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const show = !!companionWelcomeStep(prefs);
  useEffect(() => {
    const node = dialog.current;
    if (!show || !node) return;
    node.showModal();
    return () => node.close();
  }, [show]);
  async function finish(skip: boolean) {
    if (await update(skip ? { welcome: 'skipped' } : { welcome: 'complete', name: name.trim() })) onClose();
  }
  if (!show) return null;
  return (
    <dialog className="companion-intro" ref={dialog} aria-labelledby={title}
      onCancel={event => { event.preventDefault(); if (!busy) void finish(true); }}>
      <form className="companion-welcome cmp-questionnaire" aria-busy={busy || undefined}
        onSubmit={event => { event.preventDefault(); void finish(false); }}>
        <FriendMark size={56} />
        <h1 id={title}>你好，怎么称呼你？</h1>
        <input aria-label="你的称呼（可选）" placeholder="你的称呼（可选）" autoComplete="nickname" maxLength={160}
          value={name} disabled={busy} onChange={event => setName(event.target.value)} />
        <Feedback notice={notice} />
        <footer className="cmp-welcome-actions">
          <button className="cmp-button cmp-quiet" type="button" disabled={busy}
            onClick={() => void finish(true)}>跳过</button>
          <button className="cmp-button cmp-primary" type="submit" disabled={busy}>进入主对话</button>
        </footer>
      </form>
    </dialog>
  );
}

export function FirstDeliveryOffer({ view, run, onBudget }: Pick<CompanionProps, 'view' | 'run'> & {onBudget:()=>void}) {
  const [expanded, setExpanded] = useState(false);
  const { busy, notice, update } = useSettingsAction(run);
  if (view.prefs.proactiveConsent || view.prefs.proactive || view.prefs.welcome === 'new') return null;
  return (
    <aside className="companion-welcome cmp-first-offer" aria-label="主动工作" aria-busy={busy || undefined}>
      <h2>开启主动工作？</h2>
      {expanded ? <>
        <p>读取已授权资料并调用模型，可能产生费用。</p>
        <button className="cmp-button" type="button" disabled={busy} onClick={onBudget}>预算设置</button>
      </> : null}
      <Feedback notice={notice} />
      <div className="cmp-welcome-actions">
        <button className="cmp-button cmp-quiet" type="button" disabled={busy}
          onClick={() => void update({ proactive: false, proactiveConsent: 'declined' })}>先不用</button>
        {expanded ? <button className="cmp-button cmp-primary" type="button" disabled={busy}
          onClick={() => void update({ proactive: true, proactiveConsent: 'granted' })}>开启</button>
          : <button className="cmp-button" type="button" disabled={busy}
            onClick={() => setExpanded(true)}>查看授权</button>}
      </div>
    </aside>
  );
}
