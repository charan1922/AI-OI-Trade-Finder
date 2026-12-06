/**
 * Trend-flip exit for the position guard (EXIT_ON_STRUCTURE_FLIP in ../config.ts).
 *
 * An open trade exits once a 5-min candle CLOSES through the most recent swing against it after entry:
 * a Call (bullish) on a close below the last swing low, a Put (bearish) on a close above the last swing
 * high. "Swing" and "break" are EXACTLY the chart's — sessionStructure() in lib/order-blocks/structure.ts
 * (both swing rules, closeBreaks + structureBreaks, today's breaks only) on recorded fyers_candles via
 * loadObBars (only bars completed by `nowMs`, so nothing here sees a candle still forming).
 *
 * Missing or unreadable candles never exit: no read, no exit (the spot / premium stops still protect).
 */
import { loadObBars, OB_SOURCE, type DatedBar } from '@/lib/order-blocks/read';
import { sessionStructure, type StructureBreak } from '@/lib/order-blocks/structure';

const hhmm = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(11, 16);

/**
 * Pure: the first break AGAINST the trade whose breaking candle closed strictly after entry and by `nowMs`.
 * `breaks` are in time order (sessionStructure). A break the trade's own way never exits.
 */
export function structureFlipBreak(
  direction: 'bullish' | 'bearish',
  openedAtMs: number,
  breaks: readonly StructureBreak[],
  nowMs: number
): StructureBreak | null {
  if (!Number.isFinite(openedAtMs)) return null;
  const against = direction === 'bullish' ? 'bearish' : 'bullish';
  return breaks.find((b) => b.side === against && b.atMs > openedAtMs && b.atMs <= nowMs) ?? null;
}

/** Pure: the exit reason for a flip, in the chart's words (candle named by its START, as the chart labels it). */
export function describeStructureFlip(b: StructureBreak, closeOfBreakingCandle: number | null, optionType: 'CE' | 'PE'): string {
  const dir = b.side === 'bullish' ? 'up' : 'down';
  const closed = closeOfBreakingCandle == null ? '' : ` (closed ₹${closeOfBreakingCandle.toFixed(2)})`;
  return `trend flip: ${b.kind} ${dir} through ₹${b.price.toFixed(2)} on the ${hhmm(b.startMs)} candle${closed} — against the ${optionType}`;
}

/** Pure, for the guard and the CI fixture: bars (warm-up + session, completed by nowMs) → flip reason or null. */
export function structureFlipFromBars(
  trade: { symbol: string; date: string; direction: 'bullish' | 'bearish'; optionType: 'CE' | 'PE'; openedAt: string | null },
  bars: readonly DatedBar[],
  nowMs: number
): string | null {
  const done = bars.filter((b) => b.endMs <= nowMs);
  const dayStartMs = done.find((b) => b.date === trade.date)?.startMs;
  if (dayStartMs == null || trade.openedAt == null) return null;
  const { breaks } = sessionStructure(trade.symbol, OB_SOURCE, done, dayStartMs);
  const flip = structureFlipBreak(trade.direction, Date.parse(trade.openedAt), breaks, nowMs);
  if (!flip) return null;
  return describeStructureFlip(flip, done[flip.breakBarIndex]?.close ?? null, trade.optionType);
}

// Per-trade throttle: re-read candles at most every `readEveryMs` (a recorded candle lands ~10s after its
// close, so a 30s read acts within ~40s of the close). HMR-hosted like the guard's other per-trade state.
const host = globalThis as unknown as { __structureFlipLastRead?: Map<number, number> };
host.__structureFlipLastRead ??= new Map();
const lastRead = host.__structureFlipLastRead;

/** DB-backed, throttled: the flip reason for an open trade, or null (no flip, too soon to re-read, or no data). */
export async function structureFlipReason(
  trade: { id: number; symbol: string; date: string; direction: 'bullish' | 'bearish'; optionType: 'CE' | 'PE'; openedAt: string | null },
  nowMs: number,
  readEveryMs: number
): Promise<string | null> {
  const prev = lastRead.get(trade.id);
  if (prev != null && nowMs - prev < readEveryMs) return null;
  lastRead.set(trade.id, nowMs);
  const { bars } = await loadObBars(trade.symbol, trade.date, nowMs);
  return structureFlipFromBars(trade, bars, nowMs);
}

/** Drop throttle state for trades no longer open (called by the guard each pass). */
export function pruneStructureFlipState(openIds: ReadonlySet<number>): void {
  for (const id of [...lastRead.keys()]) if (!openIds.has(id)) lastRead.delete(id);
}
