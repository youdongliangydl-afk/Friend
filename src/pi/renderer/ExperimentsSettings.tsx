import type { DesktopPreferences } from '../preferences';
import type { Profile } from '../shared';
import './experiments-settings.css';

type Props = {
  prefs: DesktopPreferences;
  profiles: Profile[];
  busy: boolean;
  change: (patch: Partial<DesktopPreferences>) => void;
};

export function ExperimentsSettings({ prefs, busy, change }: Props) {
  return (
    <>
      <section className="pref-block">
        <h2>Agent 执行设置</h2>
        <div className="pref-block-rows">
          <label className="pref-row" data-pref-anchor="生成式 UI">
            <span>
              生成式 UI
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label="生成式 UI"
              className="pref-switch"
              checked={prefs.generativeUI}
              disabled={busy}
              onChange={(event) => change({ generativeUI: event.target.checked })}
            />
          </label>
        </div>
      </section>
      <section className="pref-block">
        <h2>助理协作</h2>
        <p className="experiment-note">
          关闭后将暂停助理协作和定时任务。
        </p>
        <div className="pref-block-rows">
          <label className="pref-row" data-pref-anchor="启用助理协作">
            <span>启用助理协作</span>
            <input
              type="checkbox"
              role="switch"
              aria-label="启用助理协作"
              className="pref-switch"
              checked={prefs.assistantEnabled}
              disabled={busy}
              onChange={(event) => change({ assistantEnabled: event.target.checked })}
            />
          </label>
        </div>
      </section>
    </>
  );
}
