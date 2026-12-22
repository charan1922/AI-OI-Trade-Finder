import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { bookSpreadPct, bookSpreadPctRounded } from '../lib/market-data/book-spread';
import { parseFyersQuoteValue } from '../lib/fyers/quote-fields';
import { spreadFromDepth } from '../lib/fyers/market-feed';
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

// ── Shared spread formula (one definition for depth, futures and snapshots) ──
assert.equal(bookSpreadPctRounded(100, 100.1), 0.1);
assert.equal(bookSpreadPct(0, 100.1), null); // Fyers sends 0 for a missing side
assert.equal(bookSpreadPct(100, 0), null);
assert.equal(bookSpreadPct(100.1, 100), null); // crossed book is not a spread
assert.equal(bookSpreadPct(null, 100), null);
assert.equal(bookSpreadPct(Number.NaN, 100), null);
// The scanner's depth path gives exactly the same number as before the refactor.
const depth = spreadFromDepth({ depth: { buy: [{ price: 99.95 }, { price: 100 }], sell: [{ price: 100.1 }, { price: 100.15 }] } } as never);
assert.ok(depth && depth.bid === 100 && depth.ask === 100.1);
assert.equal(depth!.spreadPct, ((100.1 - 100) / ((100.1 + 100) / 2)) * 100);
assert.equal(spreadFromDepth({ depth: { buy: [{ price: 101 }], sell: [{ price: 100 }] } } as never), null);

// ── Fyers quotes entry (field names from the v3 Quotes docs; values made up) ──
const parsed = parseFyersQuoteValue({
  lp: 812.4, open_price: 805, high_price: 815.2, low_price: 801.1, prev_close_price: 803.6,
  volume: 1234567, bid: 812.35, ask: 812.45, spread: 0.1, ch: 8.8, chp: 1.1,
});
assert.deepEqual(parsed, { ltp: 812.4, open: 805, high: 815.2, low: 801.1, prevClose: 803.6, volume: 1234567, bid: 812.35, ask: 812.45 });
// Zero / missing bid-ask stay null (unknown), the row is still recorded.
assert.deepEqual(
  { bid: parseFyersQuoteValue({ lp: 10, bid: 0, ask: 0 })?.bid, ask: parseFyersQuoteValue({ lp: 10 })?.ask },
  { bid: null, ask: null }
);
assert.equal(parseFyersQuoteValue({ lp: 0, bid: 1, ask: 2 }), null); // no price, no row
assert.equal(parseFyersQuoteValue(undefined), null);

// ── The snapshot spread is DISPLAY ONLY: the scanner never reads it ──
// The engine makes its own fresh depth call only when row.spreadPct is null;
// a 5-min-old snapshot spread in spreadPct would silently skip that call.
const engineSrc = readFileSync('lib/trade-suggest/engine.ts', 'utf8');
assert.ok(!engineSrc.includes('snapSpread'), 'engine must not read the snapshot spread');
const routeSrc = readFileSync('app/api/live/quote/route.ts', 'utf8');
assert.ok(/spreadPct: null,/.test(routeSrc), 'quote route must keep row.spreadPct null');
assert.ok(!/[^a-zA-Z]spreadPct:\s*snap/.test(routeSrc), 'snapshot spread must not go into spreadPct');

console.log('verify-live-display: all pass');
