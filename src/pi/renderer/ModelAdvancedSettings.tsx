import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CompanionView } from '../companion-contract';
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
function binding(profile: Profile | undefined, access?: CompanionView) {
  if (!profile || profile.locked || profile.unlocking || !access) return;
  return access.profiles.find(p => p.id === profile.id);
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
        <p className="pi-settings-hint">测试将向所选模型发送文本。</p>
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
