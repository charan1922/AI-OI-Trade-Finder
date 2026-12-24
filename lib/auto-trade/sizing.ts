/**
 * 1 or 2 lots for an entry (operator 2026-12-18). Pure arithmetic, so code decides it and the AI only
 * reports it. This never refuses a trade: whenever 2 lots do not fit, or an input is missing, the entry
 * is 1 lot and risk/gates.ts judges that 1 lot as before.
 */

import { TWO_LOT_MAX_COST_RUPEES } from './config';

export interface LotSizingInput {
  /** One lot at the ask. */
  perLotCost: number | null;
  lotSize: number | null;
  /** Units offered at the best ask. */
  askQty: number | null;
  deployedRupees: number;
  maxCapitalRupees: number;
  openLots: number;
  maxOpenLots: number;
  /** Today's realized P&L. No doubling up on a day already in loss. */
  dailyRealizedPnl: number;
  /** Null = the venue gave no balance; the gate decides what that means for 1 lot. */
  brokerFundsAvailable: number | null;
}

export function chooseEntryLots(x: LotSizingInput): { lots: 1 | 2; reason: string } {
  const one = (reason: string) => ({ lots: 1 as const, reason: `1 lot: ${reason}` });
  const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  if (x.perLotCost == null || !(x.perLotCost > 0) || x.lotSize == null || !(x.lotSize > 0)) {
    return one('the lot cannot be priced');
  }
  const cost = x.perLotCost * 2;
  // Written as !(fits) so a NaN anywhere falls to 1 lot.
  if (!(cost <= TWO_LOT_MAX_COST_RUPEES)) return one(`2 lots cost ${rupees(cost)}, over ${rupees(TWO_LOT_MAX_COST_RUPEES)}`);
  if (!(x.dailyRealizedPnl >= 0)) return one('today is already in loss');
  if (!(x.openLots + 2 <= x.maxOpenLots)) return one(`2 more would pass the ${x.maxOpenLots} open-lot limit`);
  if (!(x.deployedRupees + cost <= x.maxCapitalRupees)) return one('2 lots do not fit the free capital');
  if (x.brokerFundsAvailable != null && !(cost <= x.brokerFundsAvailable)) return one('2 lots do not fit the broker balance');
  if (x.askQty == null || !(x.askQty >= x.lotSize * 2)) return one('fewer than 2 lots are offered at the ask');
  return { lots: 2, reason: `2 lots: together they cost ${rupees(cost)}` };
}
