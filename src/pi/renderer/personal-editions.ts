import type { Message, Task } from '../shared';
import { fileKey, fileVersionLabel, taskFileVersions, type MatterGroup, type ReceiptCard, type TaskFile } from './assistant-desk';
import { matterName, matterReports, reportTime, type MatterReport } from './personal-matter-view';
import { reportFileEntry, type ReaderEntry } from './delivery-reader';
import { deliveryReadingPage } from './delivery-reading-position';

/** Earlier handoffs have a reviewed assistant reply but no consolidated report.
 * Use that reply itself, never a worker start, file mtime, or the current clock. */
export function publishedTimes(messages?: readonly Message[]) {
  const times = new Map<string, number>();
  const seen = new Set<string>();
  for (const message of messages ?? []) {
    if (message.role !== 'assistant' || message.error || message.running || !message.id) continue;
    if (seen.has(message.id)) {
      times.delete(message.id);
      continue;
    }
    seen.add(message.id);
    if (message.personalDelivery && message.personalDelivery.id !== message.id) continue;
    const at = reportTime(message.personalDelivery?.at) ?? reportTime(message.at);
    if (at !== undefined) times.set(message.id, at);
  }
  return times;
}

export function reportEdition(history: MatterReport[], report: MatterReport) {
  const index = history.indexOf(report);
  if (index < 0 || history.length < 2 || history.some(other => !reportTime(other.at))) return;
  const rank = history.length - index;
  const badge = !index ? '（最新）' : rank === 1 ? '（初次）' : '';
  return { rank, label:'汇报 ' + rank + badge };
}

export function reportOrigin(group: MatterGroup, id: string, reports?: ReadonlyMap<string, ReceiptCard[]>) {
  const handedOver = reports?.get(id)?.some(({ task }) => 'handoff' in task && task.handoff &&
    group.tasks.some(item => item.id === task.id && item.sessionId === task.sessionId));
  return handedOver ? '由 Work 会话移交' : '个人助理主对话';
}

/** Report ranks belong to one matter. File versions belong to one path in a
 * task. An earlier report can be opened without changing either draft pin. */
export function fileCitation(task: Task, file: TaskFile, reportId: string, group: MatterGroup | undefined,
    reports: ReadonlyMap<string, ReceiptCard[]> | undefined, times: ReadonlyMap<string, number>) {
  if (!group || !reports || !reportFileEntry(reports, task, file, reportId)) return;
  const history = matterReports([group], reports, times).get(group.key) ?? [];
  const report = history.find(item => item.id === reportId);
  if (!report || !report.files.some(row => row.task.id === task.id && fileKey(row.file) === fileKey(file))) return;
  const edition = reportEdition(history, report);
  const versions = taskFileVersions(task, file.path).filter(f => f.sessionId === file.sessionId);
  const rank = versions.filter(f => f.at < file.at).length + 1;
  const unique = versions.filter(f => f.at === file.at).length === 1;
  const label = !unique ? '文件快照' : history.length === 1 ? fileVersionLabel(file, versions) :
    [matterName(group), edition?.label ?? '汇报时间待核实', '本文件第 ' + rank + ' 版'].join(' · ');
  const prior = edition && edition.rank > 1 ? history[history.indexOf(report) + 1] : undefined;
  const candidates = prior?.files.filter(row => row.task.id === task.id && row.file.sessionId === file.sessionId &&
    fileKey(row.file) !== fileKey(file));
  const original = prior && candidates?.length === 1 && reportFileEntry(reports, task, candidates[0].file, prior.id)
    ? { reportId:prior.id, task, file:candidates[0].file, label:'查看汇报 ' + (edition!.rank - 1) + ' 原件' }
    : undefined;
  return { label, original };
}

/** A richer citation still needs the reading position during call confirmation.
 * Only a previously resolved receipt can provide this display-only page. */
export function fileReferenceLabel(version: string, citation: string | undefined,
    reading: ReaderEntry | undefined, confirmingCall: boolean) {
  const label = citation ?? version;
  if (!reading?.file || (citation && !confirmingCall)) return label;
  const page = deliveryReadingPage(reading.reportId, reading.taskId, reading.file);
  return page ? label + ' · 刚看到第 ' + page + ' 页' : label;
}
