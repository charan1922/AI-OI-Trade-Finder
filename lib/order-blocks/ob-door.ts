/**
 * Door 2 — the ORDER-BLOCK entry (operator 2026-12-01: "after the order block, a bullish candle after
 * that — strong confirmation — the app should take this trade").
 *
 * A second way in, beside the TF selector's breakout picks (door 1) and the retest watch-list. A name
 * qualifies through the SAME TF selector with the chart-timing checks switched off
 * (OB_DOOR_TF_SELECTOR_CONFIG: no ORB, no TF beacon, no "not extended", no "don't chase", no
 * "move started"); the TF participation checks — still climbing, moving, options pool, in the OI /
 * Most Active list — all still apply. CODE detects the trigger; the AI only confirms.
 *
 * The trigger, in order:
 *   1. an order block on the trade's side (bullish for a CE, bearish for a PE), confirmed today inside
 *      the auto-trade entry window, under the 3/3 swing rule OR the 3/2 rule (OB_DOOR_RULES) — 3/2 is
 *      what caught BOSCHLTD 2026-11-30 (3/3 confirmed no swing high from 09:15 to 11:40 that day);
 *   2. the NEXT 5-min candle after the breakout candle closes the trade's way (green for a CE, red for a
 *      PE) — the confirmation;
 *   3. entry only at the first scan after that candle closes (one bar length), and only while price has
 *      not reached the stop. No late entries.
 *
 * No invented numbers (operator 2026-11-19 rule): the window is the runtime entry window, the stop is the
 * zone's far edge (as for retests), the target is TARGET_RR, a bar is FYERS_BUCKET_SEC long, and the two
 * swing rules are the engine's own default (3/3) and the 3/2 variant measured in
 * scripts/measure-ob-veto-breakouts.ts. The breakout-candle strength stays the engine default.
 *
 * Evidence, recorded honestly (scripts/replay-tf-selector.ts, REPLAY_OB_DOOR, 10 sessions 2026-10-28 ..
 * 2026-11-30, spot only): ONE signal — BOSCHLTD 2026-11-30, +2.33R; its real 51500 CE went ₹1,565.80 →
 * ₹1,897.80 within 10 minutes. One trade is not proof: judge door 2 forward on paper by its own trades
 * (entryKind 'order-block').
 */
import { FYERS_BUCKET_SEC } from '@/lib/fyers/bucket';
import { TARGET_RR } from '@/lib/trade-suggest/config';
import { replayOrderBlocks, type ObBar, type ObConfig, type OrderBlock } from './engine';
import { loadObBars, OB_SOURCE } from './read';
import type { RetestWindow } from './retest';
import { OB_SWING_RULES } from './structure';

const BAR_MS = FYERS_BUCKET_SEC * 1000;
const IST_MS = 19_800_000;
const hhmm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);
const minuteOf = (ms: number) => {
  const d = new Date(ms + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const rs = (n: number) => `₹${n.toFixed(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** The two swing rules door 2 reads, in order of preference — the SAME definition market structure reads
 *  (structure.ts OB_SWING_RULES), so the chart, the AI reads and door 2 share one 3/3 and one 3/2 rule. */
export const OB_DOOR_RULES: readonly { label: '3/3' | '3/2'; config: ObConfig }[] = OB_SWING_RULES;

export type ObDoorStatus = 'waiting' | 'triggered' | 'no-confirmation' | 'missed' | 'broken' | 'expired';

export interface ObDoorItem {
  symbol: string;
  side: 'CE' | 'PE';
  rule: '3/3' | '3/2';
  zoneLow: number;
  zoneHigh: number;
  /** HH:MM IST the zone was confirmed (the breakout candle's close). */
  zoneConfirmedAt: string;
  /** Spot stop: the zone's far edge. */
  stopSpot: number;
  status: ObDoorStatus;
  /** HH:MM IST of the confirmation candle, once it has closed the trade's way. */
  confirmedBy: string | null;
  ltp: number | null;
  /** The plain call — what to do and at what levels. */
  call: string;
}

/**
 * Pure: door 2's verdict for one zone. `dayBars` = this session's COMPLETED bars at `nowMs`, oldest first.
 */
export function obDoorItem(
  symbol: string,
  side: 'CE' | 'PE',
  rule: '3/3' | '3/2',
  zone: OrderBlock,
  dayBars: readonly ObBar[],
  ltp: number | null,
  nowMs: number,
  window: RetestWindow
): ObDoorItem {
  const ce = side === 'CE';
  const stopSpot = ce ? zone.zoneLow : zone.zoneHigh;
  const zoneTxt = `${ce ? 'bullish' : 'bearish'} order block ${rs(zone.zoneLow)}–${rs(zone.zoneHigh)} (${rule}, ${hhmm(zone.confirmedAtMs)})`;
  const base = {
    symbol,
    side,
    rule,
    zoneLow: zone.zoneLow,
    zoneHigh: zone.zoneHigh,
    zoneConfirmedAt: hhmm(zone.confirmedAtMs),
    stopSpot,
    ltp,
    confirmedBy: null as string | null,
  };
  if (zone.state === 'invalidated') {
    return { ...base, status: 'broken', call: `${symbol}: ${zoneTxt} broken by a 5-min close — no entry.` };
  }
  if (zone.state === 'expired') {
    return { ...base, status: 'expired', call: `${symbol}: ${zoneTxt} expired at session end.` };
  }
  // The confirmation candle is the NEXT bar after the breakout candle — the one starting when the zone confirmed.
  const next = dayBars.find((b) => b.startMs === zone.confirmedAtMs);
  if (next == null) {
    if (minuteOf(zone.confirmedAtMs) >= window.endMin) {
      return { ...base, status: 'expired', call: `${symbol}: ${zoneTxt} formed at the end of the entry window — no entry.` };
    }
    return { ...base, status: 'waiting', call: `${symbol}: ${zoneTxt} — waiting for the next 5-min candle to close the trade's way.` };
  }
  const confirms = ce ? next.close > next.open : next.close < next.open;
  if (!confirms) {
    return {
      ...base,
      status: 'no-confirmation',
      call: `${symbol}: ${zoneTxt} — the next candle (${hhmm(next.startMs)}) closed ${ce ? 'red or flat' : 'green or flat'}, not ${ce ? 'green' : 'red'}: no entry.`,
    };
  }
  const confirmedBy = hhmm(next.startMs);
  if (minuteOf(next.startMs) >= window.endMin) {
    return { ...base, confirmedBy, status: 'expired', call: `${symbol}: ${zoneTxt} confirmed only after the entry window — no entry.` };
  }
  if (nowMs - next.endMs > BAR_MS) {
    return { ...base, confirmedBy, status: 'missed', call: `${symbol}: ${zoneTxt} confirmed by the ${confirmedBy} candle; that chance has passed — no late entry.` };
  }
  if (ltp == null || !Number.isFinite(ltp)) {
    return { ...base, confirmedBy, status: 'missed', call: `${symbol}: ${zoneTxt} confirmed by the ${confirmedBy} candle but no live price — no entry.` };
  }
  if (ce ? ltp <= stopSpot : ltp >= stopSpot) {
    return { ...base, confirmedBy, status: 'broken', call: `${symbol}: price ${rs(ltp)} is already at/through the stop ${rs(stopSpot)} — no entry.` };
  }
  const target = round2(ltp + (ce ? 1 : -1) * TARGET_RR * Math.abs(ltp - stopSpot));
  return {
    ...base,
    confirmedBy,
    status: 'triggered',
    call:
      `${symbol}: TRIGGERED — ${zoneTxt}, confirmed by the ${confirmedBy} candle. BUY ${side} now at about ${rs(ltp)}; ` +
      `stop ${rs(stopSpot)} (the zone's ${ce ? 'low' : 'high'}); target ${rs(target)} (${TARGET_RR}R).`,
  };
}

/** Pure: the latest zone on the trade's side confirmed today inside the entry window, for one rule's blocks. */
export function pickObDoorZone(
  blocks: readonly OrderBlock[],
  side: 'CE' | 'PE',
  dayStartMs: number,
  window: RetestWindow
): OrderBlock | null {
  const want = side === 'CE' ? 'bullish' : 'bearish';
  return (
    blocks
      .filter((b) => {
        const m = minuteOf(b.confirmedAtMs);
        return b.side === want && b.confirmedAtMs > dayStartMs && m >= window.startMin && m <= window.endMin;
      })
      .sort((a, b) => b.confirmedAtMs - a.confirmedAtMs)[0] ?? null
  );
}

/**
 * Pure: door 2 for one name from its warm-up + session bars (completed by `nowMs`). Reads each rule in
 * OB_DOOR_RULES order and returns the first TRIGGERED item, else the 3/3 item, else the 3/2 one, else null.
 */
export function obDoorForBars(
  symbol: string,
  side: 'CE' | 'PE',
  bars: readonly (ObBar & { date: string })[],
  date: string,
  ltp: number | null,
  nowMs: number,
  window: RetestWindow
): ObDoorItem | null {
  const dayBars = bars.filter((b) => b.date === date);
  if (dayBars.length === 0) return null;
  const dayStart = dayBars[0].startMs;
  const items: ObDoorItem[] = [];
  for (const rule of OB_DOOR_RULES) {
    const state = replayOrderBlocks(symbol, OB_SOURCE, bars, rule.config);
    const zone = pickObDoorZone(state.blocks, side, dayStart, window);
    if (zone) items.push(obDoorItem(symbol, side, rule.label, zone, dayBars, ltp, nowMs, window));
  }
  return items.find((i) => i.status === 'triggered') ?? items[0] ?? null;
}

/** Best-effort DB-backed door 2 for the scanner's eligible names (recorded candles only, no extra Fyers calls). */
export async function buildObDoorList(
  names: readonly { symbol: string; side: 'CE' | 'PE' }[],
  date: string,
  nowMs: number,
  ltpBySymbol: ReadonlyMap<string, number | null>,
  window: RetestWindow
): Promise<ObDoorItem[]> {
  const out: ObDoorItem[] = [];
  for (const { symbol, side } of names) {
    try {
      const { bars } = await loadObBars(symbol, date, nowMs);
      const item = obDoorForBars(symbol, side, bars, date, ltpBySymbol.get(symbol) ?? null, nowMs, window);
      if (item) out.push(item);
    } catch (error) {
      console.warn(`[ObDoor] ${symbol}: ${(error as Error).message}`);
    }
  }
  return out;
}
