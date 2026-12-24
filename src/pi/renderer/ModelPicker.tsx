import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Profile } from '../shared';
import { thinkingChoices } from '../session-thinking';
import {
  aliasKey,
  displayName,
  groupModelProfiles,
  modelGroupKey,
  modelMenuVisible,
  modelProvider,
  providerLabel,
  profileLabelsEvent,
  readAliases,
  readHiddenModels,
  readModelOrder,
  saveAlias,
} from './profile-labels';
import './model-picker.css';

type Binding = { profileId?: string; model?: string; choice?: string };
type Props = {
  label: '会话模型' | '助理模型' | '任务模型';
  profiles: Profile[];
  binding: Binding;
  disabled: boolean;
  active?: boolean;
  onOpen?: (value: boolean) => void;
  choose: (profile: Profile) => Promise<unknown>;
  adjust: (choice: string, profile: Profile) => Promise<unknown>;
  manage: () => void;
  advisor?: { id: string; choose: (id: string) => Promise<unknown> };
  follow?: { enabled: boolean; select: () => Promise<unknown> };
};
type Mode = 'quick' | 'profiles' | 'advisor' | 'alias';
const flags: Record<string, string> = { enabled: '开启', disabled: '关闭', provider: '服务商默认' };
function usesLevels(p: Profile) {
  return p.thinkingMode === 'reasoning-effort' || (!p.thinkingMode && !!p.reasoningEffort);
}
function defaultValue(p: Profile) {
  if (usesLevels(p)) return p.reasoningEffort;
  if (p.thinkingMode === 'enable-thinking' || p.thinkingMode === 'thinking-enabled') return 'enabled';
  if (p.thinkingMode === 'disable-thinking' || p.thinkingMode === 'thinking-disabled' || p.disableThinking)
    return 'disabled';
}
function strength(p: Profile, choice?: string) {
  const value = choice || defaultValue(p);
  return !value ? '' : usesLevels(p) ? value : (flags[value] ?? value);
}
function place(panel: HTMLElement, trigger: HTMLElement, above: boolean) {
  const rect = trigger.getBoundingClientRect();
  const padding = 10;
  const bottom = innerHeight - rect.bottom - padding - 6,
    top = rect.top - padding - 6;
  const naturalHeight = panel.scrollHeight + 2;
  const upwards = above ? top >= naturalHeight || top > bottom : bottom < naturalHeight && top > bottom;
  panel.style.maxHeight = Math.max(104, upwards ? top : bottom) + 'px';
  panel.style.left =
    Math.max(padding, Math.min(innerWidth - padding - panel.offsetWidth, rect.right - panel.offsetWidth)) +
    'px';
  const y = upwards ? rect.top - panel.offsetHeight - 6 : rect.bottom + 6;
  panel.style.top = Math.min(innerHeight - padding - panel.offsetHeight, Math.max(padding, y)) + 'px';
}

function Effort({
  profile,
  choice,
  locked,
  commit,
}: {
  profile: Profile;
  choice?: string;
  locked: boolean;
  commit: (next: string) => void;
}) {
  const levels = thinkingChoices(profile);
  const effective = choice || defaultValue(profile);
  const stale = !!choice && !levels.includes(choice);
  const index = Math.max(0, levels.indexOf(effective ?? ''));
  const [trial, setTrial] = useState<number>();
  const dragging = useRef(false);
  const value = trial ?? index;
  const graded = usesLevels(profile);
  const caption = graded ? levels[value] || '' : flags[effective ?? ''] || '';
  const title = stale ? '档位已失效' : caption ? caption[0].toUpperCase() + caption.slice(1) : '服务商默认';
  const isFixed = levels.length < 2;
  const tone = graded
    ? value === levels.length - 1 && levels[value] === 'max'
      ? 'max'
      : value >= levels.length * 0.55
        ? 'high'
        : 'normal'
    : 'normal';
  // Pointer motion previews locally. Only the release event changes Pi's model.
  function end(input: HTMLInputElement) {
    if (!dragging.current) return;
    dragging.current = false;
    setTrial(undefined);
    const at = input.valueAsNumber;
    if (index !== at && levels[at]) commit(levels[at]);
  }
  return (
    <section className="pmp-effort" data-tone={tone} data-choice={choice ?? ''}>
      <div className="pmp-effort-title">
        <strong aria-live="polite">{title}</strong>
        {choice ? (
          <button
            type="button"
            className="pmp-default"
            disabled={locked}
            onClick={() => commit('')}
            title="恢复到此模型配置的默认思考模式"
          >
            恢复默认
          </button>
        ) : (
          <small>{levels.length ? '模型默认' : ''}</small>
        )}
      </div>
      {stale ? (
        <p role="alert">原配置已变更，请恢复默认后重新选择。</p>
      ) : graded && !isFixed ? (
        <div
          className="pmp-track"
          style={{ '--pmp-fill': (100 * value) / (levels.length - 1) + '%' } as React.CSSProperties}
        >
          <div aria-hidden="true">
            {levels.map((level, i) => (
              <i key={level} data-filled={i <= value} />
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={levels.length - 1}
            step={1}
            value={value}
            disabled={locked}
            aria-label="推理等级"
            aria-valuetext={title}
            data-levels={JSON.stringify(levels)}
            onPointerDown={(e) => {
              if (e.button === 0) {
                dragging.current = true;
                e.currentTarget.setPointerCapture(e.pointerId);
              }
            }}
            onPointerCancel={() => {
              dragging.current = false;
              setTrial(undefined);
            }}
            onLostPointerCapture={(e) => end(e.currentTarget)}
            onPointerUp={(e) => end(e.currentTarget)}
            onChange={(e) => {
              const at = e.currentTarget.valueAsNumber;
              if (dragging.current) setTrial(at);
              else if (levels[at] && at !== index) commit(levels[at]);
            }}
          />
        </div>
      ) : !graded && levels.length > 0 ? (
        <div className="pmp-flags" role="group" aria-label="思考模式">
          {levels.map((v) => (
            <button
              key={v}
              type="button"
              disabled={locked}
              aria-pressed={effective === v}
              onClick={() => commit(v)}
            >
              {flags[v]}
            </button>
          ))}
        </div>
      ) : null}
      {isFixed && !stale && <p>{graded ? '当前配置只允许这一档。' : '此模型由服务商控制思考方式。'}</p>}
    </section>
  );
}

function ModelList({
  profiles,
  aliases,
  hidden,
  current,
  disabled,
  advisor,
  follow,
  onPick,
  onBack,
  manage,
}: {
  profiles: Profile[];
  aliases: Record<string, string>;
  hidden: ReadonlySet<string>;
  current?: string;
  disabled: boolean;
  advisor: boolean;
  follow?: Props['follow'];
  onPick: (profile?: Profile) => void;
  onBack: () => void;
  manage: () => void;
}) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string>();
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const uid = useId();
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, Profile[]>();
  const active = profiles.find((p) => p.active);
  for (const profile of profiles) {
    if (!modelMenuVisible(profile, hidden, current)) continue;
    const name = modelProvider(profile);
    if (
      ![name, providerLabel(profile), profile.provider, profile.model, displayName(profile, aliases)]
        .join(' ')
        .toLowerCase()
        .includes(needle)
    )
      continue;
    const key = modelGroupKey(profile);
    const group = groups.get(key) ?? [];
    group.push(profile);
    groups.set(key, group);
  }
  const choices = [...groups.values()]
    .flat()
    .filter((p) => !p.locked)
    .map((p) => p.id);
  const special = !needle && (advisor || follow);
  // The first entry clears a reviewer or follows the global model. Include it in keyboard navigation too.
  if (special) choices.unshift('');
  const preferred = follow?.enabled || !current ? '' : current;
  const selected =
    cursor !== undefined && choices.includes(cursor)
      ? cursor
      : !needle && choices.includes(preferred)
        ? preferred
        : choices[0];
  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const active = list.current?.querySelector<HTMLElement>('[data-keyboard="true"]');
    if (!active || !list.current) return;
    const rect = active.getBoundingClientRect(),
      bounds = list.current.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) active.scrollIntoView({ block: 'nearest' });
  }, [selected, needle]);
  return (
    <>
      <div className="pmp-pagehead">
        <button type="button" className="pmp-back" onClick={onBack} aria-label="返回推理设置">
          <Icon name="back" size={14} />
        </button>
        <strong>{advisor ? '选择顾问' : '选择模型'}</strong>
        <button type="button" className="pmp-link" onClick={manage}>
          模型设置
        </button>
      </div>
      <label className="pmp-search">
        <Icon name="search" size={14} />
        <input
          ref={field}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-label="搜索模型或供应商"
          aria-expanded={true}
          aria-controls={uid}
          aria-autocomplete="list"
          aria-activedescendant={selected === undefined ? undefined : uid + '-' + selected}
          placeholder="搜索模型或供应商"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setCursor(undefined);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape' && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
              setCursor(undefined);
              return;
            }
            if (selected === undefined || disabled) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const i = choices.indexOf(selected);
              setCursor(choices[(i + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length]);
            }
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              if (!e.repeat) onPick(profiles.find((p) => p.id === selected));
            }
          }}
        />
        {query && (
          <button
            type="button"
            aria-label="清空模型搜索"
            onClick={() => {
              setQuery('');
              setCursor(undefined);
              field.current?.focus();
            }}
          >
            ×
          </button>
        )}
      </label>
      {advisor && <p className="pmp-hint">顾问只读，会收到当前对话、工具记录及支持的附件。</p>}
      <div
        id={uid}
        role="listbox"
        ref={list}
        aria-label={advisor ? '可选顾问' : '可选模型'}
        className={'pmp-options' + (advisor ? ' pi-advisor-options' : '')}
      >
        {!needle && advisor && (
          <button
            type="button"
            role="option"
            id={uid + '-'}
            data-keyboard={selected === ''}
            disabled={disabled}
            aria-selected={!current}
            onClick={() => onPick()}
          >
            <span>无</span>
            {!current && <Icon name="check" size={14} />}
          </button>
        )}
        {!needle && follow && (
          <button
            type="button"
            className="pmp-follow"
            role="option"
            id={uid + '-'}
            data-keyboard={selected === ''}
            aria-selected={follow.enabled}
            disabled={disabled}
            onClick={() => onPick()}
          >
            <span>
              跟随默认{active ? ' · ' + displayName(active, aliases, true) : ''}
              <small>新任务使用当时的默认模型和思考设置</small>
            </span>
            {follow.enabled && <Icon name="check" size={14} />}
          </button>
        )}
        {[...groups].map(([key, items]) => {
          const provider = providerLabel(items[0]);
          const host = modelProvider(items[0]);
          const name = provider === host ? provider : provider + ' · ' + host;
          return (
            <div key={key} role="group" aria-label={name}>
              <div className="pmp-provider" title={name}>
                {name}
              </div>
              {items.map((profile) => {
                const chosen = profile.id === current && !follow?.enabled;
                return (
                  <button
                    key={profile.id}
                    id={uid + '-' + profile.id}
                    type="button"
                    role="option"
                    aria-selected={chosen}
                    className="pmp-option"
                    disabled={disabled || profile.locked}
                    data-keyboard={selected === profile.id}
                    data-profile-id={profile.id}
                    title={profile.model + ' · ' + name}
                    onClick={() => onPick(profile)}
                  >
                    <span className="pi-model-option-label">{displayName(profile, aliases)}</span>
                    {profile.locked ? <small>待解锁</small> : profile.active ? <small>默认</small> : null}
                    {chosen && <Icon name="check" size={14} />}
                  </button>
                );
              })}
            </div>
          );
        })}
        {!groups.size && <p className="pmp-empty">{needle ? '没有匹配的模型' : '尚未配置模型'}</p>}
      </div>
    </>
  );
}

function PickerPanel({
  trigger,
  props,
  current,
  name,
  aliases,
  hidden,
  close,
  disabled,
}: {
  trigger: RefObject<HTMLButtonElement | null>;
  props: Props;
  current?: Profile;
  name: string;
  aliases: Record<string, string>;
  hidden: ReadonlySet<string>;
  close: (focus?: boolean) => void;
  disabled: boolean;
}) {
  const composer = props.label === '会话模型';
  const [mode, setMode] = useState<Mode>(current ? 'quick' : 'profiles');
  const [busy, setBusy] = useState(false);
  const gate = useRef(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [alias, setAlias] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLButtonElement>(null);
  const advisor = props.advisor;
  const review = props.profiles.find((p) => p.id === advisor?.id);
  const canChange = !disabled && !busy;
  const followed = props.follow?.enabled;
  const locked = disabled || current?.locked;
  const [pending, setPendingState] = useState<{ profileId: string; value: string }>();
  const pendingRef = useRef<{ profileId: string; value: string } | undefined>(undefined);
  const nextChoice = useRef<string | undefined>(undefined);
  const binding = useRef(props.binding);
  binding.current = props.binding;
  function setPending(next: { profileId: string; value: string } | undefined) {
    pendingRef.current = next;
    setPendingState(next);
  }
  useEffect(() => {
    if (pending && pending.profileId !== props.binding.profileId) setPending(undefined);
  }, [pending, props.binding.profileId]);
  useEffect(() => {
    setError('');
  }, [props.binding.profileId]);
  useEffect(() => {
    // Keep the confirmed choice until the binding catches up, but not while a request is still running.
    if (!pending || busy || pending.profileId !== props.binding.profileId) return;
    if ((props.binding.choice ?? '') !== pending.value) return;
    setPending(undefined);
  }, [pending, busy, props.binding.profileId, props.binding.choice]);
  // Keep the slider responsive during a save. Collapse fast keyboard repeats into the latest choice.
  async function adjust(value: string, profile: Profile) {
    const prior = pendingRef.current?.profileId === profile.id ? pendingRef.current : undefined;
    setPending({ profileId: profile.id, value });
    nextChoice.current = value;
    if (gate.current) return;
    gate.current = true;
    setBusy(true);
    setError('');
    let lastOk = prior;
    try {
      while (nextChoice.current !== undefined && binding.current.profileId === profile.id) {
        const choice = nextChoice.current;
        nextChoice.current = undefined;
        await props.adjust(choice, profile);
        lastOk = { profileId: profile.id, value: choice };
      }
    } catch (e) {
      if (binding.current.profileId === profile.id) {
        setPending(lastOk);
        setError(
          (e instanceof Error ? e.message : String(e)).replace(
            /^Error invoking remote method '[^']+': Error: /,
            '',
          ),
        );
      }
    } finally {
      nextChoice.current = undefined;
      gate.current = false;
      setBusy(false);
    }
  }
  const goBack = () => {
    setMode('quick');
    setError('');
  };
  const exit = useRef(close);
  exit.current = close;
  useEffect(() => {
    // Removing the reset button after save may return focus to the document body.
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.target !== document.body) return;
      e.preventDefault();
      if (mode === 'quick' || (!current && mode === 'profiles')) exit.current();
      else goBack();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [mode, current]);
  useLayoutEffect(() => {
    const box = panel.current,
      btn = trigger.current;
    if (!box || !btn) return;
    box.showPopover();
    function fit() {
      if (!panel.current || !trigger.current) return;
      place(panel.current, trigger.current, composer);
    }
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(box);
    watch.observe(btn);
    function outside(e: Event) {
      if (!box || !btn || e.composedPath().includes(box) || e.composedPath().includes(btn)) return;
      exit.current(false);
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    window.addEventListener('resize', fit);
    document.addEventListener('scroll', fit, true);
    return () => {
      watch.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      window.removeEventListener('resize', fit);
      document.removeEventListener('scroll', fit, true);
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [composer, trigger]);
  useLayoutEffect(() => {
    if (panel.current && trigger.current) place(panel.current, trigger.current, composer);
    if (mode === 'quick') main.current?.focus({ preventScroll: true });
    else panel.current?.querySelector('input')?.focus({ preventScroll: true });
  }, [mode, composer, trigger]);
  function change(next: Mode) {
    setMode(next);
    setError('');
    setCopied(false);
  }
  async function apply(run: () => Promise<unknown>, target: Mode = 'quick') {
    if (gate.current || disabled) return;
    gate.current = true;
    setBusy(true);
    setError('');
    try {
      await run();
      change(target);
    } catch (e) {
      setError(
        (e instanceof Error ? e.message : String(e)).replace(
          /^Error invoking remote method '[^']+': Error: /,
          '',
        ),
      );
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }
  const action = () => {
    close(false);
    props.manage();
  };
  const preview = mode === 'advisor' && advisor;
  return (
    <div
      ref={panel}
      popover="manual"
      className={'pi-model-popover pmp-panel pmp-' + mode}
      role="dialog"
      aria-label={props.label + '选项'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (mode === 'quick' || (!current && mode === 'profiles')) close();
        else goBack();
      }}
    >
      {mode === 'profiles' || mode === 'advisor' ? (
        <ModelList
          key={mode}
          profiles={props.profiles}
          aliases={aliases}
          hidden={hidden}
          current={preview ? preview.id : current?.id}
          advisor={!!preview}
          disabled={!canChange}
          follow={preview ? undefined : props.follow}
          onPick={(profile) => {
            if (preview) return void apply(() => preview.choose(profile?.id ?? ''));
            if (!profile && props.follow) return void apply(props.follow.select);
            if (!profile) return;
            if (profile.id === current?.id && !followed) return goBack();
            void apply(() => props.choose(profile));
          }}
          onBack={() => (current ? goBack() : close())}
          manage={action}
        />
      ) : mode === 'alias' && current ? (
        <form
          className="pmp-alias-form"
          onSubmit={(e) => {
            e.preventDefault();
            try {
              saveAlias(current, alias);
              goBack();
            } catch {
              setError('无法保存显示别名');
            }
          }}
        >
          <label>
            模型显示别名
            <input
              autoFocus
              maxLength={60}
              aria-label="模型显示别名"
              placeholder="留空使用原型号"
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
            />
          </label>
          <div>
            <button type="button" onClick={goBack}>
              取消
            </button>
            <button type="submit" className="pmp-link">
              保存
            </button>
          </div>
        </form>
      ) : (
        <>
          <button
            ref={main}
            type="button"
            disabled={busy}
            className="pi-choose-profile"
            aria-haspopup="listbox"
            aria-label={'选择模型: ' + name}
            title={current ? current.model + ' · ' + modelProvider(current) : '选择模型'}
            onClick={() => change('profiles')}
          >
            <span>
              {followed ? '跟随默认 · ' : ''}
              {name}
            </span>
            <Icon name="forward" size={14} />
          </button>
          {current && !followed && (
            <Effort
              key={current.id}
              profile={current}
              choice={
                pending && pending.profileId === current.id && pending.profileId === props.binding.profileId
                  ? pending.value
                  : props.binding.choice
              }
              locked={!!locked || !props.binding.profileId}
              commit={(choice) => void adjust(choice, current)}
            />
          )}
          {followed && <p className="pmp-hint">新任务会跟随默认模型和思考设置。选定具体型号可单独调整。</p>}
          {current?.locked && <p className="pmp-hint">请先解锁当前模型，或选择其他型号。</p>}
          {disabled && <p className="pmp-hint">当前操作结束后可以切换。</p>}
          {advisor && (
            <button
              type="button"
              disabled={busy}
              className="pi-advisor-entry"
              onClick={() => change('advisor')}
            >
              <span>顾问</span>
              <span>
                {review
                  ? review.locked
                    ? '待解锁'
                    : displayName(review, aliases, true)
                  : advisor.id
                    ? '型号已失效'
                    : '无'}
              </span>
              <Icon name="forward" size={13} />
            </button>
          )}
          <div className="pmp-footer">
            {current && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setAlias(aliases[aliasKey(current)] || '');
                    change('alias');
                  }}
                  title="设置显示别名"
                  aria-label="设置显示别名"
                >
                  <Icon name="compose" size={14} />
                </button>
                <button
                  type="button"
                  title={copied ? '已复制型号 ID' : '复制型号 ID'}
                  aria-label={copied ? '已复制型号 ID' : '复制型号 ID'}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(current.model);
                      setCopied(true);
                    } catch {
                      setError('无法复制型号 ID');
                    }
                  }}
                >
                  <Icon name={copied ? 'check' : 'copy'} size={14} />
                </button>
              </>
            )}
            <button type="button" className="pmp-manage" onClick={action}>
              模型设置
              <Icon name="settings" size={14} />
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="pmp-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function ModelPicker(props: Props) {
  const { binding, label, profiles, follow } = props;
  const [visible, setVisible] = useState(false);
  const open = props.active ?? visible;
  const setOpen = props.onOpen ?? setVisible;
  const [aliases, setAliases] = useState(readAliases);
  const [hidden, setHidden] = useState(readHiddenModels);
  const [order, setOrder] = useState(readModelOrder);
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
  const btn = useRef<HTMLButtonElement>(null);
  const composer = label === '会话模型';
  const saved = profiles.find((p) =>
    follow?.enabled || !binding.profileId ? p.active : p.id === binding.profileId,
  );
  const stale = !follow?.enabled && !!binding.model && binding.model !== saved?.model;
  const profile = stale ? undefined : saved;
  const name = profile ? displayName(profile, aliases, true) : stale ? '型号已变更，请重选' : '选择模型';
  const effort = profile ? strength(profile, binding.choice) : '';
  const description = (follow?.enabled ? '跟随默认 · ' : '') + name;
  const text = description + (effort ? ' · ' + effort : '');
  function close(focus = true) {
    setOpen(false);
    if (focus) btn.current?.focus({ preventScroll: true });
  }
  return (
    <div className={composer ? 'pi-picker-anchor pmp-inline' : 'pmp-role'} data-binding={label}>
      <button
        ref={btn}
        type="button"
        className={composer ? 'pi-compact-button pi-model-button' : 'pmp-field'}
        aria-label={composer ? '选择模型 · ' + text : label}
        aria-description={text}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={text + (profile ? ' · ' + profile.model + ' · ' + modelProvider(profile) : '')}
        onClick={() => setOpen(!open)}
      >
        <span>
          {open && profile
            ? follow?.enabled || thinkingChoices(profile).length < 2
              ? '选择模型'
              : usesLevels(profile)
                ? '选择推理强度'
                : '选择思考模式'
            : description}
        </span>
        {effort && !open && <small className="pi-current-effort">{effort}</small>}
        <span className="pi-chevron" aria-hidden="true">
          ⌄
        </span>
      </button>
      {open && (
        <PickerPanel
          trigger={btn}
          current={profile}
          props={{ ...props, profiles: groupModelProfiles(profiles, order).flatMap(([, items]) => items) }}
          name={name}
          aliases={aliases}
          hidden={hidden}
          close={close}
          disabled={props.disabled}
        />
      )}
    </div>
  );
}
