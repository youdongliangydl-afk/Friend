import { useEffect, useRef, useState } from 'react';
import { widgetURL, type WidgetSpec } from '../widget';

const prefix = 'friend.widget.v1:';
type State = { ready: boolean; error?: string; selection?: string };
type Saved = [string, string][];

function controls(data: unknown): Saved {
  if (!Array.isArray(data) || data.length > 40) return [];
  return data.filter(
    (item): item is [string, string] =>
      Array.isArray(item) &&
      item.length === 2 &&
      item.every((field) => typeof field === 'string' && field.length <= 96),
  );
}

export function pruneWidgetStates(sessions: readonly { id: string }[]) {
  try {
    const known = new Set(sessions.map((s) => s.id));
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix) && !known.has(key.slice(prefix.length).split(':')[0]))
        localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable */
  }
}

export function savedControls(key: string, clear: boolean): Saved {
  key = prefix + key;
  try {
    if (clear) localStorage.removeItem(key);
    return controls(JSON.parse(localStorage.getItem(key) ?? '[]'));
  } catch {
    return [];
  }
}

export function WidgetFrame({
  spec,
  storageKey,
  reset,
  expanded,
  onState,
  onEscape,
}: {
  spec: WidgetSpec;
  storageKey: string;
  reset: number;
  expanded: boolean;
  onState: (state: State) => void;
  onEscape: () => void;
}) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  const [height, setHeight] = useState(200);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const frame = iframe.current!;
    const key = prefix + storageKey;
    const saved = savedControls(storageKey, reset > 0);
    let port: MessagePort | undefined;
    let timeout: number | undefined;
    let complete = false;
    const scheme = () => (getComputedStyle(document.documentElement).colorScheme === 'dark' ? 'dark' : 'light');
    const sync = () => port?.postMessage({ theme: scheme() });
    const systemTheme = matchMedia('(prefers-color-scheme: dark)');
    systemTheme.addEventListener('change', sync);
    const themeObserver = new MutationObserver(sync);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    function fail() {
      port?.close();
      window.clearTimeout(timeout);
      onState({ ready: false, error: 'render' });
      frame.removeAttribute('src');
    }
    function start() {
      if (!frame.contentWindow || port) return;
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = ({ data }) => {
        if (data?.type === 'escape') return escape.current();
        if (data?.type === 'error') return fail();
        if (data?.type !== 'view' || !Number.isFinite(data.height)) return;
        complete = true;
        window.clearTimeout(timeout);
        setLoaded(true);
        setHeight(Math.min(2400, Math.max(80, data.height + 2)));
        const selection = typeof data.selection === 'string' ? data.selection.slice(0, 1000) : '';
        onState({ ready: true, selection });
        // Store only the scalar values of choice / numeric fields. Never write
        // the executable document or a message supplied storage key.
        const fields = controls(data.values);
        try {
          if (fields.length) localStorage.setItem(key, JSON.stringify(fields));
        } catch {
          /* interaction still works without persistence */
        }
      };
      // A sandbox without allow-same-origin has an opaque origin. Send only to
      // this frame on its first load, and accept responses only over its port.
      frame.contentWindow.postMessage({ html: spec.html, saved, theme: scheme() }, '*', [channel.port2]);
    }
    setLoaded(false);
    frame.addEventListener('load', start);
    frame.src = widgetURL;
    timeout = window.setTimeout(() => {
      if (!complete) fail();
    }, 8000);
    return () => {
      window.clearTimeout(timeout);
      themeObserver.disconnect();
      systemTheme.removeEventListener('change', sync);
      frame.removeEventListener('load', start);
      port?.close();
    };
  }, [storageKey, spec.html, onState, reset]);
  return (
    <iframe
      key={storageKey + ':' + reset}
      ref={iframe}
      title={spec.title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      style={{
        display: 'block',
        border: 0,
        width: '100%',
        height,
        maxHeight: expanded ? '75vh' : 'min(76vh, 740px)',
        opacity: loaded ? 1 : 0,
        colorScheme: 'inherit',
      }}
    />
  );
}

export function WidgetPreview({ title, html }: Pick<WidgetSpec, 'title' | 'html'>) {
  const channel = useRef<MessagePort | undefined>(undefined);
  const [height, setHeight] = useState(0);
  useEffect(
    () => () => {
      channel.current?.close();
    },
    [],
  );
  useEffect(() => {
    channel.current?.postMessage(html);
  }, [html]);
  return (
    <section data-widget-progress className="pi-living-card">
      <div className="pi-thinking" role="status">
        <span className="pi-status-dot is-running" />
        正在绘制{title ? '「' + title + '」' : '交互视图'}
      </div>
      <iframe
        src={widgetURL}
        sandbox="allow-scripts"
        title="生成中的交互视图"
        inert
        referrerPolicy="no-referrer"
        style={{
          border: 0,
          width: '100%',
          height,
          display: 'block',
          pointerEvents: 'none',
          opacity: 0.78,
          colorScheme: 'inherit',
        }}
        onLoad={(e) => {
          channel.current?.close();
          const { port1, port2 } = new MessageChannel();
          channel.current = port1;
          port1.onmessage = ({ data }) => {
            if (Number.isFinite(data?.height)) setHeight(Math.max(0, Math.min(420, data.height)));
          };
          e.currentTarget.contentWindow?.postMessage({ preview: true, html }, '*', [port2]);
        }}
      />
    </section>
  );
}
