/**
 * "Don't buy cheap lots" (operator 2026-12-24) — the pure half. The engine resolves and prices the
 * next-month contract; these two rules decide whether it is needed and whether it may be used.
 * Evidence and the ₹ figure: MIN_LOT_COST_RUPEES in config.ts.
 */

import { MIN_LOT_COST_RUPEES } from './config';
import type { OptionPlan } from './types';

/** A PRICED lot under the minimum. An unpriced contract is not "cheap" — the engine drops it separately. */
export function isLotTooCheap(option: OptionPlan): boolean {
  return option.premium != null && option.premium.perLotCost < MIN_LOT_COST_RUPEES;
}

/** May the next-month contract replace a too-cheap near-month one? Missing evidence refuses. */
export function nextMonthVerdict(
  option: OptionPlan | null,
  maxSpreadPct: number
): { ok: true } | { ok: false; reason: string } {
  if (!option) return { ok: false, reason: 'no next-month contract' };
  if (!option.premium) return { ok: false, reason: 'no next-month price' };
  if (isLotTooCheap(option)) return { ok: false, reason: 'the next-month lot is too cheap as well' };
  const spread = option.premium.spreadPct;
  if (spread == null || !Number.isFinite(spread)) return { ok: false, reason: 'no next-month order book' };
  if (spread > maxSpreadPct) return { ok: false, reason: `next-month spread ${spread}% is over ${maxSpreadPct}%` };
  return { ok: true };
}
