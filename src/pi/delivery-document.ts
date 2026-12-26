import type { Message } from './shared';

/** Maximum size WorkspaceFiles.readPreviewSnapshot will read for verification. */
export const DELIVERY_DOCUMENT_LIMIT = 16 * 1024 * 1024;

export type DeliveryDocumentKind = 'text' | 'markdown' | 'pdf' | 'image';

// Strict extension whitelist for documents that are safe to hand to the OS default app.
// Scripts, executables, HTML/SVG and anything unknown are intentionally absent.
const documentKinds: Record<string, DeliveryDocumentKind> = {
  txt: 'text',
  text: 'text',
  md: 'markdown',
  markdown: 'markdown',
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  bmp: 'image',
};

export function deliveryDocumentKind(path: string): DeliveryDocumentKind | undefined {
  if (typeof path !== 'string' || !path) return undefined;
  const name = path.split(/[\\/]/).pop() || '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return undefined;
  const extension = name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(documentKinds, extension) ? documentKinds[extension] : undefined;
}

export function isDeliveryDocumentPath(path: string): boolean {
  return deliveryDocumentKind(path) !== undefined;
}

type ReceiptLike = Pick<
  Message,
  | 'role'
  | 'tool'
  | 'file'
  | 'priorWorkspace'
  | 'applied'
  | 'hash'
  | 'afterHash'
  | 'after'
  | 'error'
  | 'running'
>;

/**
 * A complete, applied write/edit receipt for the current workspace whose recorded
 * hash is the published version hash. Rejected writes, legacy receipts, unfinished
 * calls and snapshots from a previous workspace never qualify.
 */
export function deliveryReceiptComplete(receipt: ReceiptLike): boolean {
  return (
    receipt.role === 'tool' &&
    (receipt.tool === 'write' || receipt.tool === 'edit') &&
    !receipt.error &&
    !receipt.running &&
    !receipt.priorWorkspace &&
    receipt.applied === true &&
    typeof receipt.after === 'string' &&
    typeof receipt.hash === 'string' &&
    /^[a-f0-9]{64}$/.test(receipt.hash) &&
    receipt.hash === receipt.afterHash &&
    typeof receipt.file === 'string'
  );
}

/** Renderer-side gate for showing "open with default app" on a delivery receipt. */
export function deliveryMessageOpenable(receipt: ReceiptLike): boolean {
  return deliveryReceiptComplete(receipt) && isDeliveryDocumentPath(receipt.file || '');
}

export function isArchivedDeliveryVersion(version: unknown): version is string {
  return typeof version === 'string' && /^delivery-[a-f0-9]{64}$/.test(version);
}

/** Renderer-side gate for a task delivery file (matter thumbnail menu). */
export function deliveryFileOpenable(file: {
  path: string;
  version?: string;
  snapshotAvailable?: boolean;
}): boolean {
  return (
    !!file.version &&
    file.snapshotAvailable !== false &&
    typeof file.path === 'string' &&
    (isDeliveryDocumentPath(file.path) ||
      (isArchivedDeliveryVersion(file.version) && /\.xlsx$/i.test(file.path)))
  );
}

function startsWithBytes(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, index) => bytes[offset + index] === value);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let value = '';
  for (let index = 0; index < length && offset + index < bytes.length; index++)
    value += String.fromCharCode(bytes[offset + index]);
  return value;
}

function imageSignatureMatches(path: string, bytes: Uint8Array): boolean {
  const extension = (path.split(/[\\/]/).pop() || '').split('.').pop()?.toLowerCase();
  if (extension === 'png') return startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (extension === 'jpg' || extension === 'jpeg') return startsWithBytes(bytes, [0xff, 0xd8, 0xff]);
  if (extension === 'gif') {
    const header = ascii(bytes, 0, 6);
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (extension === 'webp') return ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP';
  if (extension === 'bmp') return ascii(bytes, 0, 2) === 'BM';
  return false;
}

const activeMarkup = /^<(?:!doctype\s+html|html|head|body|script|iframe|svg|object|embed)[\s>/]/i;

function looksLikeActiveMarkup(text: string): boolean {
  const head = text
    .slice(0, 1024)
    .replace(/^\uFEFF/, '')
    .trimStart()
    .slice(0, 512);
  return activeMarkup.test(head);
}

/**
 * Content guard applied after the exact receipt hash matches the current file.
 * Text/Markdown must be valid UTF-8 without NUL or HTML/script documents; PDFs
 * and images must carry their expected magic signature so renamed active files
 * cannot slip through the extension whitelist.
 */
export function deliveryDocumentBytesAllowed(path: string, bytes: Uint8Array): boolean {
  const kind = deliveryDocumentKind(path);
  if (!kind) return false;
  if (bytes.length > DELIVERY_DOCUMENT_LIMIT) return false;
  if (kind === 'pdf') return startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]);
  if (kind === 'image') return imageSignatureMatches(path, bytes);
  if (bytes.includes(0)) return false;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return false;
  }
  return !looksLikeActiveMarkup(text);
}
