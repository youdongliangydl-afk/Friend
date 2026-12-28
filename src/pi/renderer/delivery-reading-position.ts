// This session remembers only page numbers. A position never grants access or
// substitutes for the current report, its permission check or the page image.
type File = { path: string; version?: string };
const positions = new Map<string, number>();

function key(reportId: string, taskId: string, file: File) {
  if (reportId && taskId && file.version && /\.pdf$/iu.test(file.path))
    return JSON.stringify([reportId, taskId, file.path, file.version]);
}

export function deliveryReadingPage(reportId: string, taskId: string, file: File) {
  const id = key(reportId, taskId, file);
  return id ? positions.get(id) : undefined;
}

export function rememberDeliveryPage(reportId: string, taskId: string, file: File, page: number, count: number) {
  const id = key(reportId, taskId, file);
  if (!id || !Number.isSafeInteger(count) || !Number.isSafeInteger(page) || page < 1 || page > count) return;
  positions.delete(id);
  positions.set(id, page);
  if (positions.size > 200) positions.delete(positions.keys().next().value!);
}
