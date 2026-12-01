/**
 * Order-block READ for one trade direction at one price — what the auto-trader
 * sees per pick and per held position (operator 2026-11-19: "AI considers it").
 * ADVISORY ONLY: no gate reads it, and the prompt says so. Zones come from OUR
 * rule set (engine.ts, default 3/3 swings) over the recorded 5-min EQ candles;
 * market structure (BOS / CHoCH) comes from structure.ts sessionStructure — the
 * SAME call the chart makes, under both swing rules. Only bars completed by
 * `asOfMs` are used, so the read never contains a zone or break confirmed later.
 */
import { prisma } from '@/lib/db';
import { FYERS_BUCKET_SEC } from '@/lib/fyers/bucket';
import { invalidBarReason, OB_ALGORITHM_VERSION, type ObBar, type OrderBlock } from './engine';
import { lastTwoBreaks, sessionStructure, type StructureBreak, type StructureBreakRef } from './structure';

const BAR_MS = FYERS_BUCKET_SEC * 1000;
export const OB_SOURCE = 'fyers_candles — 5-min EQ candles recorded by the Fyers poller';

export interface DatedBar extends ObBar {
  date: string;
}

/** `date`'s completed EQ bars (≤ asOfMs) plus the previous recorded session as ATR/pivot warm-up. */
export async function loadObBars(symbol: string, date: string, asOfMs: number): Promise<{ bars: DatedBar[]; skipped: number }> {
  const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(
    `SELECT date, bucketTs, open, high, low, close, volume FROM fyers_candles
      WHERE symbol = ? AND instrument = 'EQ' AND open > 0
        AND date IN (SELECT DISTINCT date FROM fyers_candles
                      WHERE symbol = ? AND instrument = 'EQ' AND date <= ?
                      ORDER BY date DESC LIMIT 2)
      ORDER BY bucketTs ASC`,
    symbol,
    symbol,
    date
  );
  let skipped = 0;
  const bars: DatedBar[] = [];
  for (const r of rows) {
    const startMs = Number(r.bucketTs) * 1000;
    const b: DatedBar = {
      date: String(r.date),
      startMs,
      endMs: startMs + BAR_MS,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume ?? 0),
    };
    // Only COMPLETED bars as of asOf; the recorder also stores the forming bar.
    if (b.endMs > asOfMs) continue;
    if (invalidBarReason(b)) {
      skipped++;
      continue;
    }
    bars.push(b);
  }
  return { bars, skipped };
}

export interface ObZoneRef {
  side: 'bullish' | 'bearish';
  zoneLow: number;
  zoneHigh: number;
  /** % from price to the zone's nearest edge; 0 when price is inside it. */
  distancePct: number;
  state: 'confirmed_active' | 'retested';
  confirmedAt: string;
}

/** Market structure relative to the trade — the latest break of structure today and the one before it. */
export interface ObStructureRead {
  /** Latest break today (null = none yet). BOS = same direction as the break before it; CHoCH = against it. */
  latest: StructureBreakRef | null;
  /** The break before `latest` today (null = `latest` is the first, or there is none). */
  previous: StructureBreakRef | null;
  /** Latest break's side matches the trade direction (bullish = CE); null when there is no break. */
  withTrade: boolean | null;
}

export interface OrderBlockRead {
  algorithmVersion: string;
  /** False = not enough history for ATR yet, so no zone could form. */
  atrReady: boolean;
  /** Nearest live zone ON the trade's side: under price for a CE, over price for a PE. */
  withTrade: ObZoneRef | null;
  /** Nearest live OPPOSITE zone in the trade's path: over price for a CE, under price for a PE. */
  against: ObZoneRef | null;
  /** Price is inside a live zone of this kind right now. */
  insideZone: 'with' | 'against' | null;
  /** Latest of today's with-trade zones broken by a 5-min close (support/resistance gone). */
  brokenWithTrade: { zoneLow: number; zoneHigh: number; at: string } | null;
  /** Market structure (both swing rules, as the chart draws it). Null = not read (caller passed no breaks). */
  structure: ObStructureRead | null;
  /** Plain-English summary for the AI (prices only — no derived statistics). */
  read: string;
}

const hhmm = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(11, 16);
const rupee = (n: number) => `₹${n.toFixed(2)}`;
const pct = (n: number) => `${n.toFixed(2)}%`;

/** Pure: the structure read for a trade direction from today's breaks (time order). */
export function structureForTrade(breaks: readonly StructureBreak[], direction: 'bullish' | 'bearish'): ObStructureRead {
  const { latest, previous } = lastTwoBreaks(breaks);
  return { latest, previous, withTrade: latest ? latest.side === direction : null };
}

/** Pure: one plain-English sentence — prices and IST times only. */
export function structureSentence(s: ObStructureRead): string {
  if (!s.latest) return 'Structure: no break of structure yet today.';
  const say = (r: StructureBreakRef) => `${r.kind} ${r.side === 'bullish' ? 'up' : 'down'} through ${rupee(r.level)} on the ${r.at} candle`;
  const before = s.previous ? `; before it ${say(s.previous)}.` : '; no earlier break today.';
  return `Structure: latest break ${say(s.latest)} (${s.withTrade ? 'with' : 'against'} this trade)${before}`;
}

/**
 * Pure: summarise today's zones relative to a trade direction and a price. `breaks` = today's breaks of
 * structure (sessionStructure); omitted = structure not read (`structure: null`, no sentence).
 */
export function summarizeOrderBlocks(
  blocks: readonly OrderBlock[],
  direction: 'bullish' | 'bearish',
  price: number,
  atrReady: boolean,
  breaks?: readonly StructureBreak[]
): OrderBlockRead {
  const structure = breaks ? structureForTrade(breaks, direction) : null;
  const withStructure = (text: string) => (structure ? `${text} ${structureSentence(structure)}` : text);
  const base = { algorithmVersion: OB_ALGORITHM_VERSION, atrReady, structure };
  if (!atrReady) {
    return {
      ...base,
      withTrade: null,
      against: null,
      insideZone: null,
      brokenWithTrade: null,
      read: withStructure('Not enough 5-min history yet for order blocks.'),
    };
  }
  const tradeSide = direction;
  const oppSide = direction === 'bullish' ? 'bearish' : 'bullish';
  const live = blocks.filter((b) => b.state === 'confirmed_active' || b.state === 'retested');
  const ref = (b: OrderBlock): ObZoneRef => {
    const inside = price >= b.zoneLow && price <= b.zoneHigh;
    const dist = inside ? 0 : price > b.zoneHigh ? ((price - b.zoneHigh) / price) * 100 : ((b.zoneLow - price) / price) * 100;
    return {
      side: b.side,
      zoneLow: b.zoneLow,
      zoneHigh: b.zoneHigh,
      distancePct: Math.round(dist * 100) / 100,
      state: b.state as ObZoneRef['state'],
      confirmedAt: hhmm(b.confirmedAtMs),
    };
  };
  const below = (b: OrderBlock) => b.zoneLow <= price;
  const above = (b: OrderBlock) => b.zoneHigh >= price;
  const nearestBelow = (xs: OrderBlock[]) => xs.filter(below).sort((a, b) => b.zoneHigh - a.zoneHigh)[0];
  const nearestAbove = (xs: OrderBlock[]) => xs.filter(above).sort((a, b) => a.zoneLow - b.zoneLow)[0];
  const withZones = live.filter((b) => b.side === tradeSide);
  const oppZones = live.filter((b) => b.side === oppSide);
  const w = direction === 'bullish' ? nearestBelow(withZones) : nearestAbove(withZones);
  const a = direction === 'bullish' ? nearestAbove(oppZones) : nearestBelow(oppZones);
  const withTrade = w ? ref(w) : null;
  const against = a ? ref(a) : null;
  const insideZone = against?.distancePct === 0 ? 'against' : withTrade?.distancePct === 0 ? 'with' : null;
  const broken = blocks
    .filter((b) => b.side === tradeSide && b.state === 'invalidated' && b.invalidatedAtMs != null)
    .sort((x, y) => (y.invalidatedAtMs ?? 0) - (x.invalidatedAtMs ?? 0))[0];
  const brokenWithTrade = broken
    ? { zoneLow: broken.zoneLow, zoneHigh: broken.zoneHigh, at: hhmm(broken.invalidatedAtMs as number) }
    : null;

  const parts: string[] = [];
  const word = (s: 'bullish' | 'bearish') => (s === 'bullish' ? 'bullish' : 'bearish');
  if (insideZone === 'against' && against) {
    parts.push(`Price is INSIDE a ${word(against.side)} order block ${rupee(against.zoneLow)}–${rupee(against.zoneHigh)} (against this trade).`);
  } else if (against) {
    parts.push(
      `A ${against.state === 'retested' ? 'retested' : 'fresh'} ${word(against.side)} order block ${rupee(against.zoneLow)}–${rupee(against.zoneHigh)} sits ${pct(against.distancePct)} ${direction === 'bullish' ? 'above' : 'below'} price — in this trade's path.`
    );
  }
  if (insideZone === 'with' && withTrade) {
    parts.push(`Price is inside a ${word(withTrade.side)} order block ${rupee(withTrade.zoneLow)}–${rupee(withTrade.zoneHigh)} (with this trade).`);
  } else if (withTrade) {
    parts.push(
      `A ${withTrade.state === 'retested' ? 'retested' : 'fresh'} ${word(withTrade.side)} order block ${rupee(withTrade.zoneLow)}–${rupee(withTrade.zoneHigh)} sits ${pct(withTrade.distancePct)} ${direction === 'bullish' ? 'below' : 'above'} price — with this trade.`
    );
  }
  if (brokenWithTrade) {
    parts.push(
      `The ${word(tradeSide)} zone ${rupee(brokenWithTrade.zoneLow)}–${rupee(brokenWithTrade.zoneHigh)} was broken by a 5-min close at ${brokenWithTrade.at}.`
    );
  }
  if (parts.length === 0) parts.push('No live order blocks near price today.');
  return { ...base, withTrade, against, insideZone, brokenWithTrade, read: withStructure(parts.join(' ')) };
}

/** Best-effort DB-backed read for the scanner; null on any failure (advisory, never blocks). */
export async function orderBlockRead(
  symbol: string,
  date: string,
  direction: 'bullish' | 'bearish',
  price: number | null,
  asOfMs: number = Date.now()
): Promise<OrderBlockRead | null> {
  if (price == null || !Number.isFinite(price) || price <= 0) return null;
  try {
    const { bars } = await loadObBars(symbol, date, asOfMs);
    if (bars.length === 0) return null;
    const dayBars = bars.filter((b) => b.date === date);
    const dayStartMs = dayBars[0]?.startMs ?? Number.POSITIVE_INFINITY;
    const { primary, breaks } = sessionStructure(symbol, OB_SOURCE, bars, dayStartMs);
    const today = primary.blocks.filter((b) => b.confirmedAtMs > dayStartMs);
    return summarizeOrderBlocks(today, direction, price, (primary.atr.at(-1) ?? null) !== null, breaks);
  } catch (error) {
    console.warn(`[OrderBlocks] read failed for ${symbol}: ${(error as Error).message}`);
    return null;
  }
}

/** Direction-free order-block view for a stock snapshot (AI Analysis v2's get_symbol_snapshot). */
export interface ObSnapshot {
  algorithmVersion: string;
  /** False = not enough history for ATR yet, so no zone could form. */
  atrReady: boolean;
  /** HH:MM IST close of the last completed 5-min candle read. */
  asOfIST: string | null;
  /** Today's LIVE zones (default 3/3 swing rule), oldest first. */
  zones: { side: 'bullish' | 'bearish'; zoneLow: number; zoneHigh: number; state: 'confirmed_active' | 'retested'; confirmedAt: string }[];
  /** The last two breaks of structure today (both swing rules, exactly as the chart draws them). */
  structure: { latest: StructureBreakRef | null; previous: StructureBreakRef | null };
}

/** Pure: today's zones + breaks -> the snapshot view. */
export function snapshotOrderBlocks(
  blocks: readonly OrderBlock[],
  breaks: readonly StructureBreak[],
  atrReady: boolean,
  lastBarEndMs: number | null
): ObSnapshot {
  return {
    algorithmVersion: OB_ALGORITHM_VERSION,
    atrReady,
    asOfIST: lastBarEndMs == null ? null : hhmm(lastBarEndMs),
    zones: blocks
      .filter((b) => b.state === 'confirmed_active' || b.state === 'retested')
      .map((b) => ({
        side: b.side,
        zoneLow: b.zoneLow,
        zoneHigh: b.zoneHigh,
        state: b.state as 'confirmed_active' | 'retested',
        confirmedAt: hhmm(b.confirmedAtMs),
      })),
    structure: lastTwoBreaks(breaks),
  };
}

/** Best-effort DB-backed snapshot view; null on any failure or no bars today (advisory, never throws). */
export async function orderBlockSnapshot(symbol: string, date: string, asOfMs: number = Date.now()): Promise<ObSnapshot | null> {
  try {
    const { bars } = await loadObBars(symbol, date, asOfMs);
    const dayBars = bars.filter((b) => b.date === date);
    if (dayBars.length === 0) return null;
    const dayStartMs = dayBars[0].startMs;
    const { primary, breaks } = sessionStructure(symbol, OB_SOURCE, bars, dayStartMs);
    const today = primary.blocks.filter((b) => b.confirmedAtMs > dayStartMs);
    return snapshotOrderBlocks(today, breaks, (primary.atr.at(-1) ?? null) !== null, dayBars.at(-1)?.endMs ?? null);
  } catch (error) {
    console.warn(`[OrderBlocks] snapshot failed for ${symbol}: ${(error as Error).message}`);
    return null;
  }
}
