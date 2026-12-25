import { MessageChannelMain, protocol, session, type WebContents } from 'electron';
import { widgetURL, widgetLimit, widgetProbe, type WidgetSpec } from './widget';
import { inspectWidgetLayout } from './widget-layout';
import { captureWidget } from './widget-snapshot';
import { bootCard } from './widget-runtime';

const scheme = 'friend-widget';
// This scheme has no file mapping, preload or access to the desktop origin.
export function registerCardScheme() {
  protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true } }]);
}

const csp = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "connect-src 'none'",
  'img-src data: blob:',
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
].join('; ');

function cardShell() {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="referrer" content="no-referrer"><style>' +
    ':root{font:14px/1.5 system-ui,sans-serif;color:CanvasText;accent-color:#287adc}body{margin:0;display:flow-root;overflow-wrap:anywhere}' +
    'button,input,select,textarea{font:inherit}svg,canvas,img{max-width:100%}button,input[type=range]{cursor:pointer}' +
    '@media(prefers-reduced-motion:reduce){*{animation-play-state:paused!important}}' +
    '</style></head><body><script>(' +
    bootCard.toString() +
    ')(' + captureWidget.toString() + ',' + inspectWidgetLayout.toString() + ')</script></body></html>'
  );
}

export function installCardSandbox() {
  const shell = cardShell();
  protocol.handle(scheme, (req) => {
    if (req.url !== widgetURL || req.method !== 'GET') return new Response(null, { status: 404 });
    return new Response(shell, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
        'X-DNS-Prefetch-Control': 'off',
        'Cache-Control': 'no-store',
        'Permissions-Policy':
          'camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), fullscreen=()',
      },
    });
  });

  // The built-in browser uses its own partition. The main desktop session never
  // needs a subframe request except the fixed shell above.
  session.defaultSession.webRequest.onBeforeRequest((request, done) => {
    const frame = request.frame;
    const card = frame && frame.url.startsWith(scheme + ':');
    done({ cancel: request.resourceType === 'subFrame' ? request.url !== widgetURL : !!card });
  });
}

export function guardCardNavigation(contents: WebContents) {
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && (event.url !== widgetURL || event.initiator !== contents.mainFrame)) {
      event.preventDefault();
    }
  });
}

// Verify the generated program in the same sandbox as the eventual card. No
// desktop API is exposed. Only bounded samples from the fresh, synthetic run are returned.
export async function testCard(contents: WebContents | undefined, html: string, signal: AbortSignal) {
  if (!contents || contents.isDestroyed()) return; // A background session can outlive its window.
  signal.throwIfAborted();
  if (html.length > widgetLimit) throw Error('交互视图过长');
  const { port1, port2 } = new MessageChannelMain();
  try {
    const status = await new Promise<unknown>((resolve, reject) => {
      const abort = () => end('cancel');
      const timer = setTimeout(() => end('timeout'), 7200);
      function end(result: unknown) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(result);
      }
      signal.addEventListener('abort', abort, { once: true });
      port1.once('message', (event) => end(event.data));
      port1.start();
      try {
        contents.postMessage('pi:test-widget', html, [port2]);
      } catch (err) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        reject(err);
      }
    });
    if (status && typeof status === 'object' && 'samples' in status) return widgetProbe(status);
    signal.throwIfAborted();
    const report = status && typeof status === 'object' && 'error' in status ? status : undefined;
    const kind = report?.error ?? status;
    const detail = report && 'detail' in report && typeof report.detail === 'string'
      ? report.detail.slice(0, 120).replace(/[\p{Cc}\p{Cf}]/gu, ' ') : '';
    const cause =
      kind === 'inert'
        ? '滑块变化后没有观察到任何内容更新，请绑定 input 事件并同步更新数值或图形'
        : kind === 'syntax'
          ? '脚本有语法错误或代码未写完'
          : kind === 'reference'
            ? '脚本引用了未定义变量'
            : kind === 'timeout'
              ? '初始化超时'
              : '视图初始化报错或为空';
    throw Error(
      cause + (detail ? '。沙箱报错 ' + JSON.stringify(detail) : '') +
        '。请先修复具体报错，核对 DOM 元素 ID、变量名与数组下标，保持脚本完整。',
    );
  } finally {
    port1.close();
  }
}

// The exported page is a passive envelope around the same isolated runtime.
// Encode the payload as data, never as a template for the outer document.
export function standaloneCard(widget: WidgetSpec, values: unknown) {
  if (
    !Array.isArray(values) ||
    values.length > 40 ||
    values.some(
      (v) => !Array.isArray(v) || v.length !== 2 || v.some((s) => typeof s !== 'string' || s.length > 96),
    )
  )
    throw Error('卡片参数无效');
  const escape = (s: string) =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const data = JSON.stringify({ html: widget.html, saved: values }).replaceAll('<', '\\u003c');
  const offline = csp.replace('sandbox allow-scripts; ', '').replace("frame-src 'none'", "frame-src 'self'");
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="' +
    offline +
    '"><meta name="referrer" content="no-referrer">' +
    '<title>' +
    escape(widget.title) +
    '</title><style>:root{color-scheme:light dark}body{font:16px/1.6 system-ui;margin:4vh auto;padding:0 18px;max-width:960px}h1{font-size:22px}iframe{width:100%;border:none;height:60vh}</style>' +
    '<body><h1>' +
    escape(widget.title) +
    '</h1><p>' +
    escape(widget.summary ?? '') +
    '</p><iframe title="' +
    escape(widget.title) +
    '" sandbox="allow-scripts"></iframe>' +
    '<script>const frame=document.querySelector("iframe"),channel=new MessageChannel();' +
    'channel.port1.onmessage=({data})=>{if(Number.isFinite(data?.height))frame.style.height=Math.max(100,Math.min(data.height+4,3200))+"px"};' +
    'frame.addEventListener("load",()=>frame.contentWindow.postMessage(' +
    data +
    ',"*",[channel.port2]),{once:true});' +
    'frame.srcdoc=' +
    JSON.stringify(cardShell()).replaceAll('<', '\\u003c') +
    ';</script></body></html>'
  );
}
