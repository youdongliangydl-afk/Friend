import { useEffect, useState, type FormEvent } from 'react';
import type { Settings } from '../shared';
import { MemorySettings } from './MemorySettings';
import './personalization.css';

export function Personalization({ settings, act }: { settings: Settings; act: typeof window.friendPi.act }) {
  const savedInstructions = settings.personalization?.instructions ?? '';
  const savedAbout = settings.personalization?.about ?? '';
  const [instructions, setInstructions] = useState(savedInstructions);
  const [about, setAbout] = useState(savedAbout);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();

  useEffect(() => {
    setInstructions(savedInstructions);
    setAbout(savedAbout);
  }, [savedInstructions, savedAbout]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      await act({ type: 'settings', patch: { personalization: { instructions, about } } });
      setNotice({ text: '已保存' });
    } catch (error) {
      setNotice({
        text:
          error instanceof Error
            ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
            : '保存失败，请重试',
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="personalization" onSubmit={save}>
        <p className="personalization-intro">
          这些内容应用于此设备的所有 Pi 会话、助理和子任务，并提交给当前模型。请勿填写密码等敏感信息。
        </p>
        <label className="personalization-field" data-pref-anchor="自定义指令">
          <span>自定义指令</span>
          <small>告诉 Pi 你希望它如何回应。</small>
          <textarea
            value={instructions}
            maxLength={4000}
            disabled={busy}
            onChange={(e) => {
              setInstructions(e.target.value);
              setNotice(undefined);
            }}
            placeholder="例如：回答时先给出结论"
          />
          <small className="personalization-count">{instructions.length} / 4000</small>
        </label>
        <label className="personalization-field" data-pref-anchor="关于你">
          <span>关于你</span>
          <small>分享有助于 Pi 理解你的背景和偏好。</small>
          <textarea
            value={about}
            maxLength={4000}
            disabled={busy}
            onChange={(e) => {
              setAbout(e.target.value);
              setNotice(undefined);
            }}
            placeholder="例如：我的工作背景和常用语言"
          />
          <small className="personalization-count">{about.length} / 4000</small>
        </label>
        <div className="personalization-actions">
          <button
            className="pi-button pi-primary"
            type="submit"
            disabled={busy || (instructions === savedInstructions && about === savedAbout)}
          >
            {busy ? '保存中…' : '保存'}
          </button>
          {notice && (
            <span role="status" className={notice.error ? 'personalization-error' : ''}>
              {notice.text}
            </span>
          )}
        </div>
      </form>
      <MemorySettings />
    </>
  );
}
