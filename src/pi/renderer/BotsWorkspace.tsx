import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Bot, BotAct, BotAction, BotFile, BotGroup, BotJob, BotMemoryScope, BotsSnapshot } from '../bots-contract';
import type { Profile, Settings } from '../shared';
import { SidebarChrome, NavigationGlyph } from './SidebarChrome';
import { BotConversation } from './BotConversation';
import { BotsMemory } from './BotsMemory';
import { BotsWorkspaceFiles } from './BotsWorkspace-files';
import { avatars, botError, jobStatuses, latestFiles, statuses } from './BotsWorkspace-model';
import { displayName, readAliases } from './profile-labels';
import './bots-workspace.css';

type BotDrawer = { kind: 'new'; forGroup?: boolean } | { kind: 'details'; id: string };
type MainPage = { kind: 'bots'; drawer?: BotDrawer } | { kind: 'createGroup' } | { kind: 'group'; id: string };
type Page = MainPage | { kind: 'memory'; scope: BotMemoryScope; owner?: string; back: MainPage };
type GroupDraft = { name: string; text: string; members: string[]; referenceBotIds: string[] };
type FileSelection = { groupId: string; fileId?: string };
type Props = {
  state: BotsSnapshot;
  act: BotAct;
  settings: Settings;
  modeSwitch: ReactNode;
  collapsed: boolean;
  onCollapse: () => void;
  onSettings: () => void;
};

const selectedGroupKey = 'friend:bots-selected-room-v1';
const emptyGroup: GroupDraft = { name: '', text: '', members: [], referenceBotIds: [] };
const maxMembers = 8;

function initialPage(state: BotsSnapshot): MainPage {
  try {
    const id = localStorage.getItem(selectedGroupKey);
    if (id && state.groups.some(group => group.id === id)) return { kind: 'group', id };
  } catch { /* Navigation still works without local preferences. */ }
  return { kind: 'bots' };
}

function rememberPage(page: Page) {
  if (page.kind === 'memory') return;
  try {
    if (page.kind === 'group') localStorage.setItem(selectedGroupKey, page.id);
    else localStorage.removeItem(selectedGroupKey);
  } catch { /* Navigation still works without local preferences. */ }
}

function Avatar({ name, color, size = 34 }: { name: string; color: string; size?: number }) {
  const preset = avatars.find(item => item.color === color);
  const tone = /^#[0-9a-f]{6}$/iu.test(color) ? color : avatars[3].color;
  const style = { '--bots-avatar': tone, '--bots-avatar-size': size + 'px' } as CSSProperties;
  return <span className="bots-avatar" style={style} aria-hidden="true">
    {preset ? <Icon name={preset.icon} size={Math.round(size * .53)} /> : name.trim().slice(0, 1) || <Icon name="agent" size={size / 2} />}
  </span>;
}

function BotLibrary({ bots, onOpen }: { bots: Bot[]; onOpen: (id: string) => void }) {
  return (
    <section className="bots-library" aria-label="我的 Bots">
      <h1>我的 Bots<small>{bots.length}</small></h1>
      {bots.length ? <ul className="bots-bot-list">
        {bots.map(bot => <li key={bot.id}>
          <Avatar size={42} {...bot} />
          <div><strong>{bot.name}</strong><p>{bot.duty}</p></div>
          <button type="button" className="bots-link" aria-label={'查看 ' + bot.name} onClick={() => onOpen(bot.id)}>查看</button>
        </li>)}
      </ul> : <p className="bots-empty-note">还没有 Bot</p>}
    </section>
  );
}

function CloseDrawer({ onClose, disabled }: { onClose: () => void; disabled?: boolean }) {
  return <button type="button" className="pi-icon-button" aria-label="关闭" title="关闭" onClick={onClose} disabled={disabled}>
    <span aria-hidden="true">×</span>
  </button>;
}

function CreateBot({ act, forGroup, onClose, onCreated }: {
  act: BotAct; forGroup?: boolean; onClose: () => void; onCreated: (id: string, team: boolean) => void;
}) {
  const [name, setName] = useState('');
  const [duty, setDuty] = useState('');
  const [color, setColor] = useState<string>(avatars[2].color);
  const [references, setReferences] = useState<string[]>([]);
  const [busy, setBusy] = useState<'save' | 'pick' | 'clear' | undefined>('clear');
  const [error, setError] = useState('');
  const pending = useRef<'save' | 'pick' | 'clear' | undefined>('clear');

  useEffect(() => {
    let active = true;
    pending.current = 'clear';
    void act({ type: 'clearReferences' }).catch(err => {
      if (active) setError(botError(err, '请重新选择参考资料。'));
    }).finally(() => {
      if (!active) return;
      pending.current = undefined;
      setBusy(undefined);
    });
    return () => {
      active = false;
      if (pending.current !== 'save') void act({ type: 'clearReferences' }).catch(() => undefined);
    };
  }, [act]);

  async function addReferences() {
    if (pending.current) return;
    pending.current = 'pick';
    setBusy('pick');
    setError('');
    try {
      const reply = await act({ type: 'pickReferences' });
      const next = [...new Set([...references, ...(reply.references ?? [])])];
      if (next.length > 5) setError('最多选 5 份参考资料。');
      else setReferences(next);
    } catch (err) {
      setError(botError(err, '添加文件失败。'));
    } finally {
      pending.current = undefined;
      setBusy(undefined);
    }
  }

  async function save(team: boolean) {
    if (pending.current) return;
    if (!name.trim() || !duty.trim()) return;
    pending.current = 'save';
    setBusy('save');
    setError('');
    try {
      const reply = await act({ type: 'createBot', name: name.trim(), duty: duty.trim(), color, references });
      if (reply.id) onCreated(reply.id, team);
      else setError('创建结果暂不可用。');
    } catch (err) {
      setError(botError(err, '创建 Bot 失败。'));
    } finally {
      pending.current = undefined;
      setBusy(undefined);
    }
  }

  return (
    <section className="bots-bot-drawer" aria-labelledby="bots-new-heading">
      <header className="bots-panel-head">
        <h2 id="bots-new-heading">新建 Bot</h2><CloseDrawer onClose={onClose} disabled={busy === 'save'} />
      </header>
      <form className="bots-editor" onSubmit={event => {
        event.preventDefault();
        void save(!!forGroup);
      }}>
        <div className="bots-avatar-field">
          <Avatar name={name} color={color} size={56} />
          <fieldset className="bots-avatar-choices">
            <legend>头像</legend>
            {avatars.map(item => <label key={item.color} title={item.label}>
              <input type="radio" name="avatar" aria-label={item.label} value={item.color} checked={color === item.color}
                disabled={!!busy} onChange={() => setColor(item.color)} />
              <Avatar name={name} color={item.color} size={28} />
            </label>)}
          </fieldset>
        </div>
        <label className="bots-field">
          <span>名字</span><input value={name} required maxLength={24} disabled={!!busy}
            onChange={event => setName(event.target.value)} autoFocus />
        </label>
        <label className="bots-field">
          <span>职责</span><textarea value={duty} required maxLength={1200} rows={4} disabled={!!busy}
            placeholder="例如：制作手机报名页，修改后把新版发到群里"
            onChange={event => setDuty(event.target.value)} />
        </label>
        <div className="bots-reference-field">
          <div className="bots-section-row">
            <span><Icon name="file" size={16} />参考资料 <small>可选</small></span>
            <button type="button" className="bots-link" disabled={!!busy || references.length >= 5}
              onClick={() => void addReferences()}><Icon name="plus" size={15} />添加文件</button>
          </div>
          {references.length > 0 && <ul className="bots-reference-list">
            {references.map(file => <li key={file}>
              <span title={file}>{file}</span>
              <button type="button" className="pi-icon-button" aria-label={'移除 ' + file} disabled={!!busy}
                onClick={() => setReferences(list => list.filter(name => name !== file))}>×</button>
            </li>)}
          </ul>}
        </div>
        {error && <p className="bots-error-text" role="alert">{error}</p>}
        <footer className="bots-form-actions">
          {!forGroup && <button type="submit" className="pi-button" disabled={!!busy || !name.trim() || !duty.trim()}>仅创建</button>}
          <button type={forGroup ? 'submit' : 'button'} className="pi-button pi-primary"
            disabled={!!busy || !name.trim() || !duty.trim()} onClick={forGroup ? undefined : () => void save(true)}>
            {forGroup ? '创建并加入' : '创建并组队'}<Icon name="forward" size={15} />
          </button>
        </footer>
      </form>
    </section>
  );
}

function BotDetails({ bot, onClose, onMemory, onInvite }: {
  bot: Bot; onClose: () => void; onMemory: () => void; onInvite: () => void;
}) {
  return (
    <section className="bots-bot-drawer" aria-label={bot.name + ' · Bot 资料'}>
      <header className="bots-panel-head"><h2>{bot.name}</h2><CloseDrawer onClose={onClose} /></header>
      <div className="bots-editor">
        <Avatar {...bot} size={56} />
        <dl className="bots-details">
          <dt>职责</dt><dd>{bot.duty}</dd>
          {bot.references.length > 0 && <><dt>参考资料</dt><dd>
            <ul className="bots-reference-list">{bot.references.map(name => <li key={name}>{name}</li>)}</ul>
          </dd></>}
        </dl>
        <footer className="bots-form-actions">
          <button type="button" className="pi-button" onClick={onMemory}><Icon name="context" size={16} />Bot 记忆</button>
          <button type="button" className="pi-button pi-primary" onClick={onInvite}>邀请加入讨论组</button>
        </footer>
      </div>
    </section>
  );
}

function CreateGroup({ bots, draft, onDraft, onNewBot, profile, act, onCreated, onSettings }: {
  bots: Bot[]; draft: GroupDraft; onDraft: (next: GroupDraft) => void; onNewBot: () => void;
  profile?: Profile; act: BotAct; onCreated: (id: string) => void; onSettings: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const query = filter.trim().toLocaleLowerCase();
  const selected = draft.members.flatMap(id => {
    const bot = bots.find(item => item.id === id);
    return bot ? [bot] : [];
  });
  const matching = bots.filter(bot => !query || (bot.name + '\n' + bot.duty).toLocaleLowerCase().includes(query));
  const withReferences = selected.filter(bot => bot.references.length > 0);
  const isOpening = !!draft.text.trim();
  const model = profile && displayName(profile, readAliases());

  function toggleMember(id: string) {
    if (draft.members.includes(id)) {
      onDraft({
        ...draft, members: draft.members.filter(item => item !== id),
        referenceBotIds: draft.referenceBotIds.filter(item => item !== id),
      });
    } else if (draft.members.length < maxMembers) {
      onDraft({ ...draft, members: [...draft.members, id] });
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !selected.length || !draft.name.trim() || (isOpening && !profile)) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const reply = await act({
        type: 'createGroup', name: draft.name.trim(), text: draft.text.trim() || undefined,
        members: selected.map(bot => bot.id), profileId: profile?.id,
        referenceBotIds: withReferences.filter(bot => draft.referenceBotIds.includes(bot.id)).map(bot => bot.id),
      });
      if (reply.id) onCreated(reply.id);
      else setError('创建结果暂不可用。');
    } catch (err) {
      setError(botError(err, '创建讨论组失败。'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="bots-create-group">
      <section className="bots-member-picker" aria-label="选择成员">
        <header className="bots-section-row">
          <h2>选择成员</h2>
          <button type="button" className="bots-link" aria-label="在此新建 Bot" onClick={onNewBot} disabled={busy || selected.length >= maxMembers}>
            <Icon name="plus" size={16} />新建 Bot
          </button>
        </header>
        {bots.length > 0 && <label className="bots-member-search">
          <Icon name="search" size={17} />
          <input type="search" aria-label="搜索名字或职责" placeholder="搜索名字或职责" value={filter}
            onChange={event => setFilter(event.target.value)} disabled={busy} />
        </label>}
        {matching.length > 0 ? <ul className="bots-bot-list bots-select-list">
          {matching.map(bot => {
            const checked = draft.members.includes(bot.id);
            return <li key={bot.id}><label>
              <Avatar {...bot} />
              <span><strong>{bot.name}</strong><small>{bot.duty}</small></span>
              <input type="checkbox" aria-label={bot.name} checked={checked}
                disabled={busy || (!checked && draft.members.length >= maxMembers)} onChange={() => toggleMember(bot.id)} />
            </label></li>;
          })}
        </ul> : <p className="bots-empty-note">{bots.length ? '没有匹配的 Bot' : '还没有 Bot'}</p>}
      </section>
      <form className="bots-editor bots-group-editor" onSubmit={event => void create(event)}>
        <label className="bots-field">
          <span>讨论组名称</span>
          <input value={draft.name} required maxLength={48} autoFocus disabled={busy}
            onChange={event => onDraft({ ...draft, name: event.target.value })} />
        </label>
        <div className="bots-field">
          <span>已选 {selected.length} 个 Bot</span>
          {selected.length > 0 && <ul className="bots-selection-chips">
            {selected.map(bot => <li key={bot.id}>
              <button type="button" aria-label={'移除成员 ' + bot.name} disabled={busy} onClick={() => toggleMember(bot.id)}>
                <Avatar {...bot} size={23} /><span>{bot.name}</span><span aria-hidden="true">×</span>
              </button>
            </li>)}
          </ul>}
        </div>
        <label className="bots-field">
          <span>第一条消息 <small>可选</small></span>
          <textarea value={draft.text} maxLength={16000} rows={4} disabled={busy}
            onChange={event => onDraft({ ...draft, text: event.target.value })} />
        </label>
        <div className="bots-model-line">
          <Icon name="single" size={16} />{model ? <span>模型 · {model}</span> : (
            <><span>还未设置模型</span><button type="button" className="bots-link" onClick={onSettings}>设置模型</button></>
          )}
        </div>
        {withReferences.length > 0 && <fieldset className="bots-group-references" disabled={busy}>
          <legend>允许本组使用的参考资料</legend>
          {withReferences.map(bot => <label key={bot.id}>
            <input type="checkbox" checked={draft.referenceBotIds.includes(bot.id)}
              aria-label={'允许 ' + bot.name + ' 在本组使用参考资料'} onChange={event => onDraft({
                ...draft, referenceBotIds: event.target.checked ? [...draft.referenceBotIds, bot.id] :
                  draft.referenceBotIds.filter(id => id !== bot.id),
              })} />
            <span><strong>{bot.name}</strong><small>{bot.references.join('、')}</small></span>
          </label>)}
          <p>{model ? '所选资料会发送给 ' + model : '所选资料会发送给本组使用的模型'}</p>
        </fieldset>}
        {error && <p className="bots-error-text" role="alert">{error}</p>}
        <footer className="bots-form-actions">
          <button type="submit" className="pi-button pi-primary"
            disabled={busy || !draft.name.trim() || !selected.length || (isOpening && !profile)}>
            {isOpening ? '创建并发起讨论' : '创建讨论组'}<Icon name="forward" size={15} />
          </button>
        </footer>
      </form>
    </div>
  );
}

function RoomMembers({ bots, group, settings, disabled, onReference }: {
  bots: Bot[];
  group: BotGroup;
  settings: Settings;
  disabled: boolean;
  onReference: (botId: string, allowed: boolean, profileId: string) => void;
}) {
  const profile = group.profileId ? settings.profiles.find(item => item.id === group.profileId) :
    settings.profiles.find(item => item.active && !item.locked && !!item.model);
  const model = profile && displayName(profile, readAliases());
  const profileId = profile?.id ?? group.profileId;
  const hasReferences = bots.some(bot => bot.references.length > 0);
  const live = group.status === 'discussing' || group.status === 'executing';
  return <details className="bots-room-members">
    <summary className="pi-button" aria-label={'讨论组成员 · ' + bots.length + ' 个 Bot'}>
      <span className="bots-member-stack">{bots.slice(0, 3).map(bot => <Avatar key={bot.id} {...bot} size={23} />)}</span>
      <span>{bots.length} 个 Bot</span>
    </summary>
    <div className="bots-member-menu">
      {hasReferences && <div className="bots-reference-model">
        <span>{model ? '参考资料 · ' + model : '参考资料 · 模型不可用'}</span>
        {live && <small>变更授权会暂停本轮</small>}
      </div>}
      <ul>
        {bots.map(bot => {
          const allowed = !!group.referenceBotIds?.includes(bot.id);
          return <li key={bot.id}>
            <Avatar {...bot} /><div className="bots-member-details">
              <strong>{bot.name}</strong><small>{bot.duty}</small>
              {bot.references.length > 0 && <label className="bots-member-reference">
                <input type="checkbox" checked={allowed}
                  aria-label={'允许 ' + bot.name + ' 在本组使用参考资料'}
                  disabled={disabled || !profileId || (!allowed && (!profile || profile.locked))}
                  onChange={event => {
                    if (profileId) onReference(bot.id, event.target.checked, profileId);
                  }} />
                <span>{bot.references.join('、')}</span>
              </label>}
            </div>
          </li>;
        })}
      </ul>
    </div>
  </details>;
}

function RoomJobs({ jobs, bots, showStatus }: { jobs: BotJob[]; bots: Bot[]; showStatus: boolean }) {
  return <div className="bots-jobs">
    <h3>{showStatus ? '任务进度' : '定下后分工'}</h3>
    <ul>{jobs.map((job, index) => {
      const bot = bots.find(item => item.id === job.botId);
      return <li key={job.botId + ':' + index}>
        {bot && <Avatar {...bot} size={26} />}
        <div><strong>{bot?.name}</strong><span>{job.task}</span></div>
        {showStatus && <small data-job-state={job.state}>{jobStatuses[job.state]}</small>}
      </li>;
    })}</ul>
  </div>;
}

function RoomDecision({ group, bots, disabled, onDecide, onClose }: {
  group: BotGroup;
  bots: Bot[];
  disabled: boolean;
  onDecide: (decisionId: string, option: number) => void;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<number>();
  const decision = group.decision;
  if (!decision) return null;
  return (
    <aside className="bots-context bots-decision" aria-label="等你决定">
      <header className="bots-panel-head">
        <span className="bots-decision-label"><Icon name="chat" size={17} />等你决定</span>
        <button type="button" className="pi-icon-button" aria-label="收起待决定" title="收起待决定" onClick={onClose}>×</button>
      </header>
      <fieldset className="bots-options" disabled={disabled}>
        <legend>{decision.question}</legend>
        {decision.options.map((option, index) => <label key={index}>
          <input type="radio" name="bots-decision" checked={choice === index} onChange={() => setChoice(index)} />
          <span><strong>{option.title}</strong><small>{option.detail}</small></span>
        </label>)}
      </fieldset>
      {!!decision.jobs.length && <RoomJobs jobs={decision.jobs} bots={bots} showStatus={false} />}
      <button type="button" className="pi-button pi-primary bots-decision-button" disabled={disabled || choice === undefined}
        onClick={() => {
          if (choice !== undefined) onDecide(decision.id, choice);
        }}>
        {decision.jobs.length ? '确认并开始执行' : '确认方案'}<Icon name="forward" size={15} />
      </button>
    </aside>
  );
}

function Room({ group, bots, settings, act, prefix, preview, revisionFile, onFiles, onCloseFiles, onPreview,
  onRevise, onClearRevision, onMemory, onSettings }: {
  group: BotGroup;
  bots: Bot[];
  settings: Settings;
  act: BotAct;
  prefix: ReactNode;
  preview?: FileSelection;
  revisionFile?: BotFile;
  onFiles: () => void;
  onCloseFiles: () => void;
  onPreview: (id: string) => void;
  onRevise: (id: string) => void;
  onClearRevision: () => void;
  onMemory: () => void;
  onSettings: () => void;
}) {
  const [hiddenDecision, setHiddenDecision] = useState<string>();
  const [controlError, setControlError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const live = group.status === 'discussing' || group.status === 'executing';
  const stoppable = group.status === 'paused' || group.status === 'failed' || group.status === 'deciding';
  const resumable = group.status === 'paused' || group.status === 'failed';
  const showDecision = !preview && !!group.decision && hiddenDecision !== group.decision.id;
  const showJobs = !preview && !showDecision && !!group.jobs?.length && group.status !== 'idle';
  const fileCount = latestFiles(group.files).length;

  async function control(action: BotAction) {
    if (pending.current) return;
    pending.current = true;
    setControlError('');
    setBusy(true);
    try {
      await act(action);
    } catch (err) {
      setControlError(botError(err, '操作失败，请重试。'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <>
    <header className="pi-titlebar bots-titlebar">
      {prefix}
      <div className="bots-crumb">
        <span>讨论组</span><NavigationGlyph name="right" size={13} /><h1 title={group.name}>{group.name}</h1>
      </div>
      <div className="bots-room-actions">
        <RoomMembers bots={bots} group={group} settings={settings} disabled={busy}
          onReference={(botId, allowed, profileId) => void control({
            type: 'referenceAccess', groupId: group.id, botId, allowed, profileId, revision: group.revision,
          })} />
        {group.status !== 'idle' && <span className="bots-room-status" role="status" data-status={group.status}>{statuses[group.status]}</span>}
        {live ? <button type="button" className="pi-button" disabled={busy}
          onClick={() => void control({ type: 'pause', groupId: group.id })}>暂停讨论</button> : null}
        {resumable && <button type="button" className="pi-button" disabled={busy} onClick={() => void control({ type: 'resume', groupId: group.id })}>
          {group.status === 'failed' ? '重试' : '继续讨论'}
        </button>}
        {stoppable && <button type="button" className="pi-button" disabled={busy} onClick={() => void control({ type: 'stop', groupId: group.id })}>停止</button>}
        {group.decision && !showDecision && <button type="button" className="pi-button"
          onClick={() => { onCloseFiles(); setHiddenDecision(undefined); }}>查看待决定</button>}
        <button type="button" className="pi-button" aria-pressed={!!preview} onClick={preview ? onCloseFiles : onFiles}>
          <Icon name="folder" size={16} />群文件{fileCount > 0 ? ' ' + fileCount : ''}
        </button>
        <button type="button" className="pi-icon-button" aria-label="讨论组记忆" title="讨论组记忆" onClick={onMemory}>
          <Icon name="context" size={17} />
        </button>
      </div>
    </header>
    {(group.error || controlError) && <p className="bots-room-error" role="alert">{controlError || group.error}</p>}
    <div className="pi-main-layout bots-room-main" data-bot-group-id={group.id} data-status={group.status}>
      <div className="bots-thread">
        <BotConversation group={group} bots={bots} settings={settings} act={act}
          fileId={revisionFile?.id} onFile={onPreview} onClearFile={onClearRevision} onSettings={onSettings} />
      </div>
      {showDecision && <RoomDecision key={group.decision?.id} group={group} bots={bots}
        disabled={busy || group.status !== 'deciding'} onDecide={(id, option) => void control({ type: 'decide', groupId: group.id, decisionId: id, option })}
        onClose={() => setHiddenDecision(group.decision?.id)} />}
      {showJobs && group.jobs && <aside className="bots-context bots-task-panel" aria-label="任务进度">
        <RoomJobs jobs={group.jobs} bots={bots} showStatus />
      </aside>}
      {preview && <BotsWorkspaceFiles group={group} fileId={preview.fileId} act={act}
        onSelect={onPreview} onClose={onCloseFiles} onRevise={onRevise}
        authorName={id => bots.find(bot => bot.id === id)?.name} />}
    </div>
  </>;
}

export function BotsWorkspace({ state, act, settings, modeSwitch, collapsed, onCollapse, onSettings }: Props) {
  const [page, setPage] = useState<Page>(() => initialPage(state));
  const pageRef = useRef(page);
  const [draft, setDraft] = useState<GroupDraft>(emptyGroup);
  const [preview, setPreview] = useState<FileSelection>();
  const [revision, setRevision] = useState<FileSelection>();
  const groups = [...state.groups].sort((a, b) => b.updated - a.updated);
  const group = page.kind === 'group' ? groups.find(item => item.id === page.id) : undefined;
  const botsInGroup = group?.members.flatMap(id => {
    const bot = state.bots.find(item => item.id === id);
    return bot ? [bot] : [];
  });
  const drawer = page.kind === 'bots' ? page.drawer : undefined;
  const details = drawer?.kind === 'details' ? state.bots.find(bot => bot.id === drawer.id) : undefined;
  const profile = settings.profiles.find(item => item.active && !item.locked && !!item.model);

  function navigate(next: Page) {
    pageRef.current = next;
    rememberPage(next);
    setPage(next);
  }

  function openGroup(id: string, fileId?: string) {
    if (pageRef.current.kind !== 'group' || pageRef.current.id !== id) setRevision(undefined);
    setPreview(fileId ? { groupId: id, fileId } : undefined);
    navigate({ kind: 'group', id });
  }

  function memory(scope: BotMemoryScope = 'user', owner?: string) {
    const current = pageRef.current;
    navigate({ kind: 'memory', scope, owner, back: current.kind === 'memory' ? current.back : current });
  }

  function showBots(drawer?: BotDrawer) {
    const current = pageRef.current;
    if (drawer?.kind === 'new' && current.kind === 'bots' && current.drawer?.kind === 'new' &&
        drawer.forGroup === current.drawer.forGroup) return;
    navigate({ kind: 'bots', drawer });
  }

  function addToGroup(id: string) {
    setDraft(old => old.members.includes(id) || old.members.length >= maxMembers ?
      old : { ...old, members: [...old.members, id] });
  }

  const heading = page.kind === 'memory' ? '记忆' : page.kind === 'createGroup' ? '新建讨论组' : '我的 Bots';
  const titlePrefix = collapsed && <div className="bots-collapsed-prefix">
    <button type="button" className="pi-icon-button" aria-label="展开侧栏" title="展开侧栏" onClick={onCollapse}>
      <Icon name="sidebar" size={17} />
    </button>
    {modeSwitch}
  </div>;

  return <>
    <aside className="pi-sidebar bots-sidebar" aria-label="Bots 导航">
      <SidebarChrome onCollapse={onCollapse} title="收起侧栏">{collapsed ? undefined : modeSwitch}</SidebarChrome>
      <nav className="pi-sidebar-main bots-nav">
        <button type="button" className="pi-nav-button bots-nav-create"
          aria-current={page.kind === 'createGroup' || undefined} onClick={() => navigate({ kind: 'createGroup' })}>
          <Icon name="swarm" size={17} /><span>新建讨论组</span>
        </button>
        <button type="button" className="pi-nav-button"
          aria-current={drawer?.kind === 'new' || undefined} onClick={() => showBots({ kind: 'new' })}>
          <Icon name="plus" size={17} /><span>新建 Bot</span>
        </button>
        {groups.length > 0 && <>
          <h2>讨论组</h2>
          {groups.map(item => <button type="button" key={item.id} className="pi-nav-button"
            data-room-id={item.id} aria-current={group?.id === item.id || undefined} title={item.name} onClick={() => openGroup(item.id)}>
            <Icon name="chat" size={16} /><span>{item.name}</span>
            {item.status === 'deciding' && <i className="bots-nav-indicator" aria-label="等你决定" />}
          </button>)}
        </>}
        <button type="button" className="bots-nav-library" onClick={() => showBots()}>我的 Bots</button>
        {state.bots.map(bot => <button type="button" className="pi-nav-button" key={bot.id}
          aria-current={details?.id === bot.id || undefined} title={bot.name} onClick={() => showBots({ kind: 'details', id: bot.id })}>
          <Avatar {...bot} size={25} /><span>{bot.name}</span>
        </button>)}
      </nav>
      <footer className="pi-sidebar-foot">
        <button type="button" className="pi-icon-button pi-sidebar-settings bots-nav-memory"
          aria-current={page.kind === 'memory' || undefined} onClick={() => memory()}>
          <Icon name="context" size={18} />记忆
        </button>
        <button type="button" className="pi-icon-button pi-sidebar-settings" aria-label="设置" onClick={onSettings}>
          <NavigationGlyph name="settings" size={18} />设置
        </button>
      </footer>
    </aside>

    <div className="pi-content bots-content">
      {group && botsInGroup ? <Room key={group.id} group={group} bots={botsInGroup} settings={settings} act={act}
        prefix={titlePrefix} preview={preview?.groupId === group.id ? preview : undefined}
        revisionFile={revision?.groupId === group.id ? group.files.find(file => file.id === revision.fileId) : undefined}
        onFiles={() => setPreview({ groupId: group.id })}
        onCloseFiles={() => setPreview(undefined)}
        onPreview={id => {
          if (group.files.some(file => file.id === id)) setPreview({ groupId: group.id, fileId: id });
        }}
        onRevise={id => setRevision({ groupId: group.id, fileId: id })}
        onClearRevision={() => setRevision(undefined)}
        onMemory={() => memory('group', group.id)} onSettings={onSettings} /> : <>
        <header className="pi-titlebar bots-titlebar">
          {titlePrefix}
          <div className="bots-crumb"><span>Bots</span><NavigationGlyph name="right" size={13} /><strong>{heading}</strong></div>
        </header>
        <div className="pi-main-layout bots-destination">
          {page.kind === 'memory' ? <BotsMemory key={page.scope + ':' + (page.owner ?? '')}
            state={state} act={act} initialScope={page.scope} initialOwner={page.owner}
            onBack={() => navigate(page.back)} onGroup={openGroup} onFile={openGroup} /> :
            page.kind === 'createGroup' ? <CreateGroup bots={state.bots} draft={draft} onDraft={setDraft}
              onNewBot={() => showBots({ kind: 'new', forGroup: true })} profile={profile} act={act}
              onCreated={id => {
                if (pageRef.current !== page) return;
                setDraft(emptyGroup);
                openGroup(id);
              }} onSettings={onSettings} /> :
            <div className="bots-library-layout">
              <BotLibrary bots={state.bots} onOpen={id => showBots({ kind: 'details', id })} />
              {drawer?.kind === 'new' && <CreateBot key="new-bot" act={act} forGroup={drawer.forGroup}
                onClose={() => drawer.forGroup ? navigate({ kind: 'createGroup' }) : showBots()}
                onCreated={(id, team) => {
                  if (pageRef.current !== page) return;
                  if (team) {
                    addToGroup(id);
                    navigate({ kind: 'createGroup' });
                  } else {
                    showBots({ kind: 'details', id });
                  }
                }} />}
              {details && <BotDetails bot={details} onClose={() => showBots()}
                onMemory={() => memory('bot', details.id)} onInvite={() => {
                  addToGroup(details.id);
                  navigate({ kind: 'createGroup' });
                }} />}
            </div>}
        </div>
      </>}
    </div>
  </>;
}
