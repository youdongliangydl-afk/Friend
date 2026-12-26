// Offline readback of the same SQLite transaction observed by the desktop probe.
// No test-specific IPC, authorization bypass or direct mutation of review state.
import assert from 'node:assert/strict';

const core = ['pi_review_steps', 'pi_review_attempts', 'pi_review_accounts'];

export function readReviewLedger(db, tables) {
  if (!core.some((table) => tables.includes(table))) return;
  assert.ok(
    core.every((table) => tables.includes(table)),
    '核验检查点表不完整',
  );
  const rows = (sql) =>
    db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  const steps = rows(
    'SELECT step_id,owner,delegation_id,task_id,run_id,session_id,authority,wake_id,grant_kind,input_version,scope,total,finished,state,reason,batch_digest,updated,epoch,request_id,terminal,step_auto FROM pi_review_steps ORDER BY rowid',
  );
  const attempts = rows(
    'SELECT attempt_id,step_id,request_id,epoch,kind,phase,created,updated FROM pi_review_attempts ORDER BY rowid',
  );
  const accounts = rows('SELECT owner,delegation_id,auto_used,deadline FROM pi_review_accounts ORDER BY rowid');
  const bindings = tables.includes('pi_review_usage_bindings')
    ? rows(
        'SELECT sid,request_id,owner,delegation_id,role,task_id,run_id,attempt_id FROM pi_review_usage_bindings ORDER BY rowid',
      )
    : undefined;
  const usage = tables.includes('pi_review_usage')
    ? rows(
        'SELECT sid,request_id,operation_id,revision,stream_id,sequence,source,transport_retry,started_at,elapsed_ms,http_status,tokens FROM pi_review_usage ORDER BY rowid',
      )
    : undefined;
  return { steps, attempts, accounts, bindings, usage };
}

export async function observeReviewPanel(page, button, screen, label) {
  const control = button('查看任务详情：普通报表核验');
  await control.click();
  try {
    const detail = page.locator('details[data-review-progress]');
    await detail.waitFor({ state: 'visible', timeout: 4000 });
    await detail.locator(':scope > summary').click();
    await detail.locator('[data-review-requests]').waitFor({ state: 'visible' });
    const result = await detail.evaluate((node) => {
      const fields = [
        'finished',
        'total',
        'auto-used',
        'auto-limit',
        'deadline',
        'requests',
        'transport-retries',
        'known-tokens',
        'missing-usage',
        'elapsed-ms',
      ];
      const result = { state: node.getAttribute('data-review-progress') };
      for (const field of fields) {
        const attr = 'data-review-' + field;
        const el = node.querySelector('[' + attr + ']');
        if (el) result[field.replace(/-(.)/g, (_, c) => c.toUpperCase())] = Number(el.getAttribute(attr));
      }
      return result;
    });
    await screen(label + '-progress');
    return result;
  } finally {
    const back = button('返回任务面板');
    if (await back.isVisible()) await back.click();
    else await page.keyboard.press('Escape');
  }
}

function observedUsage(ledger, owner, delegationId) {
  if (!ledger?.bindings || !ledger.usage) return;
  const bound = ledger.bindings.filter((r) => r.owner === owner && r.delegation_id === delegationId);
  const lines = ledger.usage.filter((r) => bound.some((b) => b.sid === r.sid && b.request_id === r.request_id));
  return {
    requests: lines.length,
    transportRetries: lines.filter((r) => r.transport_retry === 1).length,
    knownTokens: lines.reduce((n, r) => n + (r.tokens ?? 0), 0),
    missingUsage: lines.filter((r) => r.tokens === null).length,
    elapsedMs: lines.reduce((n, r) => n + (r.elapsed_ms ?? 0), 0),
  };
}

export function verifyReviewLedger({
  key,
  owner,
  snapshots,
  evidence,
  http,
  control,
  success,
  recovery,
  required,
  tag,
}) {
  const at = (label) => snapshots[label]?.profile.ledger;
  const cut = at('02-crashed'),
    one = at('03-restart'),
    two = at('04-restart');
  if (!cut && !one && !two && !required) return;
  if (!cut || !one || !two) {
    tag(false, '核验检查点跨重启缺失');
    return;
  }
  if (control) {
    tag(
      [cut, one, two].every((s) => !s.steps.length && !s.attempts.length),
      '非普通核验进入了只读续核范围',
    );
    return;
  }
  const { taskId, sessionId, runId, delegationId } = evidence;
  const original =
    snapshots['00-first-inspect']?.profile.assignments[0] ?? snapshots['02-crashed'].profile.assignments[0];
  const account = (ledger) => ledger.accounts.find((row) => row.owner === owner && row.delegation_id === delegationId);
  const records = (ledger) =>
    ledger.steps.filter(
      (s) =>
        s.owner === owner &&
        s.task_id === taskId &&
        s.run_id === runId &&
        s.session_id === sessionId &&
        s.delegation_id === delegationId &&
        s.authority === original.authority,
    );
  const latest = (ledger) => records(ledger).at(-1);
  if (![cut, one, two].every((ledger) => account(ledger) && latest(ledger))) {
    tag(false, '未找到当前授权下原委托、运行及额度记录');
    return;
  }
  const step = latest(cut);
  if (key === 'B05.revoke' || key === 'B05.takeover')
    tag(['invalid', 'ended'].includes(step.state), '撤权或接管已生效，但强杀前仍保留旧核验领取');
  const phase = { 'B01.reserve': 'reserved', 'B01.admit': 'admitted', 'B01.ipc': 'dispatching' }[key];
  const before = cut.attempts.find((a) => a.request_id === step.request_id);
  const after = one.attempts.find((a) => a.request_id === step.request_id);
  if (phase) {
    tag(
      before?.phase === phase && before?.kind === 'manual' && before?.request_id === evidence.barrier.requestId,
      '中断点未绑定当前领取与发送阶段',
    );
    tag(
      before?.attempt_id && before.attempt_id === after?.attempt_id && before.created === after.created,
      '重启更换或丢失已占用尝试',
    );
    if (phase !== 'dispatching') {
      const posted = snapshots['03-restart'].profile.handoffs.filter(
        (h) => h.sid === owner && h.request_id === step.request_id,
      );
      tag(
        posted.length === 1 && posted[0].phase === 'received' && !!posted[0].entry_id,
        '可证明未投递的原编号没有完成收件',
      );
      tag(after && after.epoch !== before?.epoch && after.phase === 'settled', '重启没有按原尝试重新绑定并结清');
    } else tag(!['settled', 'received'].includes(after?.phase), '发送结果不明被视作已收件');
  }
  if (key === 'B01.allow')
    tag(
      step.state === 'waiting' && step.grant_kind === 'manual' && !step.request_id,
      '许可提交后还未领取的检查点不完整',
    );
  if (key.startsWith('B01.')) {
    tag(account(cut).auto_used === account(one).auto_used, '未发送的原尝试重复扣次');
    tag(one.attempts.length === cut.attempts.length + Number(key === 'B01.allow'), '未发送的原尝试被重复领取');
  }
  if (['B03.partial', 'B03.inspect', 'B03.auto', 'B03.firstInspect'].includes(key)) {
    tag(before?.phase === 'received', '强杀前未记录本次输入收件');
    tag(account(one).auto_used === account(cut).auto_used + 1, '已收件中断未准确增加一次自动续核');
    tag(
      one.attempts.filter((a) => a.step_id === step.step_id && a.kind === 'auto').length === 1,
      '受限续核不是本步唯一自动尝试',
    );
  }
  if (key === 'B06.inflight') tag(before?.kind === 'auto' && before.phase === 'received', '未在已占用自动尝试中中断');
  if (key.startsWith('B06.')) tag(account(cut).auto_used === 1 && account(two).auto_used === 1, '同一步自动额度未锁定');
  if (!recovery) tag(one.attempts.length === cut.attempts.length, '阻断或已有裁决的任务被重新领取');
  const cutoff = account(cut).deadline ?? account(one).deadline;
  if (cutoff != null) {
    tag(account(one).deadline === cutoff && account(two).deadline === cutoff, '重启延长或重置了截止时间');
    const exit = evidence.timeline.find((event) => event.event === 'exit')?.at;
    const launched =
      evidence.launches.length && evidence.timeline.find((event) => event.boot === 1 && event.event === 'launch')?.at;
    tag(cutoff > exit && cutoff <= launched + 30 * 60 * 1000 + 3000, '绝对截止时间不在首次中断窗口');
  } else if (account(two).auto_used) tag(false, '已扣自动额度但未保存绝对截止');
  for (const [label, ledger] of [
    ['02-crashed', cut],
    ['03-restart', one],
    ['04-restart', two],
  ]) {
    const rights = account(ledger),
      steps = records(ledger),
      current = latest(ledger);
    const attempts = ledger.attempts.filter((a) => steps.some((s) => s.step_id === a.step_id));
    tag(
      steps.length === ledger.steps.length && attempts.length === ledger.attempts.length,
      label + ' 出现无关执行记录',
    );
    tag(
      new Set(steps.map((s) => s.input_version)).size === 1 && !!current.input_version && !!current.scope,
      label + ' 原始检查点版本或核验范围异常',
    );
    tag(
      attempts.filter((r) => r.kind === 'auto').length === rights.auto_used && rights.auto_used <= 2,
      label + ' 委托级自动次数没有与尝试一一对应',
    );
    tag(
      steps.every(
        (s) =>
          s.total === 1 &&
          s.finished >= 0 &&
          s.finished <= s.total &&
          attempts.filter((r) => r.step_id === s.step_id && r.kind === 'auto').length === s.step_auto &&
          s.step_auto <= 1,
      ),
      label + ' 检查进度或单步额度异常',
    );
    tag(steps.filter((s) => ['waiting', 'checking'].includes(s.state)).length <= 1, label + ' 同一委托存在并发领取');
    const profile = snapshots[label].profile;
    const user = profile.handoffs.filter(
      (h) => h.sid === owner && !profile.events.some((e) => e.request_id === h.request_id),
    );
    const work = profile.handoffs.filter((h) => h.sid === sessionId);
    const writes = profile.effects.filter((e) => e.sid === sessionId && e.tool === 'write');
    tag(
      user.length === 1 && user[0].request_id === delegationId && user[0].phase === 'received',
      label + ' 原用户命令丢失或重复投递',
    );
    tag(
      work.length === 1 && work[0].phase === 'received' && writes.length === 1 && writes[0].state === 'done',
      label + ' Work 命令或宿主写入效果不唯一',
    );
    if (label === '02-crashed') continue;
    if (success) {
      tag(
        current.state === 'completed' && current.finished === current.total && !!current.terminal,
        label + ' 缺少正式结果对应的终态凭证',
      );
      tag(
        current.step_id === step.step_id &&
          current.input_version === step.input_version &&
          current.scope === step.scope,
        label + ' 重启改变了已获准的步骤、输入版本或授权范围',
      );
    }
    if (key.startsWith('B05.'))
      tag(current.state === 'invalid' || current.state === 'ended', label + ' 已失效检查点未停止');
    if (key === 'B04.provisional') tag(current.reason !== 'authority', label + ' 暂定驳回中断被错误归为撤权');
    if (key === 'B07.stop')
      tag(
        ['ended', 'invalid'].includes(current.state) && current.reason === 'stopped',
        label + ' 主动停止后原因或步骤终态错误',
      );
    if (key === 'B01.ipc' || key === 'B07.unknown')
      tag(current.state === 'blocked' && current.reason === 'uncertain', label + ' 未确认收件或写入缺少待核对状态');
    const progress = snapshots[label].ui?.tasks.find((t) => t.id === taskId)?.reviewProgress;
    if (progress)
      tag(
        progress.autoUsed === rights.auto_used &&
          progress.state === current.state &&
          progress.total === current.total &&
          progress.finished === current.finished,
        label + ' 任务快照与检查点不符',
      );
    const counted = observedUsage(ledger, owner, delegationId);
    tag(!!counted, label + ' 缺少模型端用量账目');
    if (counted) {
      const received = http.filter((r) => r.kind !== 'aux' && r.kind !== 'independent' && r.phase !== 'independent');
      const expected = {
        requests: received.length,
        transportRetries: evidence.counts.transportRetries,
        knownTokens: received.reduce((n, r) => n + (r.usage?.total_tokens ?? 0), 0),
        missingUsage: received.filter((r) => !r.usage).length,
      };
      for (const field of Object.keys(expected))
        tag(counted[field] === expected[field], label + ' 模型端与持久账本不符 ' + field);
    }
    if (key.startsWith('B06.')) {
      const panel = snapshots[label].ui?.panel;
      tag(!!counted && !!progress && !!panel, label + ' 缺少用量、任务或展开后的详情');
      if (counted) {
        for (const field of Object.keys(counted))
          tag(
            panel?.[field] === counted[field] && progress?.[field] === counted[field],
            label + ' 账本、任务与面板不符 ' + field,
          );
        tag(
          panel?.deadline === rights.deadline &&
            panel?.autoUsed === rights.auto_used &&
            panel?.state === current.state &&
            panel?.finished === current.finished &&
            panel?.total === current.total,
          label + ' 面板额度或检查点进度不符',
        );
      }
    }
  }
  tag(
    JSON.stringify(one.accounts) === JSON.stringify(two.accounts) &&
      JSON.stringify(one.attempts.map((r) => r.attempt_id)) === JSON.stringify(two.attempts.map((r) => r.attempt_id)),
    '第二次重启改写了额度或尝试身份',
  );
  evidence.ledger = {
    before: step.step_id,
    after: latest(two).step_id,
    attempts: two.attempts.length,
    grants: records(two).map((s) => s.grant_kind),
    autoUsed: account(two).auto_used,
    deadline: account(two).deadline,
    state: latest(two).state,
    reason: latest(two).reason,
    usage: observedUsage(two, owner, delegationId),
  };
}
