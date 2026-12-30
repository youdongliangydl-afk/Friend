import { useId } from 'react';
import { mmxNotice, type MmxStatus } from '../mmx-contract';

export function MmxSteps({
  step,
  region,
  setRegion,
  plan,
  setPlan,
  challenge,
  state,
}: {
  step: 'method' | 'prepare' | 'waiting';
  region: 'cn' | 'global';
  setRegion: (v: 'cn' | 'global') => void;
  plan: boolean;
  setPlan: (v: boolean) => void;
  challenge?: string;
  state?: MmxStatus;
}) {
  const id = useId();
  const regionLabel = region === 'cn' ? '国内站' : '国际站';
  const codeLabelId = `${id}-code-label`;

  return (
    <div className="ma-stack">
      {step === 'method' && (
        <>
          <fieldset className="ma-stack">
            <legend>账号地区</legend>
            <div className="ma-line">
              {(['cn', 'global'] as const).map((value) => (
                <label key={value} className="ma-line mmx-choice">
                  <input
                    type="radio"
                    name={`${id}-region`}
                    value={value}
                    checked={region === value}
                    onChange={() => setRegion(value)}
                  />
                  <span>{value === 'cn' ? '国内站' : '国际站'}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="ma-stack">
            <legend>接入方式</legend>
            <label className="ma-line mmx-choice">
              <input
                type="radio"
                name={`${id}-method`}
                value="plan"
                checked={plan}
                onChange={() => setPlan(true)}
              />
              <span className="ma-grow">浏览器授权 · 使用 M Plan 套餐（主动文本对话）</span>
            </label>
            <label className="ma-line mmx-choice">
              <input
                type="radio"
                name={`${id}-method`}
                value="api-key"
                checked={!plan}
                onChange={() => setPlan(false)}
              />
              <span className="ma-grow">使用标准 API Key（按量付费）</span>
            </label>
          </fieldset>
        </>
      )}

      {step === 'prepare' && (
        <>
          <div className="ma-line">
            <span>账号地区</span>
            <span className="ma-tag">{regionLabel}</span>
          </div>
          {plan ? (
            <>
              <p className="ma-warn">
                超出套餐额度后，可能按账号设置扣除积分。
              </p>
            </>
          ) : (
            <p className="ma-note">
              标准 API 按量计费。
            </p>
          )}
        </>
      )}

      {step === 'waiting' && (
        <div className="ma-stack" role="status" aria-atomic="true">
          {challenge ? (
            <>
              <div role="group" aria-labelledby={codeLabelId} className="ma-stack">
                <span id={codeLabelId}>官方设备码</span>
                <code className="mmx-code" dir="ltr">{challenge}</code>
              </div>
              <p>请在 MiniMax 授权页核对设备码。</p>
              <p className="ma-note">
                请勿转发设备码。
              </p>
            </>
          ) : state === undefined ? (
            <p className="ma-note">等待 MiniMax 提供设备码。</p>
          ) : null}
        </div>
      )}

      {state !== undefined && (
        <p className={state === 'ready' ? 'ma-note' : 'ma-warn'} role="status">
          {mmxNotice[state]}
        </p>
      )}
    </div>
  );
}