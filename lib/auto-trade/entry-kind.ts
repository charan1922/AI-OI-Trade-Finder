/**
 * How an auto trade got in — stored on its auto_trades row (2026-12-01) so position management can tell an
 * order-block / retest trade from a breakout trade once it is open. The scanner stamps every pick with
 * `entryKind` (lib/trade-suggest/engine.ts) and, for a zone entry, the item behind it (`retest` /
 * `obDoor`); before this the kind died with the scan, and a door-2 long bought under the opening-range high
 * read as a failed breakout from its first minute.
 *
 * Pure (type-only imports) so the CI benches can run it without a DB.
 */
import type { TradeSuggestion } from '@/lib/trade-suggest/types';

export type EntryKind = 'breakout' | 'retest' | 'order-block';

export const ENTRY_KINDS: readonly EntryKind[] = ['breakout', 'retest', 'order-block'];

/** The order-block zone a retest / door-2 trade was planned off, as the scanner's item had it at entry. */
export interface EntryZone {
  side: 'bullish' | 'bearish';
  zoneLow: number;
  zoneHigh: number;
  /** The swing rule door 2 found the zone under. Null for a retest: its watch-list item records no rule. */
  rule: '3/3' | '3/2' | null;
  /** HH:MM IST the zone was confirmed (its breakout candle's close), on the trade's date. */
  zoneConfirmedAt: string;
  /** HH:MM IST of the trigger candle: door 2's confirming candle, or the retest's candle back into the zone. */
  triggerCandleAt: string | null;
  /** The plan's spot stop at entry — the zone's far edge. The live stop is the trade's slSpot. */
  stopSpot: number;
}

export interface EntryProvenance {
  entryKind: EntryKind | null;
  entryZone: EntryZone | null;
  /** Why the kind was NOT recorded although the pick claimed one (never expected: every check below is a
   *  scanner invariant). Null when recorded as the pick says. */
  problem: string | null;
}

const isKind = (v: unknown): v is EntryKind => typeof v === 'string' && (ENTRY_KINDS as readonly string[]).includes(v);

/**
 * Pure: what to store for a pick placed as `optionType`. Records the kind only when the pick proves it — the
 * zone item matches the kind, the symbol, the side, and the plan's stop IS the zone's far edge (the scanner
 * builds a zone plan with retestSpotPlan, slSpot = item.stopSpot). Anything else stores NULL (unknown), never
 * a guess: a wrong kind would steer the exit rule.
 */
export function entryProvenanceForPick(
  pick: Pick<TradeSuggestion, 'symbol' | 'entryKind' | 'retest' | 'obDoor' | 'plan'>,
  optionType: 'CE' | 'PE'
): EntryProvenance {
  const unknown = (problem: string): EntryProvenance => ({ entryKind: null, entryZone: null, problem });
  const kind = pick.entryKind;
  if (!isKind(kind)) return unknown(`pick has no valid entryKind (${String(kind)})`);
  const retest = pick.retest ?? null;
  const obDoor = pick.obDoor ?? null;
  if (kind === 'breakout') {
    return retest || obDoor
      ? unknown('a breakout pick carries a retest / order-block item')
      : { entryKind: 'breakout', entryZone: null, problem: null };
  }
  const item = kind === 'retest' ? retest : obDoor;
  const other = kind === 'retest' ? obDoor : retest;
  if (!item) return unknown(`a ${kind} pick carries no ${kind === 'retest' ? 'retest' : 'obDoor'} item`);
  if (other) return unknown(`a ${kind} pick also carries the other door's item`);
  if (item.symbol !== pick.symbol) return unknown(`${kind} item is for ${item.symbol}, not ${pick.symbol}`);
  if (item.side !== optionType) return unknown(`${kind} item side ${item.side} ≠ the trade's ${optionType}`);
  if (item.status !== 'triggered') return unknown(`${kind} item status is ${item.status}, not triggered`);
  const farEdge = optionType === 'CE' ? item.zoneLow : item.zoneHigh;
  if (!(Number.isFinite(item.zoneLow) && Number.isFinite(item.zoneHigh) && item.zoneLow <= item.zoneHigh)) {
    return unknown(`${kind} zone ${item.zoneLow}–${item.zoneHigh} is not a valid range`);
  }
  // Plan stop may sit BEYOND the far edge: retestSpotPlan floors the stop
  // distance to MIN_RISK_PCT (audit 2026-12-22), so a thin zone's plan stop
  // is further out than the edge. At-or-beyond proves the zone; inside it
  // (or on the wrong side) does not.
  const planStop = pick.plan.slSpot;
  if (planStop == null || !Number.isFinite(planStop)) return unknown(`${kind} pick has no plan stop`);
  const planBeyondEdge = optionType === 'CE' ? planStop <= farEdge : planStop >= farEdge;
  if (item.stopSpot !== farEdge || !planBeyondEdge) {
    return unknown(`${kind} plan stop ${planStop} is not at/beyond the zone's far edge ${farEdge}`);
  }
  return {
    entryKind: kind,
    entryZone: {
      side: optionType === 'CE' ? 'bullish' : 'bearish',
      zoneLow: item.zoneLow,
      zoneHigh: item.zoneHigh,
      rule: kind === 'order-block' && obDoor ? obDoor.rule : null,
      zoneConfirmedAt: item.zoneConfirmedAt,
      triggerCandleAt: kind === 'order-block' && obDoor ? obDoor.confirmedBy : (retest?.triggeredAt ?? null),
      stopSpot: item.stopSpot,
    },
    problem: null,
  };
}

/** Pure: rebuild the stored kind + zone from an auto_trades row (anything unrecognised reads as NULL). */
export function entryKindFromRow(r: Record<string, unknown>): { entryKind: EntryKind | null; entryZone: EntryZone | null } {
  const entryKind = isKind(r.entryKind) ? r.entryKind : null;
  const num = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const side: EntryZone['side'] | null =
    r.entryZoneSide === 'bullish' ? 'bullish' : r.entryZoneSide === 'bearish' ? 'bearish' : null;
  const rule: EntryZone['rule'] = r.entryZoneRule === '3/3' ? '3/3' : r.entryZoneRule === '3/2' ? '3/2' : null;
  const zoneLow = num(r.entryZoneLow);
  const zoneHigh = num(r.entryZoneHigh);
  const stopSpot = num(r.entryZoneStopSpot);
  const zoneConfirmedAt = r.entryZoneConfirmedAt == null ? null : String(r.entryZoneConfirmedAt);
  const entryZone: EntryZone | null =
    (entryKind === 'retest' || entryKind === 'order-block') &&
    side != null &&
    zoneLow != null &&
    zoneHigh != null &&
    stopSpot != null &&
    zoneConfirmedAt != null
      ? {
          side,
          zoneLow,
          zoneHigh,
          rule,
          zoneConfirmedAt,
          triggerCandleAt: r.entryTriggerCandleAt == null ? null : String(r.entryTriggerCandleAt),
          stopSpot,
        }
      : null;
  return { entryKind, entryZone };
}

const rs = (n: number) => `₹${n.toFixed(2)}`;

/** Pure: the stored kind in plain words. NULL reads as "not recorded", never as a breakout. */
export function describeEntryKind(t: { entryKind?: EntryKind | null; entryZone?: EntryZone | null }): string {
  const kind = t.entryKind ?? null;
  if (kind == null) {
    return 'Entry kind not recorded (trades opened before entry kinds were stored do not carry it) — unknown; do not assume it was a breakout.';
  }
  if (kind === 'breakout') return 'Breakout entry (the TF selector\'s opening-range breakout).';
  const label = kind === 'retest' ? 'Order-block RETEST entry' : 'Order-block entry (door 2)';
  const z = t.entryZone ?? null;
  if (z == null) return `${label}; its zone was not recorded.`;
  const trigger = z.triggerCandleAt
    ? `, ${kind === 'retest' ? 'retest candle' : 'confirming candle'} ${z.triggerCandleAt} IST`
    : '';
  return (
    `${label}: ${z.side} zone ${rs(z.zoneLow)}–${rs(z.zoneHigh)}${z.rule ? ` (${z.rule} rule)` : ''}, confirmed ` +
    `${z.zoneConfirmedAt} IST${trigger}; planned stop ${rs(z.stopSpot)}, the zone's far edge.`
  );
}

/** The entry-kind fields for a trade a reader serves — placed FIRST so a size-capped read keeps them. */
export function entryKindFields(t: { entryKind?: EntryKind | null; entryZone?: EntryZone | null }): {
  entryKind: EntryKind | null;
  entryKindRead: string;
  entryZone: EntryZone | null;
} {
  return { entryKind: t.entryKind ?? null, entryKindRead: describeEntryKind(t), entryZone: t.entryZone ?? null };
}
