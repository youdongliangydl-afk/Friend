import { useState } from 'react';
import type { WorkExecutionLink } from '../personal-board-contract';
import type { BoardEntry } from './personal-board-model';
import type { PersonalDecisionFeed } from './personal-decision-feed';
import ProjectCandidateDialog from './ProjectCandidateDialog';
import { ProjectCandidateProgress } from './ProjectCandidateProgress';

// Only the explicit progress button requests inspection. Re-read this exact
// receipt after a write or an uncertain write, without starting another run.
export function PersonalCandidateActions({ sessionId, messageId }: { sessionId: string; messageId: string }) {
  const [path, setPath] = useState<string>();
  const [writes, setWrites] = useState(0);
  return (
    <>
      <ProjectCandidateProgress sessionId={sessionId} messageId={messageId} writes={writes} open={setPath} />
      {path && <ProjectCandidateDialog sessionId={sessionId} messageId={messageId} path={path}
        onClose={changed => {
          setPath(undefined);
          if (changed) setWrites(n => n + 1);
        }} />}
    </>
  );
}

type Props = {
  ownerId: string;
  decisionFeed: PersonalDecisionFeed;
  onNewMatter: () => void;
  onMainChat: () => void;
  onOpenWork: (link: WorkExecutionLink, from: Omit<BoardEntry, 'request'>, current: () => boolean) => Promise<void>;
  onOpenSource?: (sessionId: string, workspace: string) => void;
  onOpenReport?: (id: string, itemId: string, title: string, version?: number) => void;
  /** A task reference or report to open; each request number is consumed once. */
  entry?: BoardEntry;
};

// Older shells can restore a saved board entry. Never follow its execution,
// source or snapshot link on mount. All current navigation lives in MatterRail.
export function PersonalTaskBoard({ onMainChat }: Props) {
  return <section className="pi-board" aria-label="我的事项">
    <h2 className="pi-board-view-title">我的事项</h2>
    <p>回到主对话，在助理工作台查看进展和结果。</p>
    <div className="pi-board-toolbar">
      <button type="button" className="pi-button pi-primary" onClick={onMainChat}>返回主对话</button>
    </div>
  </section>;
}
