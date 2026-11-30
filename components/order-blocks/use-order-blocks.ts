'use client';

/**
 * Fetches /api/order-blocks for one symbol + session. Safe to drive from changing inputs (a history page
 * switching dates, a replay scrubbing `asOf`): every response is tagged with the URL it answers, so a
 * slow reply for an old date can never be shown for the new one, and in-flight requests are aborted.
 * Pass `null` to fetch nothing. `refreshMs` re-polls while mounted (live use), keeping the last good
 * data on screen during and after a failed refresh.
 */
import { useEffect, useState } from 'react';
import { type OrderBlocksData, type OrderBlocksQuery, type OrderBlocksResponse, orderBlocksUrl } from '@/lib/order-blocks/api';

export interface UseOrderBlocksResult {
  data: OrderBlocksData | null;
  /** Last fetch error for the CURRENT query (data may still hold the previous good answer). */
  error: string | null;
  /** True until the first answer for the current query arrives. */
  loading: boolean;
}

/** Same candles, zones and read? `asOf` is the request time, so it differs on every call and is ignored. */
function sameContent(a: OrderBlocksData, b: OrderBlocksData): boolean {
  return JSON.stringify({ ...a, asOf: '' }) === JSON.stringify({ ...b, asOf: '' });
}

interface Settled {
  url: string;
  data: OrderBlocksData | null;
  error: string | null;
}

export function useOrderBlocks(query: OrderBlocksQuery | null, opts: { refreshMs?: number } = {}): UseOrderBlocksResult {
  const url = query ? orderBlocksUrl(query) : null;
  const refreshMs = opts.refreshMs && opts.refreshMs > 0 ? opts.refreshMs : null;
  const [settled, setSettled] = useState<Settled | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!url || !refreshMs) return;
    const t = setInterval(() => setTick((n) => n + 1), refreshMs);
    return () => clearInterval(t);
  }, [url, refreshMs]);

  useEffect(() => {
    if (!url) return;
    const ctrl = new AbortController();
    fetch(url, { cache: 'no-store', signal: ctrl.signal })
      .then(async (res) => {
        const j = (await res.json().catch(() => null)) as OrderBlocksResponse | null;
        if (ctrl.signal.aborted) return;
        if (res.ok && j?.success) {
          // A refresh that brings nothing new keeps the SAME object, so the chart is not rebuilt (zoom kept).
          setSettled((prev) =>
            prev && prev.url === url && prev.error === null && prev.data && sameContent(prev.data, j.data)
              ? prev
              : { url, data: j.data, error: null }
          );
        } else {
          const error = j && !j.success ? j.error : `HTTP ${res.status}`;
          setSettled((prev) => ({ url, data: prev?.url === url ? prev.data : null, error }));
        }
      })
      .catch((err: Error) => {
        if (ctrl.signal.aborted) return;
        setSettled((prev) => ({ url, data: prev?.url === url ? prev.data : null, error: err.message }));
      });
    return () => ctrl.abort();
  }, [url, tick]);

  const current = settled && settled.url === url ? settled : null;
  return { data: current?.data ?? null, error: current?.error ?? null, loading: url !== null && current === null };
}
