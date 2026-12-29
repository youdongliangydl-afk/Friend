import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Profile, View } from '../shared';
import { thinkingChoices, thinkingProfile } from '../session-thinking';
import {
  aliasKey,
  displayName,
  groupModelProfiles,
  modelProvider,
  providerLabel,
  profileLabelsEvent,
  readAliases,
  readHiddenModels,
  readModelOrder,
  saveAlias,
} from './profile-labels';
import { AdvisorLevelMenu, PickerHeader } from './AdvisorLevelMenu';
import { ContextDetails, contextReadings } from './ContextDetails';
import { PickerStrength } from './PickerStrength';
import { ModelSwitchConfirmation, modelDifference, type ModelBoundary, type ModelDifference } from './ModelSwitchConfirmation';
import type { ModelSelection } from '../model-turn';
import { levelLabel, matchingModels, prioritizedModels, recentGroup, rememberModel, strength } from './model-picker-options';
import './model-picker.css';

type Binding = { profileId?: string; model?: string; choice?: string };
type Props = {
  label: '会话模型' | '助理模型' | '任务模型';
  profiles: Profile[];
  binding: Binding;
  disabled: boolean;
  active?: boolean;
  onOpen?: (value: boolean) => void;
  boundary?: ModelBoundary;
  reviewCurrent?: boolean;
  choose: (profile: Profile, chatOnce?: ModelSelection) => Promise<unknown>;
  adjust: (choice: string, profile: Profile) => Promise<unknown>;
  manage: () => void;
  context?: {
    usage: View['contextUsage'];
    showUsage?: boolean;
    compact?: () => Promise<unknown>;
    advanced: () => void;
  };
  advisorUnavailable?: { reason: string; manage?: () => void };
  advisor?: {
    id: string;
    choice?: string;
    stale?: boolean;
    choose: (id: string, choice?: string) => Promise<unknown>;
  };
  follow?: { enabled: boolean; select: () => Promise<unknown> };
};
type Mode = 'quick' | 'profiles' | 'advisor' | 'alias' | 'context';
function Chevron({ down = false }: { down?: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d={down ? 'M3 6l5 5 5-5' : 'M6 3l5 5-5 5'} stroke="currentColor" strokeWidth="1.45"
      strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}
function place(panel: HTMLElement, trigger: HTMLElement, above: boolean) {
  const rect = trigger.getBoundingClientRect();
  const padding = 10;
  const bottom = innerHeight - rect.bottom - padding - 6,
    top = rect.top - padding - 6;
  const naturalHeight = panel.scrollHeight + 2;
  const upwards = above ? top >= naturalHeight || top > bottom : bottom < naturalHeight && top > bottom;
  const errorHeight = panel.querySelector<HTMLElement>('.pmp-error')?.offsetHeight ?? 0;
  panel.style.setProperty('--pmp-space', Math.max(96, (upwards ? top : bottom) - errorHeight - 14) + 'px');
  panel.style.left =
    Math.max(padding, Math.min(innerWidth - padding - panel.offsetWidth, rect.right - panel.offsetWidth)) +
    'px';
  const y = upwards ? rect.top - panel.offsetHeight - 6 : rect.bottom + 6;
  panel.style.top = Math.min(innerHeight - padding - panel.offsetHeight, Math.max(padding, y)) + 'px';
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
  tools,
  primary,
  onClose,
}: {
  tools?: React.ReactNode;
  primary: { id?: string; label: string };
  onClose: () => void;
  profiles: Profile[];
  aliases: Record<string, string>;
  hidden: ReadonlySet<string>;
  current?: string;
  disabled: boolean;
  advisor?: Props['advisor'];
  follow?: Props['follow'];
  onPick: (profile?: Profile, choice?: string) => void;
  onBack: () => void;
  manage: () => void;
}) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string>();
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const uid = useId();
  const needle = query.trim().toLowerCase();
  const [candidateKey, setCandidateKey] = useState<string>();
  const groups = prioritizedModels(matchingModels(profiles, aliases, hidden, current, needle), current, primary.id);
  const active = profiles.find(p => p.active);
  const candidate = profiles.find(p => aliasKey(p) === candidateKey);
  function chooseRow(profile?: Profile) {
    if (advisor && profile) setCandidateKey(aliasKey(profile));
    else onPick(profile);
  }
  function backToList() {
    setCandidateKey(undefined);
    field.current?.focus({ preventScroll: true });
  }
  const choices = [...groups.values()]
    .flat()
    .filter((p) => !p.locked && !p.unlocking)
    .map((p) => p.id);
  const special = !needle && (advisor || follow);
  // Keep follow-default and disable-advisor actions in visual order during keyboard navigation.
  if (special && follow) choices.unshift('');
  if (special && advisor?.id) choices.push('');
  const preferred = follow?.enabled || !current ? '' : current;
  const selected =
    cursor !== undefined && choices.includes(cursor)
      ? cursor
      : !needle && choices.includes(preferred)
        ? preferred
        : choices[0];
  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, [candidate]);
  useLayoutEffect(() => {
    const active = list.current?.querySelector<HTMLElement>('[data-keyboard="true"]');
    if (!active || !list.current) return;
    const rect = active.getBoundingClientRect(),
      bounds = list.current.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) active.scrollIntoView({ block: 'nearest' });
  }, [selected, needle, candidate]);
  if (advisor && candidate) return (
    <div onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        backToList();
      }
    }}>
      <AdvisorLevelMenu
        key={candidateKey}
        profile={candidate}
        name={displayName(candidate, aliases)}
        primary={primary.label}
        choice={candidate.id === current && !advisor.stale ? advisor.choice : undefined}
        enabled={!!advisor.id}
        disabled={disabled || !!candidate.locked || !!candidate.unlocking}
        onBack={backToList}
        onClose={onClose}
        onSelect={value => onPick(candidate, value)}
      />
    </div>
  );
  return (
    <>
      <PickerHeader title={advisor ? '选择顾问模型' : '更换主模型'} onBack={onBack} onClose={onClose} />
      {advisor && <p className="pmp-hint">顾问只读，用量另计。主模型仍为 {primary.label}。</p>}
      <div className="pmp-search">
        <Icon name="search" size={16} />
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
          placeholder="搜索模型或服务"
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
            const profile = profiles.find((p) => p.id === selected);
            const right = e.key === 'ArrowRight' && profile && advisor &&
              e.currentTarget.selectionStart === query.length;
            if (e.key === 'Enter' || right) {
              e.preventDefault();
              e.stopPropagation();
              if (!e.repeat) chooseRow(profile);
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
              backToList();
            }}
          >
            ×
          </button>
        )}
        {tools}
        {!advisor && (
          <button type="button" className="pmp-link" onClick={manage} aria-label="模型设置" title="模型设置">
            <Icon name="settings" size={15} />
          </button>
        )}
      </div>
      <div
        id={uid}
        role="listbox"
        ref={list}
        aria-label={advisor ? '可选顾问' : '可选模型'}
        className={'pmp-options' + (advisor ? ' pi-advisor-options' : '')}
      >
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
            <span className="pmp-tick">{follow.enabled && <Icon name="check" size={17} />}</span>
            <span>
              跟随默认{active ? ' · ' + displayName(active, aliases, true) : ''}
              <small>新任务使用当时的默认模型和思考设置</small>
            </span>
          </button>
        )}
        {[...groups].map(([key, items]) => {
          const provider = providerLabel(items[0]);
          const host = modelProvider(items[0]);
          const name = key === recentGroup ? recentGroup
            : provider === host ? provider : provider + ' · ' + host;
          return (
            <div key={key} role="group" aria-label={name}>
              <div className="pmp-provider" title={name}>
                {name}
              </div>
              {items.map((profile) => {
                const chosen = profile.id === current && !follow?.enabled && !advisor?.stale;

                return (
                  <button
                    key={profile.id}
                    id={uid + '-' + profile.id}
                    type="button"
                    role="option"
                    aria-selected={chosen}
                    className="pmp-option"
                    disabled={disabled || profile.locked || profile.unlocking}
                    aria-haspopup={advisor ? 'dialog' : undefined}
                    data-keyboard={selected === profile.id}
                    data-profile-id={profile.id}
                    title={profile.model + ' · ' + modelProvider(profile)}
                    onKeyDown={event => {
                      if (event.key !== 'ArrowRight' || !advisor) return;
                      event.preventDefault();
                      chooseRow(profile);
                    }}
                    onClick={() => chooseRow(profile)}
                  >
                    <span className="pmp-tick"><Icon name={chosen ? "check" : "smart"} size={16} /></span>
                    <span className="pi-model-option-label">{displayName(profile, aliases)}</span>
                    <small title={modelProvider(profile)}>{profile.unlocking ? '恢复中' : profile.locked ? '连接不可用'
                      : providerLabel(profile)}</small>
                  </button>
                );
              })}
            </div>
          );
        })}
        {!groups.size && <p className="pmp-empty">{needle ? '没有匹配的模型' : '尚未配置模型'}</p>}
        {advisor?.id && !needle && <button type="button" role="option" id={uid + '-'}
          data-keyboard={selected === ''} disabled={disabled} aria-selected={false}
          className="pmp-link" onClick={() => onPick()}>关闭顾问</button>}
      </div>
      {advisor && <p className="pmp-hint">只读顾问会收到对话、工具结果和支持的附件。</p>}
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
  const [confirm, setConfirm] = useState<ModelDifference>();
  const recheck = useRef(props.reviewCurrent);
  const [alias, setAlias] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLButtonElement>(null);
  const advisor = props.advisor;
  const review = props.profiles.find((p) => p.id === advisor?.id);
  const canChange = !disabled && !busy;
  const followed = props.follow?.enabled;
  const locked = disabled || current?.locked || current?.unlocking;
  const reviewStale = !!advisor?.stale ||
    !!(advisor?.choice && review && !thinkingChoices(review).includes(advisor.choice));
  const reviewName = !advisor?.id ? '' : !review || reviewStale ? '配置已变更，请重选'
    : review.unlocking ? '正在恢复连接'
    : review.locked ? '连接不可用，请检查模型设置'
    : displayName(review, aliases, true) + ' ' + levelLabel(review, advisor.choice);
  useEffect(() => {
    if (mode === 'advisor' && !advisor) setMode('quick');
  }, [mode, advisor]);
  const [pending, setPendingState] = useState<{ profileId: string; value: string }>();
  const pendingRef = useRef<{ profileId: string; value: string } | undefined>(undefined);
  const nextChoice = useRef<string | undefined>(undefined);
  // The first successful adjustment may itself create the session binding.
  // Keep the selected ID stable across that transition and any delayed echo.
  const effectiveId = followed ? undefined : current?.id;
  const mainChoice = pending && pending.profileId === effectiveId ? pending.value : props.binding.choice;
  const mainStrength = current ? strength(current, mainChoice) : '';
  const primary = { id: current?.id, label: name + (mainStrength ? ' · ' + mainStrength : '') };
  const bindingId = useRef(effectiveId);
  bindingId.current = effectiveId;
  function setPending(next: { profileId: string; value: string } | undefined) {
    pendingRef.current = next;
    setPendingState(next);
  }
  useEffect(() => {
    if (pending && pending.profileId !== effectiveId) setPending(undefined);
  }, [pending, effectiveId]);
  useEffect(() => {
    setError('');
  }, [effectiveId]);
  useEffect(() => {
    // Keep the confirmed choice until the binding catches up, but not while a request is still running.
    if (!pending || busy || pending.profileId !== effectiveId) return;
    if ((props.binding.choice ?? '') !== pending.value) return;
    setPending(undefined);
  }, [pending, busy, effectiveId, props.binding.choice]);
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
      while (nextChoice.current !== undefined && bindingId.current === profile.id) {
        const choice = nextChoice.current;
        nextChoice.current = undefined;
        await props.adjust(choice, profile);
        lastOk = { profileId: profile.id, value: choice };
      }
    } catch (e) {
      if (bindingId.current === profile.id) {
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
      const container = trigger.current.closest('.pi-compose-wrap');
      panel.current.toggleAttribute('data-wide', (container?.clientWidth ?? innerWidth) >= 702);
      place(panel.current, trigger.current, composer);
    }
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(box);
    watch.observe(btn);
    const container = btn.closest('.pi-compose-wrap');
    if (container) watch.observe(container);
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
    else if (mode === 'context') panel.current?.querySelector<HTMLElement>('.pmp-back')?.focus({ preventScroll: true });
    else panel.current?.querySelector<HTMLInputElement>('.pmp-search input, .pmp-alias-form input')?.focus({ preventScroll: true });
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
  function pick(profile?: Profile, choice?: string, confirmed?: ModelDifference) {
    if (disabled || gate.current) return;
    const reviewing = mode === 'advisor';
    if (!profile) {
      if (reviewing && advisor) void apply(() => advisor.choose(''));
      else if (props.follow) void apply(props.follow.select);
      return;
    }
    const target = props.profiles.find(item => item.id === profile.id);
    if (!target || target.locked || target.unlocking) return setError('模型已变化，请重新选择。');
    let diff: ModelDifference | undefined;
    try {
      diff = modelDifference(props.boundary, target, current, reviewing, review);
    } catch (error) {
      return setError(error instanceof Error ? error.message : String(error));
    }
    if (confirmed && (confirmed.scope !== diff?.scope || confirmed.advisor !== reviewing))
      return setError('模型、附件或权限已变化，请重新核对范围。');
    if (diff && !confirmed) {
      setError('');
      setConfirm({ ...diff, choice });
      return;
    }
    if (reviewing) {
      if (advisor) void apply(async () => {
        await advisor.choose(target.id, choice);
        rememberModel(target, review);
      });
      return;
    }
    if (!diff && target.id === props.binding.profileId && target.id === current?.id && !followed) return goBack();
    void apply(async () => {
      await props.choose(target, diff?.once && { ...diff.once, requestId: crypto.randomUUID() });
      rememberModel(target, current);
    });
  }
  useEffect(() => {
    if (!recheck.current || !current || !props.boundary?.owner) return;
    recheck.current = false;
    // A rejected send keeps its draft. Offer another one-turn choice without
    // replaying the rejected message or opening the persistent grant editor.
    try {
      const diff = modelDifference(props.boundary, current, current, false, review);
      if (diff?.once) setConfirm(diff);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }, [current, props.boundary, review]);
  const preview = mode === 'advisor' && advisor ? { ...advisor, stale: reviewStale } : undefined;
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
      {(mode === 'quick' || mode === 'advisor') && <div className="pmp-sheet pmp-quick-sheet">
        {!current || followed ? (
          <button ref={main} type="button" disabled={busy} className="pi-choose-profile"
            aria-haspopup="listbox" onClick={() => change('profiles')}>
            <span>{followed ? '跟随默认 · ' : ''}{name}</span>
            <Chevron />
          </button>
        ) : <>
          <div className="pmp-model-head">
            <strong title={current.model}>{name}</strong>
            <small title={modelProvider(current)}>{providerLabel(current)}</small>
            <button ref={main} type="button" className="pi-choose-profile" disabled={busy}
              aria-haspopup="listbox" title={current.model + ' · ' + modelProvider(current)}
              aria-label={'选择模型 · ' + primary.label}
              onClick={() => change('profiles')}
              onKeyDown={event => {
                if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  change('profiles');
                }
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  panel.current?.querySelector<HTMLElement>('.pmp-effort input:enabled, .pmp-flags button:enabled')?.focus();
                }
              }}>更换模型 <Chevron down /></button>
          </div>
          <PickerStrength key={current.id} profile={current} choice={mainChoice} disabled={!!locked || !effectiveId}
            commit={choice => void adjust(choice, current)} />
        </>}
        {followed && <p className="pmp-hint">新任务会跟随默认模型和思考设置。选定具体型号可单独调整。</p>}
        {current?.unlocking ? <p className="pmp-hint" role="status">正在恢复模型连接。</p>
          : current?.locked && <p className="pmp-hint">连接不可用。请测试连接、编辑配置或选择其他型号。</p>}
        {disabled && <p className="pmp-hint">当前操作结束后可以切换。</p>}
        {advisor && (
          <button type="button" disabled={busy} className="pi-advisor-entry pmp-action" aria-haspopup="dialog"
            title="让更强的模型担任顾问，审阅主模型的工作并给出建议"
            onClick={() => change(mode === 'advisor' ? 'quick' : 'advisor')}>
            <Icon name="agent" size={16} />顾问
            <small title={reviewName}>{reviewName || '未启用'}</small><Chevron />
          </button>
        )}
        {!advisor && props.advisorUnavailable && <button type="button" className="pmp-action"
          disabled={!props.advisorUnavailable.manage}
          onClick={() => { close(false); props.advisorUnavailable?.manage?.(); }}>
          <Icon name="agent" size={16} />顾问
          <small>{props.advisorUnavailable.reason}</small>{props.advisorUnavailable.manage && <Chevron />}
        </button>}
        {props.context && <button type="button" className="pmp-action" onClick={() => change('context')}>
          <Icon name="context" size={16} />上下文空间
          {props.context.showUsage !== false && <small>
            {props.context.usage?.window ? contextReadings(props.context.usage).context + ' 已用' : '暂无读数'}
          </small>}
          <Chevron />
        </button>}
        <button type="button" className="pmp-action" onClick={action}>
          <Icon name="settings" size={16} />模型设置 <Chevron />
        </button>
      </div>}
      {mode !== 'quick' && <div className="pmp-sheet pmp-side-sheet">
      {mode === 'context' && props.context ? (
        <>
          <PickerHeader title="上下文空间" onBack={goBack} onClose={() => close()} />
          <div className="cu-dialog cu-inline">
            <ContextDetails usage={props.context.usage} fullWindow />
          </div>
          <div className="pmp-actions">
            <button type="button" className="pmp-link" onClick={() => { close(false); props.context?.advanced(); }}>
              压缩设置
            </button>
            <button type="button" className="pmp-outlined" disabled={!canChange || !props.context.compact}
              onClick={() => {
                const run = props.context?.compact;
                if (run) void apply(run, 'context');
              }}>立即压缩</button>
          </div>
        </>
      ) : mode === 'profiles' || mode === 'advisor' ? (
        <ModelList
          key={mode}
          primary={primary}
          onClose={() => close()}
          profiles={props.profiles}
          aliases={aliases}
          hidden={hidden}
          current={preview ? preview.id : current?.id}
          advisor={preview}
          disabled={!canChange}
          follow={preview ? undefined : props.follow}
          onPick={pick}
          onBack={() => (current ? goBack() : close())}
          manage={action}
          tools={mode === 'profiles' && current && (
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
      ) : null}
      </div>}
      {confirm && <ModelSwitchConfirmation change={confirm} retry={props.reviewCurrent}
        onCancel={() => { setConfirm(undefined); if (props.reviewCurrent) close(); }}
        onConfirm={() => {
          setConfirm(undefined);
          pick(confirm.profile, confirm.choice, confirm);
        }} />}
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
  const profile = thinkingProfile(profiles, follow?.enabled ? {} : binding);
  const stale = !follow?.enabled && !!binding.model && !profile;
  const name = profile ? displayName(profile, aliases, true) : stale ? '型号已变更，请重选' : '选择模型';
  const effort = profile && binding.choice && !thinkingChoices(profile).includes(binding.choice)
    ? '档位已失效'
    : profile ? strength(profile, binding.choice) : '';
  const description = (follow?.enabled ? '跟随默认 · ' : '') + name;
  const text = description + (effort ? ' · ' + effort : '');
  function close(focus = true) {
    setOpen(false);
    if (focus) btn.current?.focus({ preventScroll: true });
  }
  return (
    <div className={composer ? 'pi-picker-anchor pmp-inline pi-model-picker' : 'pmp-role'} data-binding={label}>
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
        <span className="pmp-label">{description}</span>
        {effort && <small className="pi-current-effort">{effort}</small>}
        {props.advisor?.id && !props.advisor.stale && <Icon name="agent" size={15} />}
        <span className="pi-chevron" aria-hidden="true">
          <Chevron down />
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
