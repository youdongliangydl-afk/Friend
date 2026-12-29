import { useEffect, useState } from 'react';
import type { FreefallActivity, FreefallSession } from '../doro-mac-types';

type Scope = Pick<FreefallActivity, 'app'|'phase'|'perceptionOnly'|'taskLabel'|'scopeLabel'|'modelLabel'|
  'perception'|'perceptionRegion'|'expiresAt'|'allowSensitive'|'uncertain'>;

const source = { controls:'结构化控件', region:'局部画面', window:'窗口画面', screen:'屏幕画面' };
export function permissionDeadline(at?: number) {
  return at && Number.isFinite(at)
    ? new Date(at).toLocaleTimeString('zh-CN', { hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false })
    : undefined;
}

export function usePermissionExpired(at?: number) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!at || !Number.isFinite(at) || at <= Date.now()) return;
    const timer = setTimeout(() => refresh(value => value + 1), at - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [at]);
  return at !== undefined && (!Number.isFinite(at) || Date.now() >= at);
}

// Only the host can issue an approval. The renderer also blocks incomplete
// cards so the user can never agree to an undisclosed scope or destination.
export function canViewOnce(request: Scope) {
  return request.phase === 'confirm' && request.perceptionOnly && request.perception === 'region' &&
    !!request.app.trim() && !!request.scopeLabel?.trim() && !!request.modelLabel?.trim() && validFrame(request.perceptionRegion) &&
    !request.uncertain && Number.isFinite(request.expiresAt) && request.expiresAt! > Date.now();
}

function validFrame(frame: Scope['perceptionRegion']): frame is NonNullable<Scope['perceptionRegion']> {
  if (!frame) return false;
  const { x, y, width, height, windowWidth, windowHeight } = frame;
  return [x,y,width,height,windowWidth,windowHeight].every(Number.isFinite) &&
    width > 0 && height > 0 && x >= 0 && y >= 0 && x + width <= windowWidth && y + height <= windowHeight;
}

function regionFrame(frame: Scope['perceptionRegion']) {
  if (!validFrame(frame)) return;
  const { x, y, width, height, windowWidth, windowHeight } = frame;
  const scale = Math.min(174 / windowWidth, 88 / windowHeight);
  return <div className="desktop-region" role="img" aria-label="目标窗口内的蓝框是本次读取范围，仅显示位置示意"
    style={{ width:windowWidth * scale, height:windowHeight * scale }}>
    <i style={{ left:x * scale, top:y * scale, width:width * scale, height:height * scale }}/>
  </div>;
}

export function grantSummary(grant: FreefallSession) {
  return [grant.taskLabel, grant.app, grant.title, grant.actions.join('、')].filter(Boolean).join(' · ');
}

/** Display host projections verbatim. Window names and labels are isolated
 * from each other so that a title cannot change the direction of the scope. */
export function DesktopScope({ activity, id }: { activity:Scope; id?:string }) {
  const { taskLabel, scopeLabel, modelLabel, perception, perceptionOnly, expiresAt, allowSensitive } = activity;
  const until = permissionDeadline(expiresAt);
  const frame = perception === 'region' && regionFrame(activity.perceptionRegion);
  return <dl className="desktop-scope" id={id}>
    {taskLabel && <><dt>任务</dt><dd><bdi>{taskLabel}</bdi></dd></>}
    {(scopeLabel || perception) && <><dt>范围</dt><dd>{perception && source[perception]}
      {scopeLabel && <>{perception && ' · '}<bdi>{scopeLabel}</bdi></>}</dd></>}
    {frame && <><dt>位置示意</dt><dd>{frame}</dd></>}
    {modelLabel && <><dt>去向</dt><dd><bdi>{modelLabel}</bdi></dd></>}
    {until && <><dt>有效期</dt><dd>至 <time>{until}</time>{perceptionOnly && activity.phase === 'confirm' ? ' · 仅此一次' : ' · 仅限本次任务'}</dd></>}
    {!perceptionOnly && allowSensitive && <><dt>敏感场景</dt><dd>允许在本次任务范围内继续操作</dd></>}
  </dl>;
}
