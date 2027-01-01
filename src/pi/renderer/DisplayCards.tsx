import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { chartOptionError, validShowTitle } from '../../contracts';
import { ShowChartCard } from '../../renderer/ShowChartCard';
import type { Message } from '../shared';
import { workFileError } from './work-file-preview';
import '../../renderer/show-cards.css';

function readResult(message: Message): Record<string, unknown> | undefined {
  try {
    const result: unknown = JSON.parse(message.text);
    if (result && typeof result === 'object' && !Array.isArray(result))
      return result as Record<string, unknown>;
  } catch {
    /* An incomplete result is still available as raw tool output. */
  }
}
export { delegatedReceipts, type DelegatedReceipt } from './child-receipts';

export function ImageCard({
  id,
  path,
  hash,
  caption,
}: {
  id: string;
  path: string;
  hash?: string;
  caption?: string;
}) {
  const frame = useRef<HTMLElement>(null);
  const [source, setSource] = useState<string>();
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(false);
  const name = path.split(/[\\/]/u).at(-1) || path;
  useEffect(() => {
    const el = frame.current;
    let live = true,
      started = false;
    setSource(undefined);
    setError('');
    function load() {
      if (started) return;
      started = true;
      window.friendPi
        .image(id, path, hash)
        .then((src) => {
          if (live) setSource(src);
        })
        .catch((e) => {
          if (live) setError(workFileError(e, 'image'));
        });
    }
    if (!el || !('IntersectionObserver' in window)) {
      load();
      return () => {
        live = false;
      };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          load();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(el);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [id, path, hash]);
  useEffect(() => {
    if (!zoom) return;
    function close(e: KeyboardEvent) {
      if (e.key === 'Escape') setZoom(false);
    }
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [zoom]);
  return (
    <>
      <figure
        className="show-card show-image-card"
        data-show-image-card
        data-state={error ? 'error' : source ? 'ready' : 'loading'}
        ref={frame}
      >
        {error ? (
          <p className="show-card-status" role="status">
            {caption || name} · {error}
          </p>
        ) : source ? (
          <button
            className="show-image-trigger"
            aria-label={'全屏预览 ' + path}
            title="查看大图"
            onClick={() => setZoom(true)}
          >
            <img className="show-image" src={source} alt={caption || path}
              onError={() => { setZoom(false); setSource(undefined); setError(workFileError(null, 'image')); }} />
          </button>
        ) : (
          <div className="show-image-skeleton" role="status" aria-label="正在读取图片" />
        )}
        {!error && caption && <figcaption className="show-image-caption">{caption}</figcaption>}
      </figure>
      {zoom &&
        source &&
        createPortal(
          <div
            className="show-image-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={caption || path}
            onClick={() => setZoom(false)}
          >
            <button className="pi-image-close" aria-label="关闭图片" onClick={() => setZoom(false)}>
              ×
            </button>
            <img src={source} alt={caption || path} onClick={(e) => e.stopPropagation()} />
          </div>,
          document.body,
        )}
    </>
  );
}
export function DisplayCard({ id, message }: { id: string; message: Message }) {
  const result = useMemo(() => readResult(message), [message.text]);
  if (message.running || message.error || !result) return null;
  if (
    message.tool === 'show_chart' &&
    result.option &&
    !chartOptionError(result.option) &&
    validShowTitle(result.title)
  ) {
    return <ShowChartCard option={result.option as Record<string, unknown>} title={result.title} />;
  }
  if (message.tool === 'show_image' && message.file) {
    return (
      <ImageCard
        id={id}
        path={message.file}
        hash={message.hash}
        caption={typeof result.caption === 'string' ? result.caption : undefined}
      />
    );
  }
  return null;
}
