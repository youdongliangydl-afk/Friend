import { useEffect, useRef, useState, type ReactNode } from 'react';

type MermaidApi = typeof import('mermaid').default;
type MermaidTheme = 'default' | 'dark';
type Phase = 'loading' | 'ready' | 'error';
type RenderState = { source: string; phase: Phase; svg?: string; error?: string };

// Mermaid gets a diagram card instead of a highlighted block, but only once the
// closing fence exists: an unterminated fence is still a draft being streamed.
export function isMermaidFence(language: string, closed: boolean): boolean {
  return closed && language.trim().toLowerCase().replace(/^language-/, '') === 'mermaid';
}

let mermaidSequence = 0;

// Mermaid keeps the id inside the SVG and uses it for temporary nodes. A counter
// plus a random suffix stays unique across blocks, windows and hot reloads, and
// avoids ids that need CSS escaping.
export function nextMermaidId(): string {
  const suffix = Math.random().toString(36).slice(2).padEnd(8, '0').slice(0, 8);
  return `mermaid-${(++mermaidSequence).toString(36)}-${suffix}`;
}

// Render failures are shown next to the source block, so keep them on one line
// and bounded: mermaid errors can embed the whole diagram definition.
export function mermaidErrorMessage(error: unknown, limit = 200): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : error == null ? '' : String(error);
  const text = raw.replace(/\s+/g, ' ').trim() || '图表渲染失败';
  return text.length > limit ? text.slice(0, Math.max(1, limit - 1)) + '…' : text;
}

// Mermaid adds a few MB to the bundle. Load it on the first diagram, keep the
// promise so concurrent blocks share one import, and remember the last theme so
// initialize() runs once per theme instead of once per block.
let loading: Promise<MermaidApi> | undefined;
let initialized: MermaidTheme | undefined;

function loadMermaid() {
  loading ??= import('mermaid').then(module => module.default);
  return loading;
}

function prefersDarkTheme() {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  const scheme = root.style.colorScheme || getComputedStyle(root).colorScheme;
  if (scheme === 'dark') return true;
  if (scheme === 'light') return false;
  return matchMedia('(prefers-color-scheme: dark)').matches;
}

// The app switches themes by rewriting color-scheme and data-theme on <html>,
// and the OS switch arrives through matchMedia. Watch both and only re-render
// when the resolved theme actually changes.
function useDarkTheme() {
  const [dark, setDark] = useState(prefersDarkTheme);
  useEffect(() => {
    const sync = () => setDark(prefersDarkTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', sync);
    return () => { observer.disconnect(); media.removeEventListener('change', sync); };
  }, []);
  return dark;
}

// Parse as XML instead of assigning innerHTML: the SVG never travels through an
// HTML parser, and scripts, foreignObject embeds and event handlers are dropped
// even if a future mermaid release stops sanitizing them.
function svgElement(markup: string): Element | undefined {
  const parsed = new DOMParser().parseFromString(markup, 'image/svg+xml');
  if (parsed.querySelector('parsererror')) return;
  const root = parsed.documentElement;
  if (!root || root.nodeName.toLowerCase() !== 'svg') return;
  for (const node of root.querySelectorAll('script, foreignObject')) node.remove();
  for (const node of root.querySelectorAll('*')) {
    for (const attribute of Array.from(node.attributes)) {
      if (/^on/i.test(attribute.name)) node.removeAttribute(attribute.name);
    }
  }
  return root;
}

// mermaid.render() inserts and normally removes a sandbox node; an interrupted
// or failed render can leave it behind. Never keep those in the document.
function removeRenderSandbox(id: string) {
  for (const node of [id, 'd' + id, 'i' + id]) document.getElementById(node)?.remove();
}

export function MermaidBlock({ source, fallback }: { source: string; fallback: ReactNode }) {
  const dark = useDarkTheme();
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<RenderState>({ source, phase: 'loading' });
  // A new source starts from the skeleton; a theme switch keeps the previous
  // diagram on screen until the recolored one is ready.
  const current = state.source === source ? state : { source, phase: 'loading' as const };

  useEffect(() => {
    const theme: MermaidTheme = dark ? 'dark' : 'default';
    let live = true;
    void (async () => {
      try {
        const mermaid = await loadMermaid();
        if (!live) return;
        if (initialized !== theme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme,
            fontFamily: getComputedStyle(document.body).fontFamily,
            // mermaid 11 deprecated flowchart.htmlLabels; the root switch keeps
            // node labels as SVG <text> instead of foreignObject HTML.
            htmlLabels: false,
          });
          initialized = theme;
        }
        const id = nextMermaidId();
        let markup: string;
        try {
          markup = (await mermaid.render(id, source)).svg;
        } finally {
          removeRenderSandbox(id);
        }
        if (!live) return;
        setState({ source, phase: 'ready', svg: markup });
      } catch (error) {
        if (!live) return;
        setState({ source, phase: 'error', error: mermaidErrorMessage(error) });
      }
    })();
    return () => { live = false; };
  }, [source, dark]);

  useEffect(() => {
    const node = host.current;
    if (!node) return;
    if (current.phase !== 'ready' || !current.svg) {
      node.replaceChildren();
      return;
    }
    const element = svgElement(current.svg);
    if (!element) {
      setState({ source: current.source, phase: 'error', error: '图表无法显示（SVG 解析失败）' });
      return;
    }
    node.replaceChildren(element);
  }, [current.phase, current.source, current.svg]);

  return <div className="markdown-mermaid" data-state={current.phase} aria-busy={current.phase === 'loading'}>
    {current.phase === 'error' ? <>{fallback}<p className="markdown-mermaid-error" role="status">{current.error}</p></> :
      current.phase === 'ready' ? <div className="markdown-mermaid-canvas" ref={host} /> :
        <div className="markdown-mermaid-skeleton" aria-hidden="true" />}
  </div>;
}
