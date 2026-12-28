import { useState } from 'react';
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
