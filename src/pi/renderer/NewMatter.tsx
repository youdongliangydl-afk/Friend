import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { MatterRecord } from '../shared';
import { nameOf } from './Conversation';

interface MatterForm {
  title: string;
  goal: string;
  projects: string[];
  files: string[];
  dispatch: boolean;
}

function ProjectSelector({
  available,
  selected,
  onChange,
}: {
  available: string[];
  selected: string[];
  onChange: (paths: string[]) => void;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const matches = available.filter((path) =>
    path.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const activeId = (index: number) => `${listId}-${index}`;
  useEffect(() => {
    if (open && active >= 0) document.getElementById(activeId(active))?.scrollIntoView({ block: 'nearest' });
  }, [open, active, listId]);
  function toggle(path: string) {
    onChange(selected.includes(path) ? selected.filter((item) => item !== path) : [...selected, path]);
  }
  function close() {
    setOpen(false);
    setQuery('');
    setActive(-1);
  }
  return (
    <div className="pi-matter-project-picker">
      <div className="pi-matter-project-input">
        <Icon name="search" size={15} />
        <input
          ref={input}
          role="combobox"
          aria-label="选择关联项目"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={open && matches[active] ? activeId(active) : undefined}
          placeholder="选择项目，可多选"
          value={query}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={close}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setOpen(true);
              if (matches.length) {
                setActive((index) => {
                  const step = event.key === 'ArrowDown' ? 1 : -1;
                  if (!open || index < 0) return step === 1 ? 0 : matches.length - 1;
                  return (index + step + matches.length) % matches.length;
                });
              }
            } else if (event.key === 'Enter') {
              event.preventDefault();
              const match = matches[active] ?? (matches.length === 1 ? matches[0] : undefined);
              if (open && match) toggle(match);
              else setOpen(true);
            } else if (event.key === 'Escape' && open) {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
        />
        <button
          type="button"
          aria-label={open ? '收起项目列表' : '展开项目列表'}
          aria-expanded={open}
          className="pi-icon-button pi-matter-project-arrow"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (open) close();
            else {
              input.current?.focus();
              setOpen(true);
            }
          }}
        >
          <span aria-hidden="true">{open ? '⌃' : '⌄'}</span>
        </button>
      </div>
      <div
        className="pi-matter-project-options"
        id={listId}
        role="listbox"
        aria-label="关联项目候选"
        aria-multiselectable="true"
        hidden={!open}
      >
        {matches.map((path, index) => (
          <div
            key={path}
            id={activeId(index)}
            role="option"
            aria-selected={selected.includes(path)}
            aria-label={`${nameOf(path)} · ${path}`}
            className={'pi-matter-project-option' + (active === index ? ' is-active' : '')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => toggle(path)}
          >
            <Icon name="folder" size={17} />
            <span className="pi-matter-project-label">
              <span>{nameOf(path)}</span>
              <small>{path}</small>
            </span>
            <span className="pi-matter-project-check" aria-hidden="true">
              {selected.includes(path) && <Icon name="check" size={14} />}
            </span>
          </div>
        ))}
        {!matches.length && <p>{query.trim() ? '没有匹配的项目' : '暂无项目，可添加本地文件夹'}</p>}
      </div>
      {selected.length > 0 && (
        <ul className="pi-matter-selection" aria-label="已关联项目">
          {selected.map((path) => (
            <li key={path} className="pi-matter-project" title={path}>
              <Icon name="folder" size={16} />
              <span className="pi-matter-project-label">
                <span>{nameOf(path)}</span>
                <small>{path}</small>
              </span>
              <button
                type="button"
                className="pi-icon-button"
                aria-label={'移除项目 ' + nameOf(path)}
                title={'移除 ' + path}
                onClick={() => toggle(path)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function NewMatter({
  project,
  projects,
  record,
  onClose,
  submit,
}: {
  project?: string;
  projects: string[];
  record?: MatterRecord;
  onClose: () => void;
  submit: (form: MatterForm) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const [title, setTitle] = useState(record?.title ?? '');
  const [goal, setGoal] = useState(record?.goal ?? '');
  const [files, setFiles] = useState<string[]>([]);
  const [selectedProjects, setSelectedProjects] = useState<string[]>(
    record?.projects ?? (project ? [project] : []),
  );
  const [localProjects, setLocalProjects] = useState<string[]>(
    record?.projects ?? (project ? [project] : []),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const available = [...new Set([...projects, ...localProjects, ...selectedProjects].filter(Boolean))];
  const canDispatch = !record && !!goal.trim();
  const dialogTitle = record ? '编辑事项' : '新建事项';
  useEffect(() => {
    const modal = dialog.current!;
    const previous = document.activeElement;
    modal.showModal();
    nameInput.current?.focus();
    return () => {
      modal.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  function showError(error: unknown) {
    setError(
      (error instanceof Error ? error.message : String(error)).replace(
        /^Error invoking remote method '[^']+': Error: /,
        '',
      ),
    );
  }
  function add(paths: string[]) {
    const items = Array.from(new Set([...files, ...paths.filter(Boolean)]));
    if (items.length > 20) {
      setError('每次最多选择 20 份资料。');
      return;
    }
    setFiles(items);
    setError('');
  }
  function selectProjects(paths: string[]) {
    if (paths.length > 20) {
      setError('每个事项最多关联 20 个项目。');
      return;
    }
    setSelectedProjects(paths);
    setError('');
  }
  async function addProjects() {
    try {
      const paths = (await window.friendPi.pickMatterProjects()).filter(Boolean);
      setLocalProjects((current) => [...new Set([...current, ...paths])]);
      selectProjects([...new Set([...selectedProjects, ...paths])]);
    } catch (error) {
      showError(error);
    }
  }
  async function request(dispatch: boolean) {
    if (!title.trim() || sending.current || (dispatch && !canDispatch)) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await submit({ title: title.trim(), goal: goal.trim(), projects: selectedProjects, files, dispatch });
      onClose();
    } catch (error) {
      showError(error);
      sending.current = false;
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      className="pi-adopt pi-new-matter"
      aria-label={dialogTitle}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void request(canDispatch);
        }}
      >
        <header>
          <h2>{dialogTitle}</h2>
          <button
            type="button"
            className="pi-icon-button"
            disabled={busy}
            aria-label="关闭"
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <fieldset disabled={busy}>
          <label className="pi-matter-field">
            名称 <small>（必填）</small>
            <input
              ref={nameInput}
              required
              aria-label="事项名称"
              value={title}
              maxLength={100}
              placeholder="为事项取一个名称"
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className="pi-matter-field">
            目标 <small>（选填）</small>
            <span className="pi-matter-goal">
              <textarea
                aria-label="事项目标"
                value={goal}
                maxLength={8000}
                placeholder="描述希望完成的工作、目标或交付物"
                onChange={(event) => setGoal(event.target.value)}
              />
              <span className="pi-matter-counter">{goal.length}/8000</span>
            </span>
          </label>
          <div className="pi-matter-field-heading">
            <span>
              关联项目 <small>（选填）</small>
            </span>
            <button type="button" className="pi-matter-add-project" onClick={() => void addProjects()}>
              <Icon name="plus" size={14} /> 添加文件夹
            </button>
          </div>
          <ProjectSelector available={available} selected={selectedProjects} onChange={selectProjects} />
          <div className="pi-matter-field-heading">
            <span>
              参考资料 <small>（选填）</small>
            </span>
          </div>
          {!!record?.references.length && (
            <ul className="pi-matter-selection" aria-label="已保存参考资料">
              {record.references.map((file, index) => (
                <li key={index} className="pi-matter-project">
                  <Icon name="file" size={16} />
                  <span className="pi-matter-project-label">
                    <span>{file.name}</span>
                    <small>{file.bytes.toLocaleString()} 字节</small>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            className={'pi-matter-add' + (dragging ? ' is-dragging' : '')}
            onClick={() => void window.friendPi.pickFiles().then(add).catch(showError)}
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (busy) return;
              try {
                add(Array.from(event.dataTransfer.files, (file) => window.friendPi.filePath(file)));
              } catch (error) {
                showError(error);
              }
            }}
          >
            <Icon name="plus" size={20} />
            <span>点击选择或拖入本地文件</span>
          </button>
          <p className="pi-matter-note">
            {record ? '新增的参考资料将在保存后复制到事项文件夹。' : '创建后，参考资料将复制到事项文件夹。'}
          </p>
          {files.length > 0 && (
            <ul className="pi-matter-selection" aria-label="已选择参考资料">
              {files.map((file) => (
                <li key={file} className="pi-matter-project" title={file}>
                  <Icon name="file" size={16} />
                  <span className="pi-matter-project-label">
                    <span>{nameOf(file)}</span>
                    <small>{file}</small>
                  </span>
                  <button
                    type="button"
                    className="pi-icon-button"
                    aria-label={'移除资料 ' + nameOf(file)}
                    onClick={() => setFiles((current) => current.filter((path) => path !== file))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </fieldset>
        {canDispatch && (
          <p className="pi-matter-note">「新建事项」仅建档。「交给助理」会创建事项并开始处理目标。</p>
        )}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" className="pi-button" disabled={busy} onClick={onClose}>
            取消
          </button>
          {canDispatch ? (
            <>
              <button
                type="button"
                className="pi-button"
                disabled={busy || !title.trim()}
                onClick={() => void request(false)}
              >
                新建事项
              </button>
              <button type="submit" className="pi-primary" disabled={busy || !title.trim()}>
                {busy ? '正在提交…' : '交给助理'}
              </button>
            </>
          ) : (
            <button type="submit" className="pi-primary" disabled={busy || !title.trim()}>
              {busy ? '正在提交…' : record ? '保存' : '新建事项'}
            </button>
          )}
        </footer>
      </form>
    </dialog>
  );
}
