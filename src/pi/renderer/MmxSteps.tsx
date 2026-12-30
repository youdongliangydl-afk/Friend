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
  const billingNoteId = `${id}-billing`;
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

          <fieldset className="ma-stack" aria-describedby={billingNoteId}>
            <legend>接入方式</legend>
            <label className="ma-line mmx-choice">
              <input
                type="radio"
                name={`${id}-method`}
                value="plan"
                checked={plan}
                onChange={() => setPlan(true)}
              />
              <span className="ma-grow">浏览器授权 · 使用 M Plan 套餐</span>
            </label>
            <label className="ma-line mmx-choice">
              <input
                type="radio"
                name={`${id}-method`}
                value="api-key"
                checked={!plan}
                onChange={() => setPlan(false)}
              />
              <span className="ma-grow">使用标准 API Key</span>
            </label>
            <p id={billingNoteId} className="ma-note">
              {plan?'通过 MiniMax 官方工具登录，仅用于主动文本对话。套餐不可用时不会自动改用标准 API。':'按量付费，费用从开放平台 API 余额扣除，不抵扣 M Plan 额度。'}
            </p>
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
              <p>
                MiniMax 官方工具 <code>mmx-cli</code> 将打开系统浏览器，请在
                {regionLabel}确认授权。本次授权独立进行，不读取其他工具的登录信息。
              </p>
              <p className="ma-note">
                授权后会自动准备候选模型，不逐个发送测试请求，也不更改当前主模型。
              </p>
              <p className="ma-warn">
                M Plan 面向个人主动发起的文本对话。超出套餐额度后，可能按服务商设置使用积分，Friend 不会自动改用标准 API。
              </p>
            </>
          ) : (
            <p className="ma-note">
              已选标准 API Key，不使用 M Plan 浏览器授权，与套餐分开计费。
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
              <p>请在刚刚打开的 MiniMax 官方授权页输入或核对此设备码。关闭页面后，可在这里取消授权。</p>
              <p className="ma-note">
                设备码仅在本次等待期间临时显示，不会保存。请勿转发。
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