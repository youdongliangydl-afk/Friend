// Use one Fetch implementation for web tool URLs and the HTTP dispatcher.
// Mixing versions can drop MIME headers or bypass gzip decoding on Node 26.
// Keep native Request objects and injected transports on their own implementation.
// Undici and DOM declare different iterator types for the same headers API.
type Http = Pick<typeof globalThis, 'fetch' | 'Headers' | 'Response'>;
const initialFetch = globalThis.fetch;
function useHost(input: RequestInfo | URL) {
  return input instanceof Request || globalThis.fetch !== initialFetch;
}

// Keep the dependency visible to the packager without loading it on every worker start.
const webHttp = () => import('undici') as unknown as Promise<Http>;
export const webTransport: typeof fetch = async (input, init) =>
  (useHost(input) ? globalThis : await webHttp()).fetch(input, init);

/** Keep the shared public URL / redirect validation while normalizing structured API responses. */
export function structuredTransport(transport?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const { fetch, Headers, Response } = transport || useHost(input) ? globalThis : await webHttp();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    // These endpoints produce machine-readable feeds. Request identity encoding so incorrectly
    // labelled intermediary compression does not turn binary bytes into invalid UTF-8.
    headers.set('accept-encoding', 'identity');
    headers.set('accept', 'application/atom+xml,application/json,application/xml;q=0.9');
    const response = await (transport ?? fetch)(input, { ...init, headers });
    if (!response.ok || !response.body) return response;
    const normalized = new Headers(response.headers);
    if (normalized.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/atom+xml') {
      normalized.set('content-type', 'application/xml');
    }
    // fetch normally decompresses encoded HTTP bodies. Some intermediary responses carry gzip
    // bytes without a usable Content-Encoding header. Inspect only the gzip signature, so we
    // do not double-decompress already decoded responses or accept arbitrary binary payloads.
    const reader = response.body.getReader();
    const prefix: Uint8Array[] = [];
    let prefixLength = 0;
    let finished = false;
    try {
      while (prefixLength < 2) {
        const item = await reader.read();
        if (item.done) {
          finished = true;
          break;
        }
        prefix.push(item.value);
        prefixLength += item.value.byteLength;
      }
    } catch (error) {
      reader.releaseLock();
      throw error;
    }
    const signature = Buffer.concat(prefix.map((chunk) => Buffer.from(chunk))).subarray(0, 2);
    const compressed = signature.length === 2 && signature[0] === 0x1f && signature[1] === 0x8b;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of prefix) controller.enqueue(chunk);
        if (finished) {
          reader.releaseLock();
          controller.close();
        }
      },
      async pull(controller) {
        try {
          const item = await reader.read();
          if (item.done) {
            finished = true;
            reader.releaseLock();
            controller.close();
          } else controller.enqueue(item.value);
        } catch (error) {
          finished = true;
          reader.releaseLock();
          controller.error(error);
        }
      },
      async cancel(reason) {
        if (!finished) {
          finished = true;
          try {
            await reader.cancel(reason);
          } finally {
            reader.releaseLock();
          }
        }
      },
    });
    // The downstream shared fetcher enforces its existing byte limit on decompressed content.
    const body = compressed
      ? stream.pipeThrough(
          new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
        )
      : stream;
    normalized.delete('content-encoding');
    normalized.delete('content-length');
    return new Response(body, { status: response.status, statusText: response.statusText, headers: normalized });
  };
}
