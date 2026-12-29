import { useState } from 'react';
import type { DesktopPreferences } from '../preferences';
import { validQuestionWait } from '../question-policy';
import './experiments-settings.css';

type Props = {
  prefs: DesktopPreferences;
  busy: boolean;
  change: (patch: Partial<DesktopPreferences>) => void;
  onlySuggestions?: boolean;
};

function WaitSeconds({ prefs, busy, change }: Props) {
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  function commit() {
    if (draft === undefined) return;
    const seconds = Number(draft);
    setInvalid(!validQuestionWait(seconds));
    setDraft(undefined);
    if (!busy && validQuestionWait(seconds) && seconds !== prefs.questionWaitSeconds)
      change({ questionWaitSeconds: seconds });
  }
  return (
    <label className="pref-row" data-pref-anchor="等待时间">
      <span>等待时间
        <small>超时后采用推荐项 A，在原问题下标明系统代选。</small>
        {invalid && <small role="alert">请输入 1 至 3600 之间的整数，已保留原设置。</small>}
      </span>
      <span style={{ whiteSpace: 'nowrap' }}>
        <input type="number" min={1} max={3600} step={1} aria-label="等待秒数" style={{ width: '6em' }}
          value={draft ?? prefs.questionWaitSeconds} disabled={busy}
          onChange={e => { setInvalid(false); setDraft(e.currentTarget.value); }}
          onBlur={commit}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              e.stopPropagation();
              setDraft(undefined);
              setInvalid(false);
            }
          }} /> 秒
      </span>
    </label>
  );
}

export function SuggestionSettings({ prefs, busy, change, onlySuggestions }: Props) {
  const automatic = prefs.questionMode === 'auto';
  const toggle = (name: string, hint: string, checked: boolean, update: (value: boolean) => void) => (
    <label className="pref-row" data-pref-anchor={name}>
      <span>{name}<small>{hint}</small></span>
      <input type="checkbox" role="switch" aria-label={name} className="pref-switch"
        checked={checked} disabled={busy} onChange={event => update(event.target.checked)} />
    </label>
  );
  return (
    <>
      <section className="pref-block">
        <h2>建议</h2>
        <div className="pref-block-rows">
          {toggle('下一句建议', '贴近输入框显示，采纳后可继续编辑。', prefs.nextSentence,
            nextSentence => change({ nextSentence }))}
          {toggle('下一步建议卡片', '在答复末尾给出可继续的操作。', prefs.nextStepCard,
            nextStepCard => change({ nextStepCard }))}
        </div>
        <p className="experiment-note">
          {prefs.nextSentence || prefs.nextStepCard
            ? 'Personal 和 Work 每轮最多展示一种建议。当前模型会根据本轮提问和回复文字额外生成一次建议，采纳后由你发送。'
            : '已停止生成建议。需要你决定的问题和授权仍会出现。'}
        </p>
      </section>
      {!onlySuggestions && <section className="pref-block">
        <h2>等待回答</h2>
        <div className="pref-block-rows">
          {toggle('倒计时后自动代答', '仅适用于低风险、有明确推荐项的选择题。', automatic,
            enabled => change({ questionMode: enabled ? 'auto' : 'ask' }))}
          {automatic && <WaitSeconds prefs={prefs} busy={busy} change={change} />}
        </div>
        <p className="experiment-note">发送消息、授权、缺少必要信息或必须由你决定的事项，始终等你回答。</p>
      </section>}
    </>
  );
}
