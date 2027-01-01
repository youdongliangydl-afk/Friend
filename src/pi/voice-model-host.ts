import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { companionModelRoute } from './companion-model';
import type { PiHost } from './host';
import { sessionMode } from './session-thinking';
import type { VoiceInput, VoiceModelEvent, VoiceModelReceipt } from './voice-model';
import type { VoiceIntent, VoiceInterpreter } from './voice-intent';

// The classifier is a separate, user-initiated inference. It never borrows a
// running Agent turn's request id, one-shot grant, session, tools or transcript.
function selection(host: PiHost, id: string, input: VoiceInput) {
  const {surface} = input;
  const apps = surface === 'personal' && !!(input.pending || input.context?.length);
  const session = host.catalog.sessions.get(id);
  if (!session || session.kind !== (surface === 'personal' ? 'assistant' : 'chat') || session.archived || session.privateAssignmentHistory) return;
  const profile = host.config.get().profiles.find(p => session.profileId ? p.id === session.profileId : p.active);
  if (!profile || profile.locked || profile.unlocking || (session.model && session.model !== profile.model) ||
      (session.kind === 'assistant' && !host.companionAllows) ||
      !host.companionModelAllowed(session, profile.id, apps ? ['chat','apps'] : ['chat'])) return;
  const config = sessionMode(host.config.model(profile.id), session.thinkingChoice);
  if (config.model !== profile.model) return;
  // Same restrictions as PiHost.send. Only a live user's submitted text
  // turn qualifies, never editing assistance, scheduled work or delegation.
  if (config.mmx && (input.editing || session.isChild || session.taskId || session.managed ||
      session.projectDiagnosis || session.workMode === 'goal' || session.goal?.status === 'active')) return;
  return { session, config, profile:profile.id, choice:session.thinkingChoice, route:companionModelRoute(config, profile.id) };
}

export function createVoiceModel(host: PiHost, onReceipt?: (receipt: VoiceModelReceipt) => void): VoiceInterpreter {
  return async ({ ownerId, signal, callId: _callId, boundInvitation: _boundInvitation, ...input }) => {
    try {
      if (signal.aborted || !_callId || !ownerId) return;
      const bound = selection(host, ownerId, input);
      if (!bound) return;
      const { config } = bound;
      const timeout = Math.min(25_000, config.timeoutMs ?? 25_000);
      const current = () => {
        if (signal.aborted) return false;
        const now = selection(host, ownerId, input);
        return now?.session === bound.session && now.route === bound.route && now.choice === bound.choice &&
          now.config.mmx?.subject === config.mmx?.subject && now.config.mmx?.dir === config.mmx?.dir;
      };
      const worker = new Worker(host.workerPath, {
        workerData:{ voiceIntent:{ input, config, timeout, requestId:randomUUID() } },
      });
      return await new Promise<VoiceIntent | undefined>(resolve => {
        let settled = false;
        let authorized = false;
        const cancel = () => finish(undefined, true);
        const timer = setTimeout(cancel, timeout);
        function finish(intent?: VoiceIntent, abort = false) {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', cancel);
          clearTimeout(timer);
          if (abort && authorized) {
            // Give the model transport (including the CLI subprocess) its
            // cancellation signal before retiring the worker.
            worker.postMessage('abort');
            const reap = setTimeout(() => void worker.terminate(), 1_000);
            reap.unref();
            worker.once('exit', () => clearTimeout(reap));
          } else void worker.terminate();
          resolve(intent);
        }
        signal.addEventListener('abort', cancel, {once:true});
        worker.once('error', cancel);
        worker.once('exit', cancel);
        worker.on('message', (event: VoiceModelEvent) => {
          if (settled) return;
          try {
            if (event.type === 'authorize' && !authorized && current()) {
              authorized = true;
              worker.postMessage('authorized');
              return;
            }
            if (event.type === 'usage') {
              const { httpStatus, tokens, balance } = event;
              try { host.config.reportAccountUsage?.(bound.profile, httpStatus, tokens, balance); }
              catch { /* Cost reporting must never retry inference. */ }
              return;
            }
            if (event.type !== 'result' || !authorized) return finish();
            try { onReceipt?.(event.receipt); } catch { /* Diagnostic only. */ }
            finish(current() ? event.intent : undefined);
          } catch { finish(); }
        });
        if (signal.aborted) cancel();
      });
    } catch { return; }
  };
}
