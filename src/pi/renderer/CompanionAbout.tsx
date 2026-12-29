import { useEffect, useState, type FormEvent } from 'react';
import type { CompanionProps } from '../companion-contract';
import { Icon } from '../../renderer/Icons';
import { changeRule, FocusRules } from './FocusRules';
import { MemorySettings } from './MemorySettings';

function ProfileSettings({ prefs, run }: { prefs: CompanionProps['view']['prefs']; run: CompanionProps['run'] }) {
  const [name, setName] = useState(prefs.name);
  const [role, setRole] = useState(prefs.role);
  const [recentGoal, setRecentGoal] = useState(prefs.recentGoal ?? '');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    setName(prefs.name);
    setRole(prefs.role);
    setRecentGoal(prefs.recentGoal ?? '');
  }, [prefs.name, prefs.role, prefs.recentGoal]);

  const dirty = name.trim() !== prefs.name || role.trim() !== prefs.role || recentGoal.trim() !== (prefs.recentGoal ?? '');
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setNotice(undefined);
    try {
      await run({ op: 'update', patch: { name: name.trim(), role: role.trim(), recentGoal: recentGoal.trim() } });
      setNotice({ text: '个人资料已保存' });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : '保存失败，请重试', error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="memory-group">
      <h3>基本信息</h3>
      <details className="memory-profile-settings">
        <summary>
          <span className="memory-profile-icon"><Icon name="single" size={20} /></span>
          <span><strong>称呼</strong><small>你希望 Friend 怎么称呼你</small></span>
          <span>{prefs.name || '未设置'} <Icon name="compose" size={16} /></span>
        </summary>
        <form className="memory-form" onSubmit={(event) => void save(event)}>
          <div className="memory-form-fields">
            <label>称呼<input value={name} maxLength={160} disabled={busy}
              onChange={(event) => setName(event.target.value)} /></label>
            <label>工作或身份<input value={role} maxLength={320} disabled={busy}
              onChange={(event) => setRole(event.target.value)} /></label>
          </div>
          <label>近期目标<input value={recentGoal} maxLength={1024} disabled={busy}
            onChange={(event) => setRecentGoal(event.target.value)} /></label>
          <div className="memory-buttons memory-align-end">
            {notice && <span className={notice.error ? 'memory-danger' : 'memory-hint'}
              role={notice.error ? 'alert' : 'status'}>{notice.text}</span>}
            <button type="submit" className="pi-button" disabled={busy || !dirty}>保存个人资料</button>
          </div>
        </form>
      </details>
    </section>
  );
}

export function CompanionAbout({ view, run, onChat }: CompanionProps) {
  async function setExcluded(topic: string, excluded: boolean) {
    const before = view.prefs.exclude.find(value => value.toLowerCase() === topic.toLowerCase());
    await run({ op: 'update', patch: changeRule(view.prefs, 'exclude', before ?? '', excluded ? topic : undefined) });
  }

  return <MemorySettings excluded={view.prefs.exclude} setExcluded={setExcluded} onChat={onChat}
    preferences={<FocusRules view={view} run={run} />}
    profile={<ProfileSettings prefs={view.prefs} run={run} />} />;
}
