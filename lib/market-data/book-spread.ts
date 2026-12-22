/**
 * Bid/ask spread as a % of the mid price — the ONE formula every reader uses
 * (Fyers depth for the scanner, the futures book and the batched quote
 * snapshots on /live). Pure, no I/O.
 *
 * Returns null unless both sides are real prices: finite, bid > 0 and
 * ask >= bid. Fyers returns 0 for a side with no resting order, and a crossed
 * or one-sided book has no meaningful spread — null means "unknown", never
 * "tight".
 */
export function bookSpreadPct(bid: number | null | undefined, ask: number | null | undefined): number | null {
  if (bid == null || ask == null || !Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  if (bid <= 0 || ask < bid) return null;
  return ((ask - bid) / ((ask + bid) / 2)) * 100;
}

/** bookSpreadPct rounded to 3 decimals for display (e.g. 0.123%). */
export function bookSpreadPctRounded(bid: number | null | undefined, ask: number | null | undefined): number | null {
  const pct = bookSpreadPct(bid, ask);
  return pct == null ? null : Math.round(pct * 1000) / 1000;
}
