import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface PdfTextOutput {
  ok: boolean;
  pageCount?: number;
  pages?: string[];
  code?: 'password' | 'invalid';
  message?: string;
}

function defaultWorkerPath(): string {
  if (process.env.FRIEND_PDF_TEXT_WORKER) return process.env.FRIEND_PDF_TEXT_WORKER;
  if (typeof __dirname === 'string') return join(__dirname, 'pdf-text.mjs');
  return fileURLToPath(new URL('./pdf-text.mjs', import.meta.url));
}

/** Read the text layer of a PDF through the bundled Node helper. Synchronous by design. */
export function extractPdfText(bytes: Buffer, workerPath = defaultWorkerPath(), options: { textOnly?: boolean } = {}): {
  pageCount: number;
  pages: string[];
} {
  let output: string;
  try {
    const args = options.textOnly ? [workerPath, '--text-only'] : [workerPath];
    output = execFileSync(process.execPath, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      input: bytes,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ETIMEDOUT') {
      throw new Error('PDF 文本提取超时，请改用较小的文件。');
    }
    if (error instanceof Error && error.message.includes('ENOENT')) {
      throw new Error('当前构建缺少 PDF 文本提取组件。');
    }
    throw new Error('无法读取这份 PDF，文件可能已损坏或格式不受支持。');
  }
  let parsed: PdfTextOutput;
  try {
    parsed = JSON.parse(output) as PdfTextOutput;
  } catch {
    throw new Error('无法读取这份 PDF，文件可能已损坏或格式不受支持。');
  }
  if (!parsed.ok) {
    if (parsed.code === 'password') throw new Error('PDF 有密码保护，暂时无法作为附件读取。');
    throw new Error('无法读取这份 PDF，文件可能已损坏或格式不受支持。');
  }
  return { pageCount: parsed.pageCount ?? 0, pages: parsed.pages ?? [] };
}
