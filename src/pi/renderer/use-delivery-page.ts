import { useEffect, useMemo, useState } from 'react';
import type { DeliveryDocument } from '../delivery-view-contract';
import { PDF_VERIFICATION_MAX_PAGES } from '../verification-receipt';
import type { ReaderEntry } from './delivery-reader';
import { deliveryReadingPage } from './delivery-reading-position';

export function originalPage(entry: ReaderEntry, doc?: DeliveryDocument) {
  if (!doc || doc.role !== 'result' || !doc.pageCount) return 1;
  const saved = deliveryReadingPage(entry.reportId, entry.taskId, doc);
  return saved && saved <= Math.min(doc.pageCount, PDF_VERIFICATION_MAX_PAGES) ? saved : 1;
}

export function previewRequest(entry: ReaderEntry) {
  if (!entry.file || !/\.pdf$/iu.test(entry.file.path)) return;
  return { version: entry.file.version,
    page: entry.page ?? deliveryReadingPage(entry.reportId, entry.taskId, entry.file) ?? 1 };
}

/** Keep at most one extra bitmap. Switching pages or files synchronously
 * excludes the previous image, including while its read is still in flight. */
export function useDeliveryPage(entry: ReaderEntry, doc: DeliveryDocument | undefined, page: number, withThumbnails = false) {
  const { reportId, taskId, runId } = entry;
  const pdf = doc?.role === 'result' && /\.pdf$/iu.test(doc.path);
  // A return to the same page after navigating away is a fresh request.
  // Do not let an earlier bitmap flash while this grant is being rechecked.
  const key = useMemo(() => ({ doc, page }), [doc, page]);
  const [opening] = useState(key);
  const [fetched, setFetched] = useState<{ key: typeof key; data?: string; denied?: true }>();
  const [strip, setStrip] = useState<{doc: DeliveryDocument; data: Record<number,string>}>();
  const thumbnails = doc?.thumbnails ?? (doc && strip?.doc === doc ? strip.data : undefined);
  const [broken, setBroken] = useState<typeof key>();
  const initial = key === opening && doc?.pageImage?.page === page ? doc.pageImage.data : undefined;
  const needsImage = pdf && !!doc.pageCount && (key !== opening || entry.file?.path !== doc.path);
  useEffect(() => {
    if (!needsImage || !doc) return;
    const { version, path } = doc;
    let live = true;
    window.friendPi.deliveryView({ reportId, taskId, runId, preview: { version, page, thumbnails:withThumbnails && !thumbnails } }).then(next => {
      if (!live) return;
      const matches = next.documents.filter(d => d.role === 'result' && !d.earlier &&
        d.path === path && d.version === version && d.sha256 === doc.sha256 && d.pageCount === doc.pageCount);
      const image = matches[0]?.pageImage;
      if (matches.length !== 1 || (image && image.page !== page)) setFetched({ key, denied: true });
      else {
        setFetched({ key, data: image?.data });
        const data = matches[0].thumbnails;
        if (data) setStrip({doc, data});
      }
    }).catch(() => { if (live) setFetched({ key, denied: true }); });
    return () => { live = false; };
  }, [needsImage, doc, key, page, taskId, reportId, runId]);
  const data = initial ?? (fetched?.key === key && fetched.data);
  return {
    pdf, thumbnails, loading: needsImage && fetched?.key !== key, denied: fetched?.key === key && fetched.denied,
    image: pdf && broken !== key && data && data.startsWith('data:image/png;base64,') ? data : undefined,
    fail: () => setBroken(key),
  };
}
