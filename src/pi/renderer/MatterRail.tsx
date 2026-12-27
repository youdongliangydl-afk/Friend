import { useLayoutEffect, useMemo, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import type { Task } from '../shared';
import { Icon } from '../../renderer/Icons';
import { FriendMark } from './FriendMark';
import {
  fileVersionLabel,
  matterLabel,
  matterMatchesSearch,
  matterRecord,
  taskDeliveries,
  taskSummary,
} from './assistant-desk';
import type { MatterGroup, ReceiptCard, TaskFile } from './assistant-desk';

type Props = {
  groups: MatterGroup[];
  reports?: ReadonlyMap<string, ReceiptCard[]>;
  reference?: string;
  onQuote: (group: MatterGroup) => void;
  onLeave: (key: string) => void;
  onOpenReport: (id: string, group: MatterGroup, version?: number) => void;
  expanded: boolean;
  projects: string[];
  decisions: PersonalDecision[];
  onNew: () => void;
  onEdit: (group: MatterGroup) => void;
  onOpenTask: (task: Task) => void;
  onFile: (task: Task, file: TaskFile) => void;
  onClose: () => void;
  onSettings: () => void;
  onExpand: () => void;
};

type Delivery = { task: Task; file: TaskFile; versions: TaskFile[] };

const isActive = (task: Task) =>
  task.status === 'running' || task.status === 'waiting' || task.status === 'review';
const fileName = (path: string) => path.split(/[\\/]/).pop() || path;
const deliveryKey = (task: Task, file: TaskFile) =>
  `${task.id}:${file.sessionId}:${file.path}:${file.version ?? file.at}`;
const formatDate = (value: number) => {
  const age = Math.max(0, Math.floor((Date.now() - value) / 60000));
  return age < 1 ? '刚刚' : age < 60 ? age + ' 分钟前' : age < 1440 ? Math.floor(age / 60) + ' 小时前' :
    new Date(value).toLocaleDateString('zh-CN', { month:'numeric',day:'numeric' });
};

function currentTask(group: MatterGroup) {
  return group.tasks.slice().sort((a, b) =>
    Number(isActive(b)) - Number(isActive(a)) || b.updated - a.updated,
  )[0];
}

function deliveries(group: MatterGroup): Delivery[] {
  return group.tasks.flatMap((task) => taskDeliveries(task).flatMap((versions) => {
    const file = versions[0];
    return file ? [{ task, file, versions }] : [];
  }));
}

function FileRow({ delivery, onFile }: { delivery: Delivery; onFile: Props['onFile'] }) {
  const { task, file, versions } = delivery;
  return (
    <button
      type="button"
      className="pa-file"
      title={file.path}
      onClick={(event) => { event.stopPropagation(); onFile(task, file); }}
    >
      <Icon name="file" />
      <span className="pa-file__body">
        <span className="pa-file__name">{fileName(file.path)}</span>
        <span className="pa-file__meta">{fileVersionLabel(file, versions)}</span>
      </span>
    </button>
  );
}

export function MatterRail(props: Props) {
  const {
    groups, reports, reference, onQuote, onLeave, onOpenReport, projects, decisions, onNew, onEdit,
    onOpenTask, onFile, onClose, onSettings, onExpand,
  } = props;
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<'matters' | 'files'>('matters');
  const [selectedKey, setSelectedKey] = useState<string>();
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const visible = useMemo(() => groups.filter(group => matterMatchesSearch(group, query)), [groups, query]);
  const hasActivity = (group:MatterGroup) => group.tasks.some(isActive) || decisions.some(d => d.matterId === group.id);
  const active = visible.filter(hasActivity);
  const quiet = visible.filter(group => !hasActivity(group));
  const selected = tab === 'matters' ? groups.find((group) => group.key === selectedKey) : undefined;

  const detailKey = selected?.key;
  useLayoutEffect(() => {
    if (detailKey) return () => onLeave(detailKey);
  }, [detailKey, onLeave]);
  const record = selected && matterRecord(selected, projects);
  const open = (group: MatterGroup) => {
    setSelectedKey(group.key);
    onQuote(group);
  };
  const toggle = (key: string) => setFolded((previous) => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const history = (group: MatterGroup) => {
    const result: { id: string; card: ReceiptCard }[] = [];
    reports?.forEach((cards, id) => {
      const card = cards.find((item) => (item.task.matterId || item.task.id) === group.id && group.tasks.some(t => t.id === item.task.id));
      if (card) result.push({ id, card });
    });
    return result.reverse();
  };
  const renderGroup = (group: MatterGroup) => {
    const task = currentTask(group);
    const record = matterRecord(group, projects);
    const activeCount = group.tasks.filter(isActive).length;
    const ask = decisions.find(d => d.matterId === group.id);
    const isFolded = folded.has(group.key) !== !(activeCount || ask);
    const need = ask?.kind === 'missing' && ask.paths?.join('、');
    return (
      <section className="pa-matter" key={group.key} data-selected={reference === group.key || undefined}>
        <div className="pa-matter__head">
          <button type="button" className="pa-matter__open" title={'引用事项 · ' + matterLabel(group)} onClick={() => open(group)}>
            <span className="pa-matter__title">{matterLabel(group)}</span>
            <small>· {group.tasks.length}</small>
          </button>
          {!!group.tasks.length && <button type="button" className="pa-matter__fold" aria-label={isFolded ? '展开任务' : '折叠任务'}
            aria-expanded={!isFolded} onClick={() => toggle(group.key)}><Icon name="forward" size={13}/></button>}
          <span className="pa-matter__time">{need ? '待补件' : ask ? '等你答复' : activeCount ? activeCount + ' 进行中' : ''}　{formatDate(group.updated)}</span>
          <button type="button" title="编辑事项" aria-label={'编辑事项 · ' + group.title} onClick={() => onEdit(group)}>···</button>
        </div>
        {!isFolded && <div className="pa-matter__tasks">
          <button type="button" className="pa-matter__progress" onClick={() => open(group)}>
            {need ? '缺少 ' + need + '，等待你补齐。' : ask ? ask.title : task ? taskSummary(task) : record.goal || '暂无进展'}</button>
          {group.tasks.map((item) => (
            <div className="pa-task" key={item.id}>
              <button type="button" className="pa-task__body" onClick={() => open(group)}>
                <Icon name="folder" size={15} />
                <span><span className="pa-task__title">{item.title || item.topic}</span>
                  <small className="pa-task__summary">{need && item.status === 'waiting' ? '等你补件' : taskSummary(item)}</small></span>
              </button>
              <button type="button" aria-label={'查看执行记录 · ' + item.title} title="查看执行记录" onClick={() => onOpenTask(item)}><Icon name="forward" size={14} /></button>
            </div>
          ))}
        </div>}
      </section>
    );
  };

  return (
    <aside className="pa-rail">
      <header className="pa-rail__header">
        <div className="pa-rail__tabs" role="tablist" aria-label="助理工作台">
          <button type="button" role="tab" aria-selected={tab === 'matters'} onClick={() => {setSelectedKey(undefined);setTab('matters');}}><FriendMark size={16}/>助理工作台</button>
          <button type="button" role="tab" aria-selected={tab === 'files'} onClick={() => {setSelectedKey(undefined);setTab('files');}}>文件</button>
        </div>
        <div className="pa-rail__actions">
          <button type="button" aria-label="助理设置" title="设置" onClick={onSettings}><Icon name="settings" /></button>
          <button type="button" aria-label={props.expanded ? "还原工作台" : "放大工作台"} title="调整工作台宽度" onClick={onExpand}><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"><path d="M2 10v4h4m-4 0 12-12m-4 0h4v4"/></svg></button>
          <button type="button" aria-label="收起助理工作台" title="收起" onClick={onClose}><Icon name="sidebar" /></button>
        </div>
      </header>
      {selected && record ? (
        <div className="pa-rail__body pa-rail__body--detail">
          <div className="pa-detail__bar">
            <button type="button" aria-label="返回事项" onClick={() => setSelectedKey(undefined)}><Icon name="back" /></button>
            <span>事项详情</span>
            <button type="button" aria-label="编辑事项" onClick={() => onEdit(selected)}><Icon name="compose" /></button>
          </div>
          <h2 className="pa-detail__title">{matterLabel(selected)}</h2>
          <button type="button" className="pa-quote" onClick={() => onQuote(selected)}>
            <Icon name="reply" size={15}/>{reference === selected.key ? '主对话持续引用中' : '在主对话引用'}
          </button>
          {decisions.filter(d => d.matterId === selected.id).map(d =>
            <section key={d.id} className="pa-question">
              <strong>{d.title}</strong>
              <p>{d.chatReply === 'files' ? '把文件拖进主对话，或放入原目录后告诉我。' :
                d.chatReply ? '在主对话里直接回复，或继续聊别的。' : '可在主对话讨论，确认操作请展开待办。'}</p>
              {d.chatReply === 'project' && d.choices.map(c => <div key={c.id}>{c.detail}</div>)}
              {d.chatReply === 'answer' && d.choices.map(c => c.label).join(' · ')}
            </section>)}
          {record.goal && <p className="pa-detail__goal">{record.goal}</p>}
          <section className="pa-detail__section">
            <h3>任务与资料</h3>
            {selected.tasks.map((task) => <article className="pa-detail__task" key={task.id}>
              <button type="button" className="pa-task" onClick={() => onOpenTask(task)}>
                <span className="pa-task__title">{task.title || task.topic}</span>
                <span className="pa-task__summary">{taskSummary(task)}</span>
              </button>
              {taskDeliveries(task).map((versions) => {
                const file = versions[0];
                return file ? <FileRow key={deliveryKey(task, file)} delivery={{ task, file, versions }} onFile={onFile} /> : null;
              })}
            </article>)}
            {!selected.tasks.length && <p className="pa-empty">暂无任务资料</p>}
          </section>
          <section className="pa-detail__section">
            <h3>授权资料</h3>
            {record.projects.map(p => <div className="pa-reference" key={p} title={p}>
              <Icon name="folder" size={15}/><span>{record.projects.some(q => q !== p && fileName(q) === fileName(p))
                ? p.split('/').slice(-2).join(' / ') : fileName(p)}</span></div>)}
            {record.references.map((file, index) => (
              <div className="pa-reference" key={`${file.name}:${file.at ?? index}`}>
                <Icon name="file" /><span>{file.name}</span><small>{file.bytes} B</small>
              </div>
            ))}
            {!record.references.length && !record.projects.length && <p className="pa-empty">暂无授权资料</p>}
          </section>
          <section className="pa-detail__section">
            <h3>历史汇报</h3>
            {history(selected).map(({ id, card }) => (
              <button type="button" className="pa-report" data-report-id={id} key={id} onClick={() => onOpenReport(id, selected, card.deliveryVersion)}>
                <span>{card.task.title || card.task.topic}</span>
                <small>{card.deliveryVersion === undefined ? formatDate(card.task.updated) : `第 ${card.deliveryVersion} 版`}</small>
                <span className="pa-report__action">定位原汇报</span>
              </button>
            ))}
            {!history(selected).length && <p className="pa-empty">暂无历史汇报</p>}
          </section>
        </div>
      ) : tab === 'files' ? (
        <div className="pa-rail__body">
          <div className="pa-rail__title"><h2>文件</h2></div>
          {groups.filter(group => deliveries(group).length).map((group) => <section className="pa-files" key={group.key}>
            <h3>{matterLabel(group)}</h3>
            {deliveries(group).map((delivery) => <FileRow key={deliveryKey(delivery.task, delivery.file)} delivery={delivery} onFile={onFile} />)}
          </section>)}
          {!groups.some((group) => deliveries(group).length) && <p className="pa-empty">暂无文件</p>}
        </div>
      ) : (
        <div className="pa-rail__body">
          <div className="pa-rail__title"><h2>我的事项</h2>
            <button type="button" aria-label="搜索事项" onClick={() => {setSearch(!search);setQuery('');}}><Icon name="search" size={16}/></button><button type="button" aria-label="新建事项" onClick={onNew}><Icon name="plus" /></button></div>
          {search && <label className="pa-search"><Icon name="search" /><input autoFocus value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索事项" aria-label="搜索事项" /></label>}
          {active.length > 0 && <section className="pa-group"><h3>进行中</h3>{active.map(renderGroup)}</section>}
          {quiet.length > 0 && <section className="pa-group"><h3>暂无动态</h3>{quiet.map(renderGroup)}</section>}
          {!visible.length && (query ? <p className="pa-empty">没有匹配的事项</p> :
            <div className="pa-empty"><Icon name="folder" size={28}/><h3>把一件事交给助理</h3>
              <p>在主对话说出你的需求，或先建一个事项。<br/>之后点事项名称，就能接着补充。</p>
              <button type="button" className="pa-quote" onClick={onNew}>＋ 添加新事项</button></div>)}
        </div>
      )}
    </aside>
  );
}
