import type { CaptureRegion } from '../capture-cache';

type Point = { x: number; y: number };
export type CaptureSource = 'app' | 'system';
// A name alone must never enable retaking an ordinary project file. Only
// syncCaptures verifies ownership and the identity of a restored screenshot.
export function restoredCaptureSource(path: string, verified?: readonly string[]): CaptureSource | undefined {
  if (!verified?.includes(path)) return;
  const name = path.split('/').at(-1)!;
  if (!name.startsWith('截图-')) return;
  if (name.endsWith('-窗口.png')) return 'app';
  if (name.endsWith('-系统.png')) return 'system';
}

export function captureArea(a: Point, b: Point): CaptureRegion {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

// Retaking an attachment must not resurrect a deleted file or replace a
// different attachment that moved into its position during the native call.
export function withCapture(files: string[], path: string, replace?: string) {
  if (replace === undefined) return [...files, path];
  if (!files.includes(replace)) return files;
  return files.map(file => file === replace ? path : file);
}

// A synchronous close removes the top layer. Also wait for a clean compositor
// frame before capturePage and fail closed if the viewport changed meanwhile.
export async function afterSelection(
  paint: () => Promise<void>,
  ready: () => boolean,
  capture: () => Promise<string | undefined>,
) {
  await paint();
  await paint();
  if (!ready()) throw Error('截图区域已变化，请重新截取。');
  return capture();
}
