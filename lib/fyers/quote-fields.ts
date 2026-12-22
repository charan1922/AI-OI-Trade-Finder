/**
 * Parse one entry of a Fyers v3 `quotes` response (`d[i].v`). Pure, no I/O.
 *
 * Field names per the Fyers v3 Quotes docs
 * (https://fyers.in/api-docs/v3/api/market-data/quotes/): `lp` last traded
 * price, `open_price` / `high_price` / `low_price` (the day so far),
 * `prev_close_price`, `volume`, and `bid` / `ask` — the best bid and best ask
 * PRICES. The same call already returns bid/ask, so reading them costs no
 * extra request against the Standard-plan data budget.
 *
 * Every number must be finite and > 0, else it is null (Fyers sends 0 for a
 * value it does not have). Not yet confirmed on a live market-hours response
 * whether Fyers fills bid/ask for NSE equities in this batched call — if it
 * sends 0, they simply stay null and /live keeps saying "not checked".
 */
export interface FyersQuoteFields {
  ltp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  volume: number | null;
  bid: number | null;
  ask: number | null;
}

const positive = (x: unknown): number | null => {
  const n = Number(x);
  return x != null && Number.isFinite(n) && n > 0 ? n : null;
};

/** Null when there is no usable last price (the row is then skipped). */
export function parseFyersQuoteValue(v: Record<string, unknown> | null | undefined): FyersQuoteFields | null {
  if (!v) return null;
  const ltp = positive(v.lp);
  if (ltp == null) return null;
  return {
    ltp,
    open: positive(v.open_price),
    high: positive(v.high_price),
    low: positive(v.low_price),
    prevClose: positive(v.prev_close_price),
    volume: positive(v.volume),
    bid: positive(v.bid),
    ask: positive(v.ask),
  };
}
