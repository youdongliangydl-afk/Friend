import type { DesktopPreferences } from '../preferences';
import type { Profile } from '../shared';
import { SettingsProfileSelect } from './AdvisorSettings';
import './experiments-settings.css';

type Props = {
  prefs: DesktopPreferences;
  profiles: Profile[];
  busy: boolean;
  change: (patch: Partial<DesktopPreferences>) => void;
};

export function ExperimentsSettings({ prefs, profiles, busy, change }: Props) {
  return (
    <>
      <section className="pref-block">
        <h2>Agent 执行设置</h2>
        <div className="pref-block-rows">
          <SettingsProfileSelect
            label="压缩模型"
            hint="Auto 沿用对话模型。选择其他模型时，待压缩的对话内容会发送给该服务。无法使用时回退到对话模型。"
            empty="Auto"
            beta
            profiles={profiles}
            value={prefs.compressionProfileId}
            busy={busy}
            change={(compressionProfileId) => change({ compressionProfileId })}
          />
          <div className="pref-row" data-pref-anchor="提前自动压缩">
            <div className="compression-explainer">
              <label htmlFor="early-compression">提前自动压缩</label>
              <p>长对话会更早压缩，为新消息留出空间，保留的近期原文会减少。</p>
              <details>
                <summary>触发阈值与生效范围</summary>
                至少预留约 25% 的上下文窗口，最晚约在占用 75% 时自动压缩。
                手动压缩也会减少保留的原文。只影响新建或重新连接的会话。
              </details>
            </div>
            <input
              type="checkbox"
              role="switch"
              id="early-compression"
              aria-label="提前自动压缩"
              className="pref-switch"
              checked={prefs.earlyAutoCompaction}
              disabled={busy}
              onChange={(event) => change({ earlyAutoCompaction: event.target.checked })}
            />
          </div>
          <label className="pref-row" data-pref-anchor="生成式 UI">
            <span>
              生成式 UI
              <small>
                在回复里直接操作图表、调节参数和播放动态演示。关闭后从下一轮起使用文本和常规文件，历史结果保留。
              </small>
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
          关闭后隐藏助理，保留会话和资料。助理的后台协作和定时任务暂停，普通会话照常运行。重新开启后，已错过的计划不会自动补跑。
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
