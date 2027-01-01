import type { VoiceActionRequest, VoiceControlsResult, VoiceSignal } from './personal-voice-contract';
import { PersonalVoiceService, VoiceAnswerPending } from './personal-voice-service';

type Surface = 'main' | 'overlay';
type Host = ConstructorParameters<typeof PersonalVoiceService>[0];
type View = {
  visible: () => boolean;
  focused: () => boolean;
  emit: (event: VoiceSignal) => void;
  starting?: () => void;
};
type Subscription = View & { owner: string; observer: string; call?: string };
const valid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{32,50}$/i.test(value);
const stale = () => Error('通话已变化');

/** There is one call. A view registration survives focus changes but not
 * renderer replacement. It gives no authority over a past or future call. */
export class PersonalCallViews {
  readonly service: PersonalVoiceService;
  private ended = 0;
  private readonly views = new Map<Surface, Subscription>();
  constructor(private readonly host: Omit<Host,'emit'|'startAllowed'> & {
    blocked: () => boolean;
    ended?: () => void;
  }, settleMs?: number) {
    this.service = new PersonalVoiceService({
      ...host,
      startAllowed: () => !host.blocked(),
      emit: event => this.publish(event),
    },settleMs);
  }

  // A native minimize can leave document.visibilityState unchanged. Release
  // immediately, then let the renderer register a fresh observer on restore.
  mainWindowVisibility(visible:()=>boolean, notify:(visible:boolean)=>void) {
    let shown=visible();
    return ()=>{
      const next=visible();
      // A view may have registered while its first native show was queued.
      // Never deduplicate a hide that still has a live registration to drop.
      if(shown===next&&(next||!this.views.has('main')))return;
      shown=next;
      if(!shown)this.detach('main');
      notify(shown);
    };
  }

  visible(surface: Surface, owner: string) {
    const view = this.views.get(surface);
    return !!view && view.owner === owner && view.visible();
  }

  private present(view: Subscription) {
    this.service.replay(view.owner,view.observer,event => {
      if (event.type === 'joined') view.call = event.token;
      view.emit(event);
    });
  }

  private publish(event: VoiceSignal) {
    const terminal = event.type === 'state' && (event.mode === 'ended' || event.mode === 'error');
    if (terminal) { this.ended++; this.host.ended?.(); }
    for (const [surface,view] of this.views) {
      if (view.owner !== event.ownerId || !view.visible()) continue;
      if (terminal) {
        if (view.call === event.token) {
          view.call = undefined;
          view.emit(event);
        }
      } else if (view.call !== event.token) {
        // The first state includes all data needed by either subscribing view.
        if (event.type === 'state') this.present(view);
      } else if (event.type !== 'navigate' || surface === 'main' || !this.visible('main', view.owner)) {
        view.emit(event);
      }
    }
  }

  detach(surface: Surface, observer?: string) {
    const view = this.views.get(surface);
    if (!view || (observer !== undefined && observer !== view.observer)) return;
    this.views.delete(surface);
    if (this.service.owns(view.owner) && ![...this.views.values()].some(v=>v.owner===view.owner && v.visible()))
      this.service.unobserved();
  }

  async command(surface: Surface, a: VoiceActionRequest, endpoint: View): Promise<VoiceControlsResult> {
    if (!a || !valid(a.token) || typeof a.ownerId !== 'string') throw stale();
    const view = this.views.get(surface);
    const ended = this.ended;
    if (a.op === 'detach') {
      if (view?.owner === a.ownerId) this.detach(surface,a.token);
      return {};
    }
    if (!endpoint.visible() || !this.host.allowed(a.ownerId)) throw stale();
    if (a.op === 'observe') {
      if (view?.observer === a.token && view.owner === a.ownerId) return {};
      const next = {...endpoint, owner:a.ownerId,observer:a.token};
      this.views.set(surface,next);
      this.present(next);
      return {};
    }
    if (!view || view.owner !== a.ownerId || a.observer !== view.observer || !view.visible()) throw stale();
    if (a.op === 'start' && this.service.owns(a.ownerId)) {
      // Two simultaneous starts join the same stream, without modifying its context.
      this.present(view);
      return {};
    }
    if (a.op !== 'start' && view.call !== a.token) throw stale();
    if (a.op === 'start' || a.op === 'resume' || a.op === 'approval' || a.op === 'manual') {
      if (this.host.blocked()) throw Error('请先结束已有语音输入。');
      // Native activation can arrive just after the click. Recheck the exact
      // same registration after waiting. Focus never determines call ownership.
      if (!endpoint.focused() && a.op === 'start') {
        for (let i=0;i<8 && !endpoint.focused();i++)
          await new Promise<void>(resolve=>setTimeout(resolve,20));
      }
      if (ended!==this.ended || !endpoint.focused() || !endpoint.visible() || this.views.get(surface)!==view ||
          !this.host.allowed(a.ownerId) || this.host.blocked()) throw Error('请在当前窗口重试');
      if (a.op === 'start' && this.service.owns(a.ownerId)) {
        this.present(view);
        return {};
      }
    }
    if (a.op === 'start') endpoint.starting?.();
    try { return await this.service.command(a); }
    catch (error) {
      if (error instanceof VoiceAnswerPending) return {approvalBusy:true};
      throw error;
    }
  }
}
