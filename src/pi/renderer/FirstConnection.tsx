import { AccountServices } from './AccountServices';
import { useRef, useState } from 'react';
import type { Action, Profile, Settings } from '../shared';
import { FriendMark } from './FriendMark';
import { ModelEditor, type ModelEditorNotice, type ModelEditorPerform } from './ModelSettings';
import { safeConnectionError } from './model-errors';
import { genericProvider, providerOf } from './profile-labels';
import './first-connection.css';

// Restoring a saved profile happens independently of initial setup, keeping
// local history and drafts available even while a credential is locked.
export function needsFirstConnection(settings: Pick<Settings, 'profiles'|'modelAccounts'>) {
  return settings.profiles.length === 0 && !settings.modelAccounts?.loading && !settings.modelAccounts?.locked;
}

// The connect response carries no profile ID. Match the same fields used by
// the host to identify a duplicate, without retaining the key or extra headers.
type SavedConnection = Pick<Profile, 'model' | 'baseUrl' | 'provider' | 'api'>;

export function hasSavedConnection(settings: Settings, saved: SavedConnection) {
  const address = new URL(saved.baseUrl).href.replace(/\/+$/, '');
  return settings.profiles.some(profile =>
    profile.active && !profile.locked && !profile.unlocking && profile.status === 'passed' &&
    profile.id !== 'environment' && profile.model === saved.model && profile.baseUrl === address &&
    providerOf(profile) === (saved.provider || genericProvider) &&
    (profile.api ?? 'openai-completions') === (saved.api ?? 'openai-completions'),
  );
}

export function FirstConnection(props:{
  settings?:Settings;
  accountDone?:(id:string)=>Promise<void>;
  onDone:(saved?:SavedConnection)=>Promise<void>;
  onSaving?:(saving:boolean)=>void;
}){
  if(props.settings?.modelAccounts)return <AccountServices settings={props.settings} done={props.onDone} accountDone={props.accountDone} saving={props.onSaving}/>;
  return <ManualConnection {...props}/>;
}
function ManualConnection({ onDone, onSaving }: {
  onDone: (saved?: SavedConnection) => Promise<void>;
  onSaving?: (saving: boolean) => void;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<SavedConnection>();
  const [notice, setNotice] = useState<ModelEditorNotice>();

  // A click, Enter and "稍后设置" share one lock, including the snapshot refresh.
  // Skipping (no action) never submits the draft or requests a model list.
  async function perform(action?: Action, complete?: Parameters<ModelEditorPerform>[1]) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNotice(undefined);
    let target = saved;
    const connecting = action?.type === 'model' && action.op === 'connect';
    try {
      if (action) {
        if (connecting) onSaving?.(true);
        const result = await window.friendPi.act(action);
        if (!connecting) {
          complete?.(result);
          return;
        }
        // Discard the editor and its secret as soon as the host confirms the save.
        // Retrying a failed refresh must not send another connection request.
        const { model, baseUrl, provider, api } = action;
        target = { model: model!, baseUrl: baseUrl!, provider, api };
        setSaved(target);
      }
      await onDone(target);
    } catch (error) {
      if (connecting && !target) onSaving?.(false);
      setNotice({ text: target ? '请重新读取默认模型。' : safeConnectionError(error, action), error: true });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <main className="pi-connect">
      <div className="pi-connect-panel">
        <header className="pi-connect-header">
          <h1>连接第一个模型</h1>
          <div className="pi-connect-brand">
            <FriendMark size={30} /> Friend
          </div>
          <p>普通会话和个人助理共用这个默认模型。稍后设置也能查看历史与交付。</p>
        </header>
        {saved ? (
          <div className="pi-connect-saved" aria-busy={busy}>
            {notice ? (
              <>
                <p role="alert">模型已保存，暂时无法进入会话。{notice.text}</p>
                <button type="button" className="pi-button pi-primary" onClick={() => void perform()}>
                  重新进入
                </button>
              </>
            ) : (
              <p role="status">模型已保存，正在进入会话…</p>
            )}
          </div>
        ) : (
          <ModelEditor
            editor={{}}
            firstConnection
            busy={busy}
            notice={notice}
            setNotice={setNotice}
            perform={perform}
            closeModel={() => void perform()}
          />
        )}
      </div>
    </main>
  );
}
