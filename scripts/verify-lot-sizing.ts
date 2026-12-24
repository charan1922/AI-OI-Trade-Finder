/** Pure checks for the two lot rules (operator 2026-12-24): no lot under ₹18,000, and 1 or 2 lots per entry. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chooseEntryLots, type LotSizingInput } from '../lib/auto-trade/sizing';
import { TWO_LOT_MAX_COST_RUPEES } from '../lib/auto-trade/config';
import { AUTO_TRADER_SYSTEM } from '../lib/auto-trade/decision/system-prompt';
import { MIN_LOT_COST_RUPEES } from '../lib/trade-suggest/config';
import { isLotTooCheap, nextMonthVerdict } from '../lib/trade-suggest/min-lot-cost';
import type { OptionPlan } from '../lib/trade-suggest/types';

assert.equal(MIN_LOT_COST_RUPEES, 18_000);
assert.equal(TWO_LOT_MAX_COST_RUPEES, 55_000);

// ── 1 or 2 lots ──
const base: LotSizingInput = {
  perLotCost: 22_425,
  lotSize: 325,
  askQty: 650,
  deployedRupees: 0,
  maxCapitalRupees: 100_000,
  openLots: 0,
  maxOpenLots: 3,
  dailyRealizedPnl: 0,
  brokerFundsAvailable: 100_000,
};
const lots = (patch: Partial<LotSizingInput>) => chooseEntryLots({ ...base, ...patch }).lots;
assert.equal(lots({}), 2);
assert.equal(lots({ perLotCost: 27_500 }), 2, 'exactly ₹55,000 for two is allowed');
assert.equal(lots({ perLotCost: 27_500.01 }), 1, 'a rupee over is one lot');
assert.equal(lots({ dailyRealizedPnl: -1 }), 1, 'day in loss');
assert.equal(lots({ openLots: 1 }), 2, '1 open + 2 = the cap of 3');
assert.equal(lots({ openLots: 2 }), 1, 'would pass the open-lot cap');
assert.equal(lots({ deployedRupees: 60_000 }), 1, 'does not fit free capital');
assert.equal(lots({ brokerFundsAvailable: 40_000 }), 1, 'does not fit the broker balance');
assert.equal(lots({ brokerFundsAvailable: null }), 2, 'an unknown balance is left to the gate');
assert.equal(lots({ askQty: 649 }), 1, 'fewer than 2 lots offered');
// Anything missing or corrupt means one lot, never two.
for (const patch of [
  { perLotCost: null },
  { perLotCost: Number.NaN },
  { perLotCost: 0 },
  { lotSize: null },
  { askQty: null },
  { dailyRealizedPnl: Number.NaN },
  { deployedRupees: Number.NaN },
  { openLots: Number.NaN },
  { brokerFundsAvailable: Number.NaN },
] satisfies Partial<LotSizingInput>[]) {
  assert.equal(lots(patch), 1, JSON.stringify(patch));
}

// ── No lot under ₹18,000 ──
const option = (perLotCost: number | null, spreadPct: number | null = 1): OptionPlan => ({
  optionType: 'CE',
  strike: 1400,
  expiryDate: '2027-01-25',
  lotSize: 425,
  optSecurityId: '1',
  optSymbol: 'ASTRAL',
  premium:
    perLotCost == null
      ? null
      : {
          ltp: perLotCost / 425,
          priceSource: 'ltp',
          bid: 1,
          ask: 1,
          spreadPct,
          volume: 1,
          oi: 1,
          perLotCost,
          slPremium: 1,
          targetPremium: 1,
          liquidityWarning: null,
        },
});
assert.equal(isLotTooCheap(option(5_376)), true, 'ASTRAL 2026-12-24');
assert.equal(isLotTooCheap(option(17_999.99)), true);
assert.equal(isLotTooCheap(option(18_000)), false);
assert.equal(isLotTooCheap(option(null)), false, 'unpriced is not cheap; the engine drops it separately');
assert.equal(nextMonthVerdict(option(24_900, 2.9), 3).ok, true);
assert.equal(nextMonthVerdict(option(24_900, 3), 3).ok, true);
assert.equal(nextMonthVerdict(option(24_900, 3.1), 3).ok, false, 'too wide');
assert.equal(nextMonthVerdict(option(24_900, null), 3).ok, false, 'no book');
assert.equal(nextMonthVerdict(option(12_000), 3).ok, false, 'still too cheap');
assert.equal(nextMonthVerdict(option(null), 3).ok, false, 'no price');
assert.equal(nextMonthVerdict(null, 3).ok, false, 'no contract');

// ── The wiring: the order tools use the sized lots, and the AI is told the same number ──
const execute = readFileSync('lib/auto-trade/tools/execute.ts', 'utf8');
assert.ok(!/lots(:| =) 1\b/.test(execute), 'no hard-coded single lot in the order tools');
assert.ok(execute.includes('const lots = input.lots;'), 'the placed size is the size the gate judged');
assert.ok(AUTO_TRADER_SYSTEM.includes('2 lots together cost ₹55,000 or less'));

console.log('verify-lot-sizing: all pass');
