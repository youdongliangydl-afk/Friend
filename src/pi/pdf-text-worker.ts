// Runs as a short-lived Node helper (ELECTRON_RUN_AS_NODE) so the synchronous
// attachment path can use PDF.js without making every material API asynchronous.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

interface PdfTextOutput {
  ok: boolean;
  pageCount?: number;
  pages?: string[];
  code?: 'password' | 'invalid';
  message?: string;
}

type OcrPages = Record<string, string>;

// Keep the whole OCR phase bounded so PDF parsing plus recognition stays well
// inside the parent worker's 60s limit.
const OCR_BUDGET_MS = 32_000;
const ACCURATE_ATTEMPT_MS = 24_000;
const PROCESS_MARGIN_MS = 1_000;

// Recognition source and its limitations are stated in the inserted hint.
// The fast hint stays byte-for-byte compatible with the original English OCR hint.
const ACCURATE_HINT =
  '【本机中英文扫描识别，编号、数字和复杂排版请核对原图】\n';
const FAST_HINT = '【扫描页英文与数字识别，可能遗漏中文，请核对原图】\n';

function runOcr(binary: string, args: string[], bytes: Buffer, timeoutMs: number): OcrPages {
  try {
    const parsed: unknown = JSON.parse(
      execFileSync(binary, args, {
        input: bytes,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
        stdio: ['pipe', 'pipe', 'ignore'],
      }),
    );
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: OcrPages = {};
    for (const [number, text] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof text === 'string' && text.trim()) result[number] = text;
    }
    return result;
  } catch {
    return {};
  }
}

function errorCode(error: unknown): 'password' | 'invalid' {
  if (error && typeof error === 'object' && 'name' in error && error.name === 'PasswordException') {
    return 'password';
  }
  return 'invalid';
}

let output: PdfTextOutput;
try {
  const bytes = readFileSync(0);
  const task = getDocument({
    data: Uint8Array.from(bytes),
    useSystemFonts: true,
    verbosity: 0,
  });
  const document = await task.promise;
  const pages: string[] = [];
  for (let index = 1; index <= document.numPages; index++) {
    const page = await document.getPage(index);
    const content = await page.getTextContent();
    let text = '';
    for (const item of content.items) {
      if ('str' in item) text += item.str + (item.hasEOL ? '\n' : '');
    }
    pages.push(text);
    page.cleanup();
  }
  const empty = pages.flatMap((text, index) => (text.trim() ? [] : [String(index + 1)])).slice(0, 8);
  if (!process.argv.includes('--text-only') && process.platform === 'darwin' && empty.length && bytes.length <= 32 * 1024 * 1024) {
    const binary = fileURLToPath(new URL('./doro-ocr', import.meta.url));
    const startedAt = Date.now();
    const remaining = () => OCR_BUDGET_MS - (Date.now() - startedAt);
    const recognized = new Map<string, { text: string; source: 'accurate' | 'fast' }>();

    // First try supported accurate Chinese/English recognition with a bounded
    // process budget. The native side stops before the timeout and returns
    // partial page results instead of losing all pages to one slow page.
    const accurateTimeout = Math.min(ACCURATE_ATTEMPT_MS, remaining() - PROCESS_MARGIN_MS);
    if (accurateTimeout >= 1500) {
      const nativeBudget = Math.max(500, accurateTimeout - 1400);
      const accurate = runOcr(
        binary,
        ['--accurate', `--budget-ms=${nativeBudget}`, ...empty],
        bytes,
        accurateTimeout,
      );
      for (const number of empty) {
        const text = accurate[number];
        if (typeof text === 'string' && text.trim()) {
          recognized.set(number, { text, source: 'accurate' });
        }
      }
    }

    // Pages missed by accurate recognition (first-use load, unsupported OS,
    // timeout, slow page or process failure) fall back to the fast English path
    // using whatever budget remains inside OCR_BUDGET_MS.
    const missing = empty.filter((number) => !recognized.has(number));
    const fastTimeout = remaining() - PROCESS_MARGIN_MS;
    if (missing.length && fastTimeout >= 1000) {
      const nativeBudget = Math.max(500, fastTimeout - 1400);
      const fast = runOcr(binary, [`--budget-ms=${nativeBudget}`, ...missing], bytes, fastTimeout);
      for (const number of missing) {
        const text = fast[number];
        if (typeof text === 'string' && text.trim()) {
          recognized.set(number, { text, source: 'fast' });
        }
      }
    }

    for (const number of empty) {
      const hit = recognized.get(number);
      if (!hit) continue;
      const hint = hit.source === 'accurate' ? ACCURATE_HINT : FAST_HINT;
      pages[Number(number) - 1] = hint + hit.text;
    }
  }
  output = { ok: true, pageCount: document.numPages, pages };
  await task.destroy();
} catch (error) {
  output = {
    ok: false,
    code: errorCode(error),
    message: error instanceof Error ? error.message : String(error),
  };
}
process.stdout.write(JSON.stringify(output));
