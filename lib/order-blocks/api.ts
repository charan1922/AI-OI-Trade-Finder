/**
 * The /api/order-blocks contract — ONE definition shared by the route (which is type-checked against it)
 * and every client (components/order-blocks). Types only + a pure URL builder: safe to import from client
 * code (the `import type`s below are erased, so nothing from the DB layer reaches the browser bundle).
 */
import type { ObBar, ObConfig, ObSide, OrderBlock } from './engine';
import type { OrderBlockRead } from './read';

/** Trade direction the nearest-zone summary is read for: 'bullish' = a Call, 'bearish' = a Put. */
export type ObDirection = ObSide;

export interface OrderBlocksQuery {
  symbol: string;
  /** Session date, YYYY-MM-DD (IST). Any recorded date works — today or history. */
  date: string;
  /** Replay point: only bars completed by then and zones confirmed by then. "YYYY-MM-DD HH:MM:SS" IST or ISO.
   *  Omitted = everything recorded so far (today) / the whole session (past dates). */
  asOf?: string;
  /** Adds `summary`: nearest live zones with / against this direction. */
  direction?: ObDirection;
}

/** The break of structure behind one zone: the swing level price closed through, drawn from the swing
 *  candle to the breakout candle (both bar START times; the swing may sit before today's first bar). */
export interface ObBosLine {
  blockId: string;
  side: ObSide;
  /** Which swing rule found it — the engine default ('3/3') or door 2's extra rule ('3/2'). */
  rule: '3/3' | '3/2';
  price: number;
  fromMs: number;
  toMs: number;
}

/** Nearest-zone read measured from the LAST COMPLETED 5-min close (`price`, at `priceAtMs`). */
export interface OrderBlocksSummary extends OrderBlockRead {
  price: number;
  priceAtMs: number;
}

export interface OrderBlocksData {
  symbol: string;
  date: string;
  /** ISO time the replay was cut at. */
  asOf: string;
  /** DELAYED = today, market open: recorded candles, each stored ~10 s after it closes, so the newest
   *  completed bar is at most ~5 min behind live. CLOSED = today, after the close (the session is over,
   *  nothing is late). HISTORICAL = a past session. */
  label: 'DELAYED' | 'CLOSED' | 'HISTORICAL';
  source: string;
  algorithmVersion: string;
  config: ObConfig;
  /** Bars of the previous recorded session used only to warm up ATR and swings. */
  warmupBars: number;
  /** Recorded bars rejected as malformed. */
  skippedBars: number;
  /** False = not enough history for ATR yet, so no zone could form. */
  atrReady: boolean;
  /** The session's completed 5-min bars (warm-up excluded). */
  bars: ObBar[];
  /** Zones confirmed during this session (the engine default rule, 3/3). */
  blocks: OrderBlock[];
  /** Extra zones that ONLY door 2's 3/2 swing rule finds (OB_DOOR_RULES) — drawn lighter, so every door-2
   *  entry has its zone on the chart. Never in `summary`. Absent from older responses. */
  variantBlocks?: OrderBlock[];
  /** One BOS line per zone in `blocks` and `variantBlocks`. Absent from older responses. */
  bos?: ObBosLine[];
  /** Present only when `direction` was requested and the session has bars. */
  summary: OrderBlocksSummary | null;
}

export type OrderBlocksResponse = { success: true; data: OrderBlocksData } | { success: false; error: string };

export function orderBlocksUrl(q: OrderBlocksQuery): string {
  const p = new URLSearchParams({ symbol: q.symbol, date: q.date });
  if (q.asOf) p.set('asOf', q.asOf);
  if (q.direction) p.set('direction', q.direction);
  return `/api/order-blocks?${p}`;
}
