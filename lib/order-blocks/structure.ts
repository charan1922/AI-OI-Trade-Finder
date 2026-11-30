/**
 * Market structure for the chart: BOS vs CHoCH (operator 2026-12-01, display only — never read by a gate).
 *
 *   BOS   (break of structure)  — a break in the SAME direction as the previous break: the trend continues.
 *   CHoCH (change of character) — a break AGAINST the previous break's direction: the trend may be turning.
 *
 * Matches the two reference implementations checked on 2026-12-01:
 *   - LuxAlgo "Smart Money Concepts" (TradingView): `ta.crossover(close, top)` → label = trend < 0 ? 'CHoCH'
 *     : 'BOS', then trend := 1 (mirror for a cross under a swing low); a crossed swing is not used again.
 *   - joshyattridge/smart-money-concepts `bos_choch(close_break=True)`: the break is a candle CLOSE beyond the
 *     swing level; CHoCH is the break that goes against the prior swing sequence.
 * So a break is a plain CLOSE through the swing level — NO candle-strength test. (The order-block engine's
 * own breaks also require a strong candle; that is the ORDER-BLOCK rule, not the structure rule, and
 * labelling only those missed ordinary breaks such as HAL 2026-11-27 10:05.)
 *
 * Swings come from the order-block engine (lib/order-blocks/engine.ts): a swing is usable from the close of
 * the bar that confirmed it (`knownAtMs`), so nothing here sees the future. Pure: no I/O.
 */
import type { ObBar, ObPivot, ObSide } from './engine';

/** A close through a swing level, before labelling. Bar indices point into the bars the swings came from. */
export interface CloseBreak {
  side: ObSide;
  /** The swing level closed through. */
  price: number;
  pivotBarIndex: number;
  breakBarIndex: number;
  /** The breaking candle's close (its endMs). */
  atMs: number;
}

export interface StructureBreak extends CloseBreak {
  kind: 'BOS' | 'CHoCH';
  /** The swing rule whose swings it broke ('3/3' kept when both rules saw the same break). */
  rule: '3/3' | '3/2';
}

/** Price resolution of comparisons — one paisa, as the engine (OB_DEFAULT_CONFIG.tickSize). */
const paise = (p: number) => Math.round(p * 100);

/**
 * Pure: every close through a swing level. At bar i the candidate on each side is the MOST RECENT swing known
 * by the close of bar i-1, unless it was already crossed; it breaks when the previous close was at/below
 * (low side: at/above) the level and this close is beyond it — LuxAlgo's crossover/crossunder.
 */
export function closeBreaks(bars: readonly ObBar[], highs: readonly ObPivot[], lows: readonly ObPivot[]): CloseBreak[] {
  const out: CloseBreak[] = [];
  const spent = new Set<ObPivot>();
  // The MOST RECENT swing known by then — never an older one: once it is crossed, nothing breaks on that side
  // until a new swing forms (LuxAlgo's top_y / top_cross).
  const latest = (list: readonly ObPivot[], knownBy: number) => {
    let best: ObPivot | null = null;
    for (const p of list) {
      if (p.knownAtMs > knownBy) continue;
      if (best == null || p.barIndex > best.barIndex) best = p;
    }
    return best != null && !spent.has(best) ? best : null;
  };
  for (let i = 1; i < bars.length; i++) {
    const knownBy = bars[i - 1].endMs;
    const prev = paise(bars[i - 1].close);
    const close = paise(bars[i].close);
    const sh = latest(highs, knownBy);
    if (sh && prev <= paise(sh.price) && close > paise(sh.price)) {
      spent.add(sh);
      out.push({ side: 'bullish', price: sh.price, pivotBarIndex: sh.barIndex, breakBarIndex: i, atMs: bars[i].endMs });
    }
    const sl = latest(lows, knownBy);
    if (sl && prev >= paise(sl.price) && close < paise(sl.price)) {
      spent.add(sl);
      out.push({ side: 'bearish', price: sl.price, pivotBarIndex: sl.barIndex, breakBarIndex: i, atMs: bars[i].endMs });
    }
  }
  return out;
}

/**
 * Label breaks from one or more swing rules over the SAME bars, in time order. Both rules are read together
 * (the 3/3 default and door 2's 3/2) so a break only one rule sees still sets the trend. The same candle
 * breaking the same way counts once — the first source wins, so pass the default rule first.
 */
export function structureBreaks(sources: readonly { rule: '3/3' | '3/2'; breaks: readonly CloseBreak[] }[]): StructureBreak[] {
  const all = sources.flatMap((src, order) => src.breaks.map((b) => ({ ...b, rule: src.rule, order })));
  all.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
  const seen = new Set<string>();
  const out: StructureBreak[] = [];
  let prev: ObSide | null = null;
  for (const { order, ...b } of all) {
    void order;
    const key = `${b.breakBarIndex}:${b.side}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...b, kind: prev != null && b.side !== prev ? 'CHoCH' : 'BOS' });
    prev = b.side;
  }
  return out;
}
