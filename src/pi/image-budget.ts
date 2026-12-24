import type { Message } from './shared';

/** Soft budget for image snapshots still in the active conversation context. */
export const IMAGE_MEDIA_BUDGET_BYTES = 16 * 1024 * 1024;

export interface ImageMediaUsage {
  count: number;
  bytes: number;
  overBudget: boolean;
}

/** Decode the approximate original-byte size of a base64 data URL without materialising the image. */
function base64Bytes(encoded: string) {
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
}

export function dataUrlBytes(dataUrl: string) {
  const comma = dataUrl.indexOf(',');
  return base64Bytes(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
}

/** Image snapshots from a message set, measured by approximate original bytes. */
export function imageMediaUsage(messages: readonly Message[], budget = IMAGE_MEDIA_BUDGET_BYTES): ImageMediaUsage {
  let count = 0;
  let bytes = 0;
  for (const message of messages) {
    for (const material of message.materials ?? []) {
      if (!material.image) continue;
      count++;
      bytes += dataUrlBytes(material.image);
    }
  }
  return { count, bytes, overBudget: bytes > budget };
}

export function imageMediaMiB(bytes: number) {
  return (Math.ceil((bytes / (1024 * 1024)) * 10) / 10).toFixed(1);
}

/** Approximate all user-provided image snapshots in the visible conversation (including history). */
export function conversationImageMediaUsage(
  messages: readonly Message[],
  budget = IMAGE_MEDIA_BUDGET_BYTES,
): ImageMediaUsage {
  return imageMediaUsage(messages.filter((message) => message.role === 'user'), budget);
}

/** Image blocks in the exact current model context (including tool-result images). */
export function contextImageMediaUsage(
  messages: readonly unknown[],
  budget = IMAGE_MEDIA_BUDGET_BYTES,
): ImageMediaUsage {
  let count = 0;
  let bytes = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const image = block as { type?: unknown; data?: unknown };
      if (image.type !== 'image' || typeof image.data !== 'string') continue;
      count++;
      bytes += base64Bytes(image.data);
    }
  }
  return { count, bytes, overBudget: bytes > budget };
}
