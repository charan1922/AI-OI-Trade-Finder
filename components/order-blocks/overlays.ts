/**
 * Chart overlays for the 5-min order-block chart: a 9 EMA and the session VWAP. Display only — nothing here
 * feeds a trade, a gate or an AI payload. Pure functions (no React, no chart library) so
 * scripts/verify-chart-overlays.ts can pin the arithmetic.
 */

export interface OverlayBar {
  startMs: number;
  high: number;
  low: number;
  close: number;
  /** Underlying shares traded. */
  volume: number;
}

export interface OverlayPoint {
  startMs: number;
  value: number;
}

/** EMA period for the overlay. */
export const EMA_PERIOD = 9;

/**
 * EMA of the closes, seeded the way TradingView's `ta.ema` is: the first value sits on bar `period` and is the
 * plain average of the first `period` closes; every bar after that is `close × k + previous × (1 − k)` with
 * k = 2 / (period + 1). Fewer than `period` usable bars → no line (an EMA from two candles is not an EMA).
 * Only the bars of the chart's own session are passed in, so on a normal day the line starts on the 9th
 * candle (09:55 IST); it does not borrow yesterday's candles.
 */
export function emaPoints(bars: OverlayBar[], period: number = EMA_PERIOD): OverlayPoint[] {
  const usable = bars.filter((b) => Number.isFinite(b.close) && b.close > 0);
  if (usable.length < period) return [];
  const k = 2 / (period + 1);
  let ema = usable.slice(0, period).reduce((s, b) => s + b.close, 0) / period;
  const out: OverlayPoint[] = [{ startMs: usable[period - 1].startMs, value: ema }];
  for (let i = period; i < usable.length; i++) {
    ema = usable[i].close * k + ema * (1 - k);
    out.push({ startMs: usable[i].startMs, value: ema });
  }
  return out;
}

/**
 * Session VWAP after each bar: cumulative (typical price × volume) ÷ cumulative volume, typical price =
 * (high + low + close) ÷ 3 — the same definition as `sessionVwap()` in lib/signals/indicators.ts. A bar with
 * no volume adds nothing and gets no point; the line starts on the first bar that traded.
 */
export function vwapPoints(bars: OverlayBar[]): OverlayPoint[] {
  const out: OverlayPoint[] = [];
  let pv = 0;
  let v = 0;
  for (const b of bars) {
    if (!(b.high > 0 && b.low > 0 && b.close > 0) || !(b.volume > 0)) continue;
    pv += ((b.high + b.low + b.close) / 3) * b.volume;
    v += b.volume;
    out.push({ startMs: b.startMs, value: pv / v });
  }
  return out;
}
