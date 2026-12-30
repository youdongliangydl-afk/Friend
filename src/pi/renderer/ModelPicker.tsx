import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Profile, View } from '../shared';
import { thinkingChoices, thinkingProfile } from '../session-thinking';
import {
  aliasKey,
  displayName,
  groupModelProfiles,
  modelGroupKey,
  modelProvider,
  providerLabel,
  profileLabelsEvent,
  readAliases,
  readHiddenModels,
  readModelOrder,
  saveAlias,
} from './profile-labels';
import { AdvisorLevelMenu, PickerHeader } from './AdvisorLevelMenu';
import { ContextDetails } from './ContextDetails';
import { PickerStrength } from './PickerStrength';
import { ModelSwitchConfirmation, modelDifference, type ModelBoundary, type ModelDifference } from './ModelSwitchConfirmation';
import type { ModelSelection } from '../model-turn';
import { matchingModels, modelNameWithService, modelRowName, pickerHost, pickerServiceLabel, strength } from './model-picker-options';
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
type Mode = 'quick' | 'profiles' | 'advisor' | 'tools' | 'alias' | 'context';
function Chevron({ down = false }: { down?: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d={down ? 'M3 6l5 5 5-5' : 'M6 3l5 5-5 5'} stroke="currentColor" strokeWidth="1.45"
      strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}
function ModelName({ name }: { name: string }) {
  const characters = Array.from(name);
  const trailing = characters.length > 22 ? characters.slice(-4).join('') : '';
  return <span className="pi-model-option-label pmp-name">
    <span>{trailing ? characters.slice(0, -4).join('') : name}</span>
    {trailing && <span className="pmp-name-tail">{trailing}</span>}
  </span>;
}
function place(panel: HTMLElement, trigger: HTMLElement, above: boolean) {
  const rect = trigger.getBoundingClientRect();
  const padding = 10;
  const bottom = innerHeight - rect.bottom - padding - 6,
    top = rect.top - padding - 6;
  const naturalHeight = panel.scrollHeight + 2;
  const upwards = above ? top >= naturalHeight || top > bottom : bottom < naturalHeight && top > bottom;
  panel.style.setProperty('--pmp-space', Math.max(96, upwards ? top : bottom) + 'px');
  panel.style.left =
    Math.max(padding, Math.min(innerWidth - padding - panel.offsetWidth, rect.right - panel.offsetWidth)) +
    'px';
  const y = upwards ? rect.top - panel.offsetHeight - 6 : rect.bottom + 6;
  panel.style.top = Math.min(innerHeight - padding - panel.offsetHeight, Math.max(padding, y)) + 'px';
}

type SwitchOffer = { change?: ModelDifference; unavailable?: boolean };

function ModelList({
  profiles, aliases, hidden, current, disabled, advisor, follow, offers, onPick, onClose,
}: {
  profiles: Profile[];
  aliases: Record<string, string>;
  hidden: ReadonlySet<string>;
  current?: string;
  disabled: boolean;
  advisor?: Props['advisor'];
  follow?: Props['follow'];
  offers?: Map<string, SwitchOffer>;
  onPick: (profile?: Profile, choice?: string, offer?: ModelDifference) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [candidateKey, setCandidateKey] = useState<string>();
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const uid = useId();
  const needle = query.trim().toLowerCase();
  const groups = matchingModels(profiles, aliases, hidden, current, needle);
  const services = new Map<string, { short: string; heading: string; host: string }>();
  for (const profile of profiles) {
    const key = modelGroupKey(profile);
    if (services.has(key)) continue;
    const short = pickerServiceLabel(profile);
    const label = providerLabel(profile);
    const heading = label.toLowerCase() === 'ark connector' ? label : short;
    services.set(key, { short, heading, host: pickerHost(profile) });
  }
  for (const service of services.values()) {
    const duplicates = [...services.values()].filter(item => item.heading === service.heading);
    if (duplicates.length < 2) continue;
    const label = service.host && service.host !== service.short ? service.short + ' · ' + service.host : service.short;
    const duplicateHosts = duplicates.filter(item => item.host === service.host);
    service.short = label + (duplicateHosts.length > 1 ? ' · ' + (duplicateHosts.indexOf(service) + 1) : '');
  }
  const active = profiles.find(p => p.active);
  const candidate = profiles.find(p => aliasKey(p) === candidateKey);
  function canPick(profile: Profile) {
    return !profile.locked && !profile.unlocking && !offers?.get(profile.id)?.unavailable;
  }
  function chooseRow(profile?: Profile) {
    if (disabled || (profile && !canPick(profile))) return;
    const offer = profile && offers?.get(profile.id)?.change;
    if (offer?.once && profile && list.current) {
      const row = document.getElementById(uid + '-' + profile.id);
      const bounds = list.current.getBoundingClientRect();
      const position = row?.getBoundingClientRect();
      if (row && position && (position.top < bounds.top - 1 || position.bottom > bounds.bottom + 1)) {
        row.scrollIntoView({ block: 'nearest' });
        setCursor(profile.id);
        return;
      }
    }
    if (advisor && profile && thinkingChoices(profile).length > 1) setCandidateKey(aliasKey(profile));
    else onPick(profile, undefined, offer);
  }
  function backToList() {
    setCandidateKey(undefined);
    field.current?.focus({ preventScroll: true });
  }
  const choices = [...groups.values()].flat().filter(canPick).map(profile => profile.id);
  if (!needle && follow) choices.unshift('');
  if (!needle && advisor?.id) choices.push('');
  const preferred = follow?.enabled || !current ? '' : current;
  const selected = cursor !== undefined && choices.includes(cursor)
    ? cursor
    : !needle && choices.includes(preferred)
      ? preferred
      : choices[0];
  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true });
  }, [candidate]);
  useLayoutEffect(() => {
    if (selected === undefined) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(uid + '-' + selected)?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [uid, selected, cursor, needle, candidate]);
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
        name={modelRowName(candidate, aliases)}
        choice={candidate.id === current && !advisor.stale ? advisor.choice : undefined}
        enabled={!!advisor.id}
        disabled={disabled || !canPick(candidate)}
        onBack={backToList}
        onClose={onClose}
        onSelect={value => onPick(candidate, value)}
      />
    </div>
  );
  return (
    <>
      <div className="pmp-search">
        <Icon name="search" size={15} />
        <input
          ref={field}
          type="text"
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-label={advisor ? '搜索顾问模型' : '搜索模型或供应商'}
          aria-expanded={true}
          aria-controls={uid}
          aria-autocomplete="list"
          aria-activedescendant={selected === undefined ? undefined : uid + '-' + selected}
          placeholder="搜索"
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            setCursor(undefined);
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
              setCursor(undefined);
              return;
            }
            if (selected === undefined || disabled) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const i = choices.indexOf(selected);
              const step = event.key === 'ArrowDown' ? 1 : -1;
              setCursor(choices[(i + step + choices.length) % choices.length]);
            }
            const profile = profiles.find(row => row.id === selected);
            const right = event.key === 'ArrowRight' && profile && advisor &&
              (!query || event.currentTarget.selectionStart === query.length);
            if (event.key === 'Enter' || right) {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) chooseRow(profile);
            }
          }}
        />
        {query && (
          <button type="button" aria-label="清空模型搜索" onClick={() => {
            setQuery('');
            setCursor(undefined);
            backToList();
          }}>×</button>
        )}
      </div>
      <div id={uid} role="listbox" ref={list} aria-label={advisor ? '可选顾问' : '可选模型'}
        className={'pmp-options' + (advisor ? ' pi-advisor-options' : '')}>
        {!needle && follow && (
          <button type="button" className="pmp-follow" role="option" id={uid + '-'} tabIndex={-1}
            data-keyboard={cursor === ''} aria-selected={follow.enabled} disabled={disabled}
            onClick={() => chooseRow()}>
            <span className="pmp-tick">{follow.enabled && <Icon name="check" size={16} />}</span>
            <span className="pi-model-option-label">
              跟随默认{active ? ' · ' + displayName(active, aliases, true) : ''}
            </span>
          </button>
        )}
        {[...groups].map(([key, items]) => {
          const service = services.get(key);
          const heading = service?.heading;
          return (
            <div key={key} role="group" aria-label={heading || '自定义服务'}>
              {heading && <div className="pmp-provider" aria-hidden="true">{heading}</div>}
              {items.map(profile => {
                const chosen = profile.id === current && !follow?.enabled && !advisor?.stale;
                const label = displayName(profile, aliases);
                const fullName = modelNameWithService(label, service?.short ?? pickerServiceLabel(profile));
                const offer = offers?.get(profile.id);
                const status = profile.unlocking ? '恢复中' : profile.locked ? '连接不可用'
                  : offer?.unavailable ? '权限状态尚未就绪'
                  : offer?.change?.once ? '仅本轮授权 · 对话与引用' +
                    (offer.change.once.attachments.length ? '及附件' : '') : '';
                return (
                  <button
                    key={profile.id}
                    id={uid + '-' + profile.id}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={chosen}
                    aria-label={fullName + (status ? '，' + status : '')}
                    className="pmp-option"
                    disabled={disabled || !canPick(profile)}
                    aria-haspopup={advisor && thinkingChoices(profile).length > 1 ? 'dialog' : undefined}
                    data-keyboard={cursor !== undefined && selected === profile.id}
                    data-profile-id={profile.id}
                    title={fullName}
                    onClick={() => chooseRow(profile)}
                  >
                    <span className="pmp-tick">{chosen && <Icon name="check" size={16} />}</span>
                    <span className="pmp-option-copy">
                      <span className="pmp-identity">
                        <ModelName name={label} />
                        {fullName !== label && <span className="pmp-service">{fullName.slice(label.length)}</span>}
                      </span>
                      {status && <small>{status}</small>}
                    </span>
                  </button>
                );
              })}
            </div>
          );
        })}
        {!groups.size && <p className="pmp-empty" role="status">{needle ? '没有匹配的模型' : '尚未配置模型'}</p>}
        {advisor?.id && !needle && <button type="button" role="option" id={uid + '-'} tabIndex={-1}
          data-keyboard={cursor === ''} disabled={disabled} aria-selected={false}
          className="pmp-option" onClick={() => chooseRow()}>
          <span className="pmp-tick" />关闭顾问
        </button>}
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
  toolsRequest,
}: {
  trigger: RefObject<HTMLButtonElement | null>;
  props: Props;
  current?: Profile;
  name: string;
  aliases: Record<string, string>;
  hidden: ReadonlySet<string>;
  close: (focus?: boolean) => void;
  disabled: boolean;
  toolsRequest: number;
}) {
  const composer = props.label === '会话模型';
  const quick = !!props.advisor || (!!current && !props.follow?.enabled &&
    (thinkingChoices(current).length > 1 || !!props.binding.choice));
  const [mode, setMode] = useState<Mode>(toolsRequest ? 'tools' : quick ? 'quick' : 'profiles');
  const previousMode = useRef<Mode | undefined>(undefined);
  const lastToolsRequest = useRef(toolsRequest);
  const [toolId, setToolId] = useState<string>();
  const toolProfile = toolId ? props.profiles.find(profile => profile.id === toolId) : current;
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
    : [displayName(review, aliases, true), strength(review, advisor.choice)].filter(Boolean).join(' ');
  useEffect(() => {
    if (mode === 'advisor' && !advisor) setMode(quick ? 'quick' : 'profiles');
  }, [mode, advisor, quick]);
  const [pending, setPendingState] = useState<{ profileId: string; value: string }>();
  const pendingRef = useRef<{ profileId: string; value: string } | undefined>(undefined);
  const nextChoice = useRef<string | undefined>(undefined);
  // The first successful adjustment may itself create the session binding.
  // Keep the selected ID stable across that transition and any delayed echo.
  const effectiveId = followed ? undefined : current?.id;
  const mainChoice = pending && pending.profileId === effectiveId ? pending.value : props.binding.choice;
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
  function goBack() {
    if (mode === 'tools' && previousMode.current) change(previousMode.current);
    else if (mode === 'alias' || mode === 'context') change('tools');
    else if ((mode === 'profiles' || mode === 'advisor') && quick) change('quick');
    else close();
  }
  function openTools(profileId?: string) {
    if (confirm) return;
    if (mode !== 'tools' && mode !== 'alias' && mode !== 'context') previousMode.current = mode;
    setToolId(profileId);
    change('tools');
  }
  useLayoutEffect(() => {
    if (!toolsRequest || toolsRequest === lastToolsRequest.current) return;
    lastToolsRequest.current = toolsRequest;
    openTools();
  }, [toolsRequest]);
  const exit = useRef(close);
  exit.current = close;
  useEffect(() => {
    // Removing the reset button after save may return focus to the document body.
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.target !== document.body) return;
      e.preventDefault();
      goBack();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [mode, quick, close]);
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
    else if (mode === 'context' || mode === 'tools') panel.current?.querySelector<HTMLElement>('.pmp-back, .pmp-tools-actions button')?.focus({ preventScroll: true });
    else panel.current?.querySelector<HTMLInputElement>('.pmp-search input, .pmp-alias-form input')?.focus({ preventScroll: true });
  }, [mode, composer, trigger]);
  function change(next: Mode) {
    setMode(next);
    setError('');
    setCopied(false);
  }
  async function apply(run: () => Promise<unknown>, target: Mode | 'close') {
    if (gate.current || disabled) return;
    gate.current = true;
    setBusy(true);
    setError('');
    try {
      await run();
      if (target === 'close') close(!props.reviewCurrent);
      else change(target);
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
  function pick(profile?: Profile, choice?: string, confirmed?: ModelDifference, offered?: ModelDifference) {
    if (disabled || gate.current) return;
    const reviewing = mode === 'advisor';
    if (!profile) {
      if (reviewing && advisor) void apply(() => advisor.choose(''), 'quick');
      else if (props.follow) void apply(props.follow.select, 'close');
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
    if (!confirmed && ((offered && offered.scope !== diff?.scope) ||
      (diff?.once && !offered))) {
      return setError('授权范围已变化，请重新核对模型选项。');
    }
    if (diff && !confirmed && !diff.once) {
      setError('');
      setConfirm({ ...diff, choice });
      return;
    }
    if (reviewing) {
      if (advisor) void apply(() => advisor.choose(target.id, choice), 'quick');
      return;
    }
    if (!diff && target.id === props.binding.profileId && target.id === current?.id && !followed) return close();
    void apply(() => props.choose(target, diff?.once && { ...diff.once, requestId: crypto.randomUUID() }), 'close');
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
  const offers = mode === 'profiles' && props.boundary?.owner
    ? new Map(props.profiles.map((profile): [string, SwitchOffer] => {
      try {
        return [profile.id, { change: modelDifference(props.boundary, profile, current, false, review) }];
      } catch {
        return [profile.id, { unavailable: true }];
      }
    }))
    : undefined;
  const display = current ? modelRowName(current, aliases) : name;
  const modelButton = (
    <button ref={main} type="button" className="pi-choose-profile" disabled={busy}
      aria-haspopup="listbox" title={display}
      aria-label={'选择模型 · ' + display}
      onClick={() => change('profiles')}
      onKeyDown={event => {
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          change('profiles');
        }
        if (event.key === 'ArrowDown') {
          const next = panel.current?.querySelector<HTMLElement>('.pmp-effort input:enabled, .pmp-flags button:enabled, .pi-advisor-entry:enabled');
          if (next) {
            event.preventDefault();
            next.focus();
          }
        }
      }}>
      <span className="pmp-identity">
        <ModelName name={(followed ? '跟随默认 · ' : '') + name} />
        {current && display !== name && <span className="pmp-service">{display.slice(name.length)}</span>}
      </span>
      <Chevron />
    </button>
  );
  const context = props.context?.showUsage === false ? props.context : undefined;
  return (
    <div
      ref={panel}
      popover="manual"
      className={'pi-model-popover pmp-panel pmp-' + mode}
      role="dialog"
      aria-label={mode === 'advisor' ? '顾问选项' : props.label + '选项'}
      aria-busy={busy || undefined}
      onContextMenu={event => {
        if (mode !== 'quick' && mode !== 'profiles') return;
        const row = (event.target as HTMLElement).closest<HTMLElement>('[data-profile-id]');
        event.preventDefault();
        openTools(row?.dataset.profileId);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) &&
          (mode === 'quick' || mode === 'profiles')) {
          event.preventDefault();
          event.stopPropagation();
          const target = event.target as HTMLElement;
          const descendant = target.getAttribute('aria-activedescendant');
          const row = descendant ? document.getElementById(descendant) : target.closest<HTMLElement>('[data-profile-id]');
          openTools(row?.dataset.profileId);
        }
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        goBack();
      }}
    >
      <div className={'pmp-sheet' + (mode === 'quick' ? ' pmp-quick-sheet' : '')}>
        {mode === 'quick' && <>
          {current && !followed ? (
            <PickerStrength key={current.id} profile={current} choice={mainChoice} disabled={!!locked || !effectiveId}
              commit={choice => void adjust(choice, current)}>{modelButton}</PickerStrength>
          ) : modelButton}
          {current?.unlocking ? <p className="pmp-hint" role="status">正在恢复模型连接。</p>
            : current?.locked && <p className="pmp-hint" role="status">连接不可用，请检查模型设置。</p>}
          {advisor && (
            <button type="button" disabled={busy || disabled} className="pi-advisor-entry pmp-action"
              aria-haspopup="dialog" onClick={() => change('advisor')}>
              <span>顾问</span>
              {reviewName && <small title={reviewName}>{reviewName}</small>}
              <Chevron />
            </button>
          )}
        </>}
        {mode === 'context' && context && <>
          <PickerHeader title="上下文空间" onBack={goBack} onClose={() => close()} />
          <div className="cu-dialog cu-inline">
            <ContextDetails usage={context.usage} fullWindow />
          </div>
          <div className="pmp-actions">
            <button type="button" className="pmp-link" onClick={() => { close(false); context.advanced(); }}>
              压缩设置
            </button>
            <button type="button" className="pmp-outlined" disabled={!canChange || !context.compact}
              onClick={() => {
                if (context.compact) void apply(context.compact, 'context');
              }}>立即压缩</button>
          </div>
        </>}
        {(mode === 'profiles' || mode === 'advisor') && (
          <ModelList
            key={mode}
            onClose={() => close()}
            profiles={props.profiles}
            aliases={aliases}
            hidden={hidden}
            current={preview ? preview.id : current?.id}
            advisor={preview}
            disabled={!canChange}
            follow={preview ? undefined : props.follow}
            offers={offers}
            onPick={(profile, choice, offer) => pick(profile, choice, undefined, offer)}
          />
        )}
        {mode === 'tools' && (
          <div className="pmp-tools-actions" role="group" aria-label="模型操作">
            <button type="button" onClick={action}>模型设置</button>
            {toolProfile && <>
              <button type="button" onClick={() => {
                setAlias(aliases[aliasKey(toolProfile)] || '');
                change('alias');
              }}>设置显示别名</button>
              <button type="button" onClick={async () => {
                try {
                  await navigator.clipboard.writeText(toolProfile.model);
                  setCopied(true);
                } catch {
                  setError('无法复制型号 ID');
                }
              }}>{copied ? '已复制型号 ID' : '复制型号 ID'}</button>
              {copied && <span className="pmp-sr-only" role="status">已复制型号 ID</span>}
            </>}
            {!advisor && props.advisorUnavailable?.manage && (
              <button type="button" onClick={() => { close(false); props.advisorUnavailable?.manage?.(); }}>
                顾问设置
              </button>
            )}
            {context && <button type="button" onClick={() => change('context')}>上下文空间</button>}
          </div>
        )}
        {mode === 'alias' && toolProfile && (
          <form className="pmp-alias-form" onSubmit={event => {
            event.preventDefault();
            try {
              saveAlias(toolProfile, alias);
              goBack();
            } catch {
              setError('无法保存显示别名');
            }
          }}>
            <label>
              模型显示别名
              <input maxLength={60} aria-label="模型显示别名" placeholder="留空使用原型号"
                value={alias} onChange={event => setAlias(event.target.value)} />
            </label>
            <div>
              <button type="button" onClick={goBack}>取消</button>
              <button type="submit" className="pmp-link">保存</button>
            </div>
          </form>
        )}
        {disabled && (mode === 'quick' || mode === 'profiles' || mode === 'advisor') &&
          <p className="pmp-hint" role="status">当前操作结束后可以切换。</p>}
        {error && <p className="pmp-error" role="alert">{error}</p>}
      </div>
      {confirm && <ModelSwitchConfirmation change={confirm} retry={props.reviewCurrent}
        onCancel={() => { setConfirm(undefined); if (props.reviewCurrent) close(); }}
        onConfirm={() => {
          setConfirm(undefined);
          pick(confirm.profile, confirm.choice, confirm);
        }} />}
    </div>
  );
}

export function ModelPicker(props: Props) {
  const { binding, label, profiles, follow } = props;
  const [visible, setVisible] = useState(false);
  const [toolsRequest, setToolsRequest] = useState(0);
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
  const name = profile ? displayName(profile, aliases) : stale ? '型号已变更，请重选' : '选择模型';
  const effort = profile && binding.choice && !thinkingChoices(profile).includes(binding.choice)
    ? '档位已失效'
    : profile ? strength(profile, binding.choice) : '';
  const model = profile ? modelRowName(profile, aliases) : name;
  const prefix = follow?.enabled ? '跟随默认 · ' : '';
  const description = prefix + model;
  const text = description + (effort ? ' · ' + effort : '');
  function close(focus = true) {
    setToolsRequest(0);
    setOpen(false);
    if (focus) btn.current?.focus({ preventScroll: true });
  }
  function showTools() {
    setToolsRequest(count => count + 1);
    if (!open) setOpen(true);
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
        onClick={() => {
          setToolsRequest(0);
          setOpen(!open);
        }}
        onContextMenu={event => {
          event.preventDefault();
          showTools();
        }}
        onKeyDown={event => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          showTools();
        }}
      >
        <span className="pmp-label">
          <span className="pmp-identity">
            <ModelName name={prefix + name} />
            {model !== name && <span className="pmp-service">{model.slice(name.length)}</span>}
          </span>
        </span>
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
          toolsRequest={toolsRequest}
        />
      )}
    </div>
  );
}
