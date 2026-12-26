import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  collaborationKinds,
  collaborationLayouts,
  collaborationSectionLimits,
  isCollaborationSections,
  type CollaborationKind,
  type CollaborationLayout,
  type CollaborationRequest,
  type CollaborationTemplate,
  type CollaborationView,
} from '../personal-collaboration-contract';
import { formatDeskTime } from './local-desk-model';
import { errorText, onHostChanged } from './personal-bridge';
import './personal-collaboration.css';

type Props = {
  ownerId: string;
  onOpenMatter(itemId: string): void;
};
type Format = Pick<CollaborationTemplate, 'layout' | 'verify' | 'sections'>;
const defaultFormat: Format = { layout: 'summary-first', verify: true };

function TemplateForm({
  format,
  busy,
  children,
  disabled,
  save,
  cancel,
}: {
  format: Format;
  busy: boolean;
  children?: ReactNode;
  disabled?: boolean;
  save(format: Format): void;
  cancel?(): void;
}) {
  const [layout, setLayout] = useState(format.layout);
  const [verify, setVerify] = useState(format.verify);
  const [sectionText, setSectionText] = useState(format.sections?.join('\n') ?? '');
  const [sectionError, setSectionError] = useState(false);
  const sectionHelp = useId();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || disabled) return;
    const sections = sectionText.split('\n').map((label) => label.trim()).filter(Boolean);
    if (sections.length && !isCollaborationSections(sections)) {
      setSectionError(true);
      return;
    }
    save({ layout, verify, ...(sections.length && { sections }) });
  };
  return (
    <form className="pi-collaboration-form" onSubmit={submit}>
      {children}
      <label>
        交付结构
        <select value={layout} onChange={(event) => setLayout(event.target.value as CollaborationLayout)}>
          {Object.entries(collaborationLayouts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <label>
        自定义栏目
        <textarea rows={4} value={sectionText} disabled={busy} aria-describedby={sectionHelp} aria-invalid={sectionError}
          onChange={(event) => {
            setSectionText(event.target.value);
            setSectionError(false);
          }} />
      </label>
      <p className="pi-board-hint" id={sectionHelp}>
        每行一个中英文标题，最多 {collaborationSectionLimits.count} 个，每个最多 {collaborationSectionLimits.characters} 个字符。留空使用默认栏目。
      </p>
      {sectionError && <p className="pi-board-error" role="alert">请检查栏目名，填写互不重复的简短标题。</p>}
      <label className="pi-collaboration-check">
        <input type="checkbox" checked={verify} onChange={(event) => setVerify(event.target.checked)} />
        复用核验步骤
      </label>
      <div className="pi-board-toolbar">
        <button className="pi-button" type="submit" disabled={disabled || busy}>保存范本</button>
        {cancel && <button className="pi-button" type="button" onClick={cancel}>取消</button>}
      </div>
    </form>
  );
}

export function PersonalCollaborationPanel(props: Props) {
  return <CollaborationContent key={props.ownerId} {...props} />;
}

function CollaborationContent({ ownerId, onOpenMatter }: Props) {
  const [view, setView] = useState<CollaborationView>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [selectedSource, setSelectedSource] = useState('');
  const [kind, setKind] = useState<CollaborationKind>('report');
  const sequence = useRef(0);
  const mutating = useRef(false);
  const api = typeof window === 'undefined' ? undefined : window.friendPi?.personalCollaboration;

  const run = useCallback(async (request: CollaborationRequest) => {
    if (!api || mutating.current) return false;
    const write = request.op !== 'read';
    const sequenceId = ++sequence.current;
    if (write) {
      mutating.current = true;
      setBusy(true);
    }
    try {
      const next = await api(request);
      if (sequence.current !== sequenceId) return false;
      setView(next);
      setNotice('');
      return true;
    } catch (error) {
      if (sequence.current !== sequenceId) return false;
      setView(undefined);
      setNotice(errorText(error));
      return false;
    } finally {
      if (write) {
        mutating.current = false;
        setBusy(false);
      }
    }
  }, [api]);

  const refresh = useCallback(() => run({ op: 'read', ownerId }), [ownerId, run]);
  useEffect(() => {
    if (!api) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void refresh();
    const stop = onHostChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 650);
    });
    return () => {
      sequence.current++;
      clearTimeout(timer);
      stop();
    };
  }, [api, refresh]);

  if (!api) return null;
  const chosen = view?.sources.find((source) => source.token === selectedSource);
  return (
    <details className="pi-collaboration">
      <summary>长期协作{view && view.changes.length > 0 && <span className="pi-board-count">{view.changes.length} 项变化</span>}</summary>
      <div className="pi-collaboration-content">
        {notice ? (
          <div className="pi-board-error" role="alert">
            {notice}
            <button type="button" className="pi-button" onClick={() => void refresh()}>重新读取</button>
          </div>
        ) : !view ? (
          <p className="pi-board-hint">正在读取…</p>
        ) : (
          <>
            <section className="pi-board-block" aria-label="上次查看后的变化">
              <h3>上次查看后的变化</h3>
              {view.lastSeen === null ? (
                <p className="pi-board-hint">标记已查看后，下次可以从这里看到有变化的事项。</p>
              ) : (
                <p className="pi-board-hint">上次查看 {formatDeskTime(view.lastSeen)}{view.changes.length === 0 && '，暂无变化'}</p>
              )}
              {view.changes.length > 0 && <ul className="pi-board-rows">
                {view.changes.map((change) => (
                  <li key={change.id}>
                    <button type="button" className="pi-board-row" onClick={() => onOpenMatter(change.id)}>
                      <span>{change.title}</span>
                      <small>{change.kind === 'new' ? '新增' : '更新'} · {change.statusLabel}</small>
                    </button>
                  </li>
                ))}
              </ul>}
              {(view.lastSeen === null || view.changes.length > 0) && (
                <div className="pi-board-toolbar">
                  <button type="button" className="pi-button" disabled={busy}
                    onClick={() => void run({ op: 'markSeen', ownerId, token: view.token })}>
                    标记已查看
                  </button>
                </div>
              )}
            </section>
            <section className="pi-board-block" aria-label="办事范本">
              <h3>办事范本</h3>
              {!view.templates.length && <p className="pi-board-hint">从已授权项目的已完成工作中确认可复用的格式。</p>}
              {view.templates.map((template) => (
                <div key={template.id} className="pi-collaboration-card">
                  <strong>{collaborationKinds[template.kind]} · {collaborationLayouts[template.layout]} · {template.enabled ? '已启用' : '已停用'}</strong>
                  {template.sections && <p className="pi-board-hint">栏目顺序 {template.sections.join(' → ')}</p>}
                  <div className="pi-collaboration-source">{template.source.workspace}</div>
                  <div>{template.source.executionTitle} · {template.source.role}{template.source.deliveryVersion !== undefined && ' · 交付第 ' + template.source.deliveryVersion + ' 版'}{template.source.at !== undefined && ' · ' + formatDeskTime(template.source.at)}</div>
                  <div className="pi-board-toolbar">
                    <button type="button" className="pi-button" onClick={() => onOpenMatter(template.source.matterId)}>
                      查看来源：{template.source.matterTitle}
                    </button>
                    <button type="button" className="pi-button" disabled={busy} onClick={() => setEditing(template.id)}>修改范本</button>
                    <button type="button" className="pi-button" disabled={busy}
                      onClick={() => void run({ op: 'setEnabled', ownerId, id: template.id, revision: template.revision, enabled: !template.enabled })}>
                      {template.enabled ? '停用范本' : '恢复复用'}
                    </button>
                  </div>
                  {template.lastRead && (
                    <p className="pi-board-hint">
                      最近读取 {formatDeskTime(template.lastRead.at)}。该次任务与此项目的已确认偏好相符。
                      {template.lastRead.matterId &&
                        <button type="button" className="pi-button" onClick={() => onOpenMatter(template.lastRead!.matterId!)}>
                          查看本次事项
                        </button>}
                    </p>
                  )}
                  {template.verify && <small>核对本次产物、证据版本与待核实项</small>}
                  {editing === template.id && (
                    <TemplateForm key={template.id + ':' + template.revision} format={template} busy={busy}
                      save={(format) => void run({
                        op: 'edit', ownerId, id: template.id, revision: template.revision, ...format,
                      }).then((ok) => { if (ok) setEditing(undefined); })}
                      cancel={() => setEditing(undefined)} />
                  )}
                </div>
              ))}
              {view.sources.length > 0 && (
                creating ? (
                  <TemplateForm format={defaultFormat} busy={busy} disabled={!chosen}
                    save={(format) => {
                      if (!chosen) return;
                      void run({
                        op: 'create', ownerId, sourceTaskId: chosen.taskId, sourceRunId: chosen.runId,
                        sourceToken: chosen.token, kind, ...format,
                      }).then((ok) => { if (ok) setCreating(false); });
                    }}
                    cancel={() => setCreating(false)}>
                    <label>
                      已完成的来源
                      <select value={selectedSource} onChange={(event) => setSelectedSource(event.target.value)}>
                        <option value="">请选择</option>
                        {view.sources.map((source) => (
                          <option key={source.token} value={source.token}>
                            {source.matterTitle} · {source.executionTitle} · {source.workspace}
                            {source.deliveryVersion !== undefined && ' · 第 ' + source.deliveryVersion + ' 版'}
                            {source.at !== undefined && ' · ' + formatDeskTime(source.at)}
                          </option>
                        ))}
                      </select>
                      {chosen && <small className="pi-collaboration-source">{chosen.workspace}</small>}
                    </label>
                    <label>
                      任务类型
                      <select value={kind} onChange={(event) => setKind(event.target.value as CollaborationKind)}>
                        {Object.entries(collaborationKinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                      </select>
                    </label>
                  </TemplateForm>
                ) : (
                  <div className="pi-board-toolbar">
                    <button type="button" className="pi-button" onClick={() => {
                      setSelectedSource('');
                      setCreating(true);
                    }}>新建范本</button>
                  </div>
                )
              )}
            </section>
          </>
        )}
      </div>
    </details>
  );
}
