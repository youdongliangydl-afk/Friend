export type CaptureSource = 'app' | 'system';
// Keep labels for legacy drafts without trusting the file name. Only
// syncCaptures verifies ownership and the identity of a restored screenshot.
export function restoredCaptureSource(path: string, verified?: readonly string[]): CaptureSource | undefined {
  if (!verified?.includes(path)) return;
  const name = path.split('/').at(-1)!;
  if (!name.startsWith('截图-')) return;
  if (name.endsWith('-窗口.png')) return 'app';
  if (name.endsWith('-系统.png')) return 'system';
}
