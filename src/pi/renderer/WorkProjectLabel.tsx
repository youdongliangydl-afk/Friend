import { useEffect, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Session } from '../shared';
import { loadOrganization, projectName, projectPathHints } from './sidebar-organization';
import { newChatWorkspace } from './sidebar-row';

function useProjectNames() {
  const [organization, setOrganization] = useState(() => loadOrganization().state);
  useEffect(() => {
    const refresh = () => setOrganization(loadOrganization().state);
    window.addEventListener('friend:project-names', refresh);
    return () => window.removeEventListener('friend:project-names', refresh);
  }, []);
  return organization;
}

export function WorkProjectLabel({ session, registered }: { session: Session; registered?: string }) {
  const organization = useProjectNames();
  const name = session.temporary ? '临时会话' : (!organization.projectNames[session.workspace] && registered) || projectName(organization, session.workspace);
  return <span className="work-project-name" title={session.temporary ? name : session.workspace}>{name}</span>;
}

type PickerProps = {
  session: Session;
  sessions: Session[];
  change: (session: Session, target: string | null) => Promise<void>;
  browse: (session: Session) => void;
};

/** The project chooser reuses the host-checked project switch on the original
 * empty chat, retaining the draft. No session is created on a selection change. */
export function StartProjectPicker({ session, sessions, change, browse }: PickerProps) {
  const [busy, setBusy] = useState(false);
  const organization = useProjectNames();
  const paths = new Set<string>();
  for (const item of sessions) {
    const path = newChatWorkspace(item);
    if (path) paths.add(path);
  }
  if (!session.temporary) paths.add(session.workspace);
  const hints = projectPathHints(organization, [...paths]);
  return (
    <label className="pi-start-project">
      <Icon name="folder" size={18} />
      <select aria-label="所属项目" title={session.temporary ? '临时会话' : session.workspace}
        disabled={busy} value={session.temporary ? '' : session.workspace}
        onChange={event => {
          if (busy) return;
          const path = event.currentTarget.value;
          if (path === 'browse') { browse(session); return; }
          if (path && !paths.has(path)) return;
          setBusy(true);
          // The shared switch path reports the host's exact failure in the shell.
          void change(session, path || null).catch(() => {}).finally(() => setBusy(false));
        }}>
        {[...paths].map(path => (
          <option key={path} value={path}>
            {[projectName(organization, path), hints.get(path)].filter(Boolean).join(' · ')}
          </option>
        ))}
        <option value="">临时会话</option>
        <option value="browse">选择其他项目…</option>
      </select>
    </label>
  );
}
