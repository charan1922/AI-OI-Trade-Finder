import assert from 'node:assert';
import {
  fmtCrGuard,
  heatmapStaleNote,
  illiquidReason,
  missingRanks,
  verdictExpiry,
} from '../app/live/_lib/display-guards.ts';

// TAKE expiry: post-close and past entry window; live inside window.
assert.ok(verdictExpiry(15 * 60 + 35, 660)?.includes('expired'));
assert.ok(verdictExpiry(661, 660)?.includes('11:00'));
assert.equal(verdictExpiry(600, 660), null);
// Climbers completeness: duplicate/gap example 1,2,3,3,5 of top 5 -> missing 4.
assert.deepEqual(missingRanks([1, 2, 3, 3, 5], 5), [4]);
assert.deepEqual(missingRanks([1, 2, 3], 3), []);
// Illiquid reasons visible.
assert.equal(illiquidReason(null, false), 'no order book');
assert.ok(illiquidReason(0.85, true).includes('0.85%'));
// ₹0 Cr never rendered as real.
assert.equal(fmtCrGuard(0), '—');
assert.equal(fmtCrGuard(null), '—');
assert.equal(fmtCrGuard(Number.NaN), '—');
assert.equal(fmtCrGuard(12.34), '₹12.3Cr');
// Heatmap stale label.
assert.ok(heatmapStaleNote('2026-12-18', '2026-12-22')?.includes('2026-12-18'));
assert.equal(heatmapStaleNote('2026-12-22', '2026-12-22'), null);
console.log('verify-live-display: all pass');
