import { useEffect, useState } from 'react';
import type { CompanionView } from '../companion-contract';
import type { Session } from '../shared';
import { materialRecipient, type RecipientSettings } from './personal-recipient';

import { personalFeeNotice } from './personal-fee';
import './PersonalConsent.css';
export { personalFeeNotice } from './personal-fee';

type AccessProps = {
  view: CompanionView;
  settings: RecipientSettings;
  review?: { title: string; missing: string };
  chatRequest?: string;
  selecting?: boolean;
  pick?: () => void;
  manage: () => void;
  keep: () => void;
};

export function PersonalAccessRequest({ view, settings, review, chatRequest, selecting, pick, manage, keep }: AccessProps) {
  const [closed, close] = useState(false);
  const profile = view.profiles.find(p => view.mainProfileId ? p.id === view.mainProfileId : p.active);
  const recipient = materialRecipient(profile, settings);
  if (closed || selecting || !recipient || !profile) return null;
  const chat = !!chatRequest || view.prefs.modelGrants[profile.identity]?.includes('chat');
  if (chat && !review) return null;
  return <section className="pa-reply pa-consent" aria-label="核对资料范围">
    <strong>{review ? review.title : '本轮对话与附件未授权'}</strong>
    <dl>
      <dt>接收方</dt><dd>{recipient}</dd>
      {review && <><dt>未授权</dt><dd>{review.missing}</dd></>}
    </dl>
    <div className="pa-answer-options">
      {review && pick && chat && <button type="button" onClick={() => { close(true); pick(); }}>核对本次资料</button>}
      <button type="button" onClick={() => { close(true); keep(); }}>{chat ? '先用现有资料' : '保留草稿'}</button>
      <button type="button" onClick={manage}>查看模型授权</button>
    </div>
  </section>;
}

export function PersonalFeeRequest({ session, settings }: { session: Session; settings: RecipientSettings }) {
  const [closed, close] = useState(false);
  const until = session.personalQuotaUntil;
  useEffect(() => {
    if (!until) return;
    const timer = window.setTimeout(() => close(true), Math.max(0, until - Date.now()));
    return () => window.clearTimeout(timer);
  }, [until]);
  const notice = personalFeeNotice(session, settings);
  if (!notice || closed) return null;
  const { provider, reason, options } = notice;
  return <section className="pa-reply pa-consent" aria-label="核对额外费用">
    <strong>{provider} · {reason}</strong>
    <div className="pa-answer-options">
      <button type="button" onClick={() => close(true)}>先停在这里</button>
      <details>
        <summary>核对付费选项</summary>
        {options.length ? <dl>
          <dt>收费方</dt><dd>{options.map((option, index) =>
            <div key={index}>{option.service} · {option.label}</div>)}</dd>
          <dt>发送范围</dt><dd>当前对话、随附引用和附件、已授权资料</dd>
          <dt>费用</dt><dd>金额、费率和上限未知</dd>
        </dl> : <p>暂无可用的按量付费账号</p>}
      </details>
    </div>
  </section>;
}
