import { useEffect, useId, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CompanionView } from '../companion-contract';
import { isCompactionThreshold } from '../compaction-timing';
import { desktopPrefs, type DesktopPreferences } from '../preferences';
import type { Action, Profile, Session, Settings } from '../shared';
import { displayName, modelProvider, providerLabel } from './profile-labels';
import './model-advanced-settings.css';

export type ModelSettingsContext = {
  currentSession?: Session;
  access?: CompanionView;
  reviewAccess?: (id?: string) => void;
};
type Props = ModelSettingsContext & {
  settings: Settings;
  aliases: Record<string, string>;
  busy: boolean;
  searchAnchor?: string;
  searchSerial?: number;
  perform: (action: Action, done?: () => void) => Promise<void>;
};
const advancedAnchors = ['高级设置', '压缩设置', '压缩模型', '自动压缩阈值', '手动压缩', '上下文溢出保护'];

function binding(profile: Profile | undefined, access?: CompanionView) {
  if (!profile || profile.locked || profile.unlocking || !access) return;
  return access.profiles.find(p => p.id === profile.id);
}

export function compressionPermitted(profile: Profile | undefined, access?: CompanionView) {
  const target = binding(profile, access);
  return !!target && !!access?.prefs.modelGrants[target.identity]?.includes('chat');
}

function modelUsage(profile: Profile, prefs: DesktopPreferences, session?: Session, access?: CompanionView) {
  const roles: string[] = [];
  if (profile.id === access?.mainProfileId) roles.push('主对话');
  else if (profile.id === session?.profileId) roles.push('当前对话');
  if (profile.active && !roles.length) roles.push('默认模型');
  if (prefs.advisorEnabled) {
    if (profile.id === session?.advisorProfileId) roles.push('当前顾问');
    else if (profile.id === prefs.advisorProfileId) roles.push('默认顾问');
  }
  if (profile.id === prefs.compressionProfileId)
    roles.push(compressionPermitted(profile, access) ? '上下文压缩' : '压缩待核对');
  return roles.join(' · ') || '暂未使用';
}

function connection(profile: Profile) {
  if (profile.unlocking) return '正在恢复连接';
  if (profile.locked) return '连接不可用';
  if (profile.status === 'failed') return '连接失败';
  return profile.status === 'passed' ? '上次连接成功' : '连接待检查';
}

export function ModelServices({ settings, aliases, currentSession, access, reviewAccess, busy, perform, manage }:
  Props & { manage: (id?: string) => void }) {
  const prefs = desktopPrefs(settings);
  const [check, setCheck] = useState(false);
  if (!settings.profiles.length) return null;
  return (
    <>
      <div className="pref-block-rows model-service-list">
        {settings.profiles.map(profile => (
          <div className="pref-row" key={profile.id}>
            <button type="button" className="model-service-item" onClick={() => manage(profile.id)}
              title={'查看模型详情 · ' + modelProvider(profile)} disabled={busy}>
              <Icon name="smart" size={17} />
              <span>{providerLabel(profile)}
                <small>{displayName(profile, aliases)} · {modelUsage(profile, prefs, currentSession, access)}</small>
              </span>
            </button>
            <span className="model-connection" data-available={profile.status === 'passed' && !profile.locked && !profile.unlocking}
              title={profile.testedAt ? '上次文本连接测试 ' + new Date(profile.testedAt).toLocaleString() : undefined}>
              {connection(profile)}
            </span>
            <button type="button" className="model-access" disabled={busy || !binding(profile, access)}
              onClick={() => reviewAccess?.(profile.id)}>核对权限</button>
          </div>
        ))}
      </div>
      <div className="model-service-actions">
        <button type="button" className="model-access" disabled={busy || !reviewAccess}
          onClick={() => reviewAccess?.()}>管理数据授权</button>
        <button type="button" className="pi-button" aria-expanded={check} disabled={busy}
          onClick={() => setCheck(!check)}>检查连接</button>
      </div>
      {!access && <p className="pi-settings-hint">请先在 Personal 启用个人助理并载入数据授权，再核对模型权限。</p>}
      {check && <div className="pref-block-rows model-service-list">
        <p className="pi-settings-hint">选择要检查的模型。仅发送文本测试请求，不包含对话或附件。</p>
        {settings.profiles.map(profile => (
          <div key={profile.id} className="pref-row">
            <span>{displayName(profile, aliases)} · {modelProvider(profile)}<small>{connection(profile)}</small></span>
            <button type="button" className="pi-button" disabled={busy || profile.unlocking}
              onClick={() => void perform({ type: 'model', op: 'test', profileId: profile.id })}>测试连接</button>
          </div>
        ))}
      </div>}
    </>
  );
}

function ThresholdEditor({ threshold, busy, save }: {
  threshold: number; busy: boolean; save: (percent: number) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const [typing, setTyping] = useState(false);
  const value = Number(draft ?? threshold);
  const valid = isCompactionThreshold(value);
  function commit() {
    if (draft === undefined || busy || !valid) return;
    setDraft(undefined);
    if (value !== threshold) save(value);
  }
  useEffect(() => {
    if (!typing || busy || !valid || draft === undefined) return;
    const timer = window.setTimeout(commit, 500);
    return () => window.clearTimeout(timer);
  }, [typing, busy, valid, draft, threshold]);
  return (
    <div className="pref-row model-threshold">
      <input type="range" min={1} max={100} step={1} value={valid ? value : threshold} disabled={busy}
        aria-label="自动压缩阈值滑杆" aria-valuetext={(valid ? value : threshold) + '%'}
        onChange={e => { setTyping(false); setDraft(e.target.value); }} onPointerUp={commit} onKeyUp={commit} onBlur={commit} />
      <label>
        <input type="number" min={1} max={100} step={1} value={draft ?? threshold} disabled={busy}
          aria-label="自动压缩阈值百分比" aria-invalid={!valid} onChange={e => { setTyping(true); setDraft(e.target.value); }}
          onBlur={e => {
            if (!(e.relatedTarget instanceof Element && e.relatedTarget.closest('.model-segments, .model-threshold'))) commit();
          }} onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); commit(); }
            if (e.key === 'Escape' && draft !== undefined) {
              e.preventDefault();
              e.stopPropagation();
              setDraft(undefined);
            }
          }} /> %
      </label>
      {!valid && <small role="alert">请输入 1 至 100 的整数。当前仍为 {threshold}%。</small>}
    </div>
  );
}

export function ModelAdvancedSettings({
  settings, currentSession: session, access, reviewAccess, busy, searchAnchor, searchSerial, perform,
}: Props) {
  const { compactionThreshold: threshold, compressionProfileId: selected } = desktopPrefs(settings);
  const [advanced, setAdvanced] = useState(advancedAnchors.includes(searchAnchor ?? ''));
  const [pending, setPending] = useState<{ id: string; identity?: string }>();
  const [confirm, setConfirm] = useState<string>();
  const [submitted, setSubmitted] = useState<string>();
  const [custom, setCustom] = useState(threshold === 'auto' ? 80 : threshold);
  const sectionId = useId();
  useEffect(() => {
    if (advancedAnchors.includes(searchAnchor ?? '')) setAdvanced(true);
  }, [searchAnchor, searchSerial]);
  const profile = (id: string) => settings.profiles.find(p => p.id === id);
  const target = pending && profile(pending.id);
  const allowed = compressionPermitted(target, access) && binding(target, access)?.identity === pending?.identity;
  const configured = profile(selected);
  const available = compressionPermitted(configured, access);
  const summary = available && !session?.projectDiagnosis ? binding(configured, access)?.label : undefined;
  const destination = summary ?? (session?.model || '当前主模型');
  const idle = !!session && !session.archived && !session.quota &&
    !['starting', 'running', 'waiting'].includes(session.status);
  const confirmation = JSON.stringify([session?.id, session?.profileId, selected, destination]);
  const save = (patch: Partial<DesktopPreferences>, done?: () => void) =>
    void perform({ type: 'settings', patch: { desktop: patch } }, done);

  return (
    <section className="model-advanced" data-pref-anchor="高级设置">
      <button type="button" className="model-disclosure" aria-controls={sectionId} aria-expanded={advanced}
        onClick={() => setAdvanced(!advanced)}>
        <span aria-hidden="true" className={'pi-model-chevron' + (advanced ? ' is-expanded' : '')} />
        高级设置
      </button>
      {advanced && <div id={sectionId} className="pref-block-rows" data-pref-anchor="压缩设置">
        <label className="pref-row" data-pref-anchor="压缩模型">
          <span>压缩模型
            {selected && !available && <small>当前选择不可用或未获授权，暂时跟随主模型。</small>}
          </span>
          <select value={pending?.id ?? selected} disabled={busy} aria-label="压缩模型" onChange={event => {
            const id = event.target.value;
            setConfirm(undefined);
            setPending(id && id !== selected ? { id, identity: binding(profile(id), access)?.identity } : undefined);
            if (!id && selected) save({ compressionProfileId: '' });
          }}>
            <option value="">跟随主模型</option>
            {selected && !configured && <option value={selected} disabled>已选模型缺失</option>}
            {settings.profiles.map(p => (
              <option key={p.id} value={p.id} disabled={p.locked || p.unlocking}>{p.model} · {modelProvider(p)}</option>
            ))}
          </select>
        </label>
        {pending && <div className="model-review" role="group" aria-label="更换压缩模型">
          <p>待压缩的对话将交给 {binding(target, access)?.label ?? target?.model ?? '所选服务'} 处理，仅限已授权资料。服务不可用时回退到主模型。</p>
          {!allowed && <p role="alert">请先核对该服务的「对话与附件」授权，再重新选择。</p>}
          <div>
            <button type="button" className="pi-button" disabled={busy} onClick={() => setPending(undefined)}>取消</button>
            <button type="button" className="pi-button" disabled={busy || !binding(target, access)}
              onClick={() => reviewAccess?.(pending.id)}>核对授权</button>
            <button type="button" className="pi-button pi-primary" disabled={busy || !allowed}
              onClick={() => save({ compressionProfileId: pending.id }, () => setPending(undefined))}>确认更换</button>
          </div>
        </div>}
        <div className="pref-row" data-pref-anchor="自动压缩阈值">
          <span>自动压缩阈值
            <small>{threshold === 'auto' ? '由系统自动判断时机。' : '窗口占用达到指定比例时压缩，可能减少保留的近期原文。'}</small>
          </span>
          <div className="model-segments" role="group" aria-label="自动压缩阈值">
            <button type="button" aria-pressed={threshold === 'auto'} disabled={busy}
              onClick={() => { if (threshold !== 'auto') save({ compactionThreshold: 'auto' }); }}>Auto</button>
            <button type="button" aria-pressed={threshold !== 'auto'} disabled={busy}
              onClick={() => { if (threshold === 'auto') save({ compactionThreshold: custom }); }}>自定义</button>
          </div>
        </div>
        {threshold !== 'auto' && <ThresholdEditor threshold={threshold} busy={busy}
          save={percent => { setCustom(percent); save({ compactionThreshold: percent }); }} />}
        <div className="pref-row" data-pref-anchor="上下文溢出保护">
          <span>上下文溢出保护<small>始终开启。为回复预留空间时，可能早于自定义阈值压缩。</small></span>
          <button type="button" className="pi-button" disabled={busy || !idle || !!pending} data-pref-anchor="手动压缩"
            title={idle ? '压缩当前对话' : '请先打开空闲的对话'} onClick={() => setConfirm(confirmation)}>手动压缩</button>
        </div>
        {session && confirm === confirmation && <div className="model-review" role="group" aria-label="压缩当前对话">
          <p>压缩「{session.title}」？待压缩的对话将交给 {destination} 处理，仅限已授权资料。
            {summary && '服务不可用时回退到主模型。'}原始记录会保留。</p>
          <div>
            <button type="button" className="pi-button" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
            <button type="button" className="pi-button pi-primary" disabled={busy || !idle}
              onClick={() => void perform({ type: 'compact', id: session.id }, () => {
                setSubmitted(session.id);
                setConfirm(undefined);
              })}>确认压缩</button>
          </div>
        </div>}
        {session && submitted === session.id && <p className="pi-settings-hint" role="status">
          {session.error || (idle ? '已提交压缩请求，请在当前对话中核对结果。' : '正在压缩当前对话…')}
        </p>}
      </div>}
    </section>
  );
}
