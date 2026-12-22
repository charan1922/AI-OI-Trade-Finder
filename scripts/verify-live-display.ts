import assert from 'node:assert';
import {
  fmtCrGuard,
  heatmapStaleNote,
  illiquidLabel,
  hiddenRunners,
  verdictExpiry,
} from '../app/live/_lib/display-guards';

// TAKE expiry: post-close and past entry window; live inside window.
assert.ok(verdictExpiry(15 * 60 + 35, 660)?.includes('expired'));
assert.ok(verdictExpiry(661, 660)?.includes('11:00'));
assert.equal(verdictExpiry(600, 660), null);
// Hidden names come from the actual filtered names, sorted by rank.
const top = [
  { symbol: 'AAA', rankNow: 1 },
  { symbol: 'ITC', rankNow: 8 },
  { symbol: 'SBIN', rankNow: 3 },
];
assert.deepEqual(hiddenRunners(top, new Set(['AAA'])), [
  { rank: 3, symbol: 'SBIN' },
  { rank: 8, symbol: 'ITC' },
]);
assert.deepEqual(hiddenRunners(top, new Set(['AAA', 'ITC', 'SBIN'])), []);
// A short board (fewer than N names) hides nothing — no gap is invented.
assert.deepEqual(hiddenRunners([{ symbol: 'AAA', rankNow: 1 }], new Set(['AAA'])), []);
// An unread spread is labelled unknown, never "illiquid"; a wide one says so.
assert.equal(illiquidLabel(null), 'Spread not checked');
assert.equal(illiquidLabel(0.85), 'Illiquid · spread 0.85% too wide');
// ₹0 Cr never rendered as real.
assert.equal(fmtCrGuard(0), '—');
assert.equal(fmtCrGuard(null), '—');
assert.equal(fmtCrGuard(Number.NaN), '—');
assert.equal(fmtCrGuard(12.34), '₹12.3Cr');
// Heatmap stale label.
assert.ok(heatmapStaleNote('2026-12-18', '2026-12-22')?.includes('2026-12-18'));
assert.equal(heatmapStaleNote('2026-12-22', '2026-12-22'), null);
console.log('verify-live-display: all pass');
