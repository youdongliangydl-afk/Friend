import type { SourceDocument } from './delivery-source';

export type DeliveryRef = { reportId: string; taskId: string; runId: string };
export type DeliveryDocument = SourceDocument & {
  earlier?: boolean;
  sha256?: string;
  previousVersion?: string;
  pageCount?: number;
  previewLabel?: string;
  thumbnails?: Record<number, string>;
  pageImage?: {page:number;data:string};
  reason?: string;
};
export type DeliveryContent = {
  documents: DeliveryDocument[];
  body?: { version: string; text: string };
};
export type DeliveryView = DeliveryContent & {
  previous?: DeliveryContent;
  canRework: boolean;
  limitation?: string;
};
export type DeliveryReworkInput = DeliveryRef & {
  note: string;
  target:
    | { kind: 'page'; version: string; page: number }
    | { kind: 'row'; version: string; sheet?: string; row: number }
    | { kind: 'body'; version: string; start: number; end: number; text: string };
};
