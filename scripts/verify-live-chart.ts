import assert from 'node:assert';
import { barIndexAtMs, choosePrevLevels, dayHighLow, emaSeries, latestAtp, sanePrevLevels, staleInfo, vwapSeries } from '../app/live/_lib/chart-math';
import { deriveSessionContext } from '../lib/signals/session-context';

const t0 = Date.UTC(2026, 11, 23, 3, 45) / 1000; // 09:15 IST
const bar = (i: number, h: number, l: number, c: number, v: number) => ({ bucketTs: t0 + i * 300, open: c, high: h, low: l, close: c, volume: v });
const bars = [bar(0, 110, 100, 105, 100), bar(1, 112, 104, 110, 100), bar(2, 111, 106, 108, 0)];
const vw = vwapSeries(bars);
assert.ok(vw[0] != null && Math.abs(vw[0] - 105) < 1e-9, 'vwap first');
assert.ok(vw[1] != null && vw[1] > 105, 'vwap moves');
assert.equal(vw[2], vw[1], 'zero volume keeps vwap');
assert.deepEqual(vwapSeries([{ ...bars[0], volume: 0 }]), [null], 'no volume -> null, not fabricated');
assert.equal(latestAtp([{ ...bars[0], atp: 101 }, { ...bars[1], atp: null }]), 101);
assert.equal(staleInfo(bars, (t0 + 900) * 1000).stale, false);
assert.equal(staleInfo(bars, (t0 + 3600) * 1000).stale, true);
assert.equal(staleInfo([], Date.now()).stale, true);
const ctx = deriveSessionContext([0,1,2,3,4,5].map((i) => bar(i, 110 + i, 100 - i, 105, 1)));
assert.equal(ctx.openRangeHigh, 115); assert.equal(ctx.openRangeLow, 95); assert.equal(ctx.openRangeComplete, true);

const many = Array.from({length:25},(_,i)=>bar(i,101+i,99+i,100+i,10));
assert.equal(emaSeries(many,9)[7], null); assert.ok(Math.abs(emaSeries(many,9)[8]!-104)<1e-9);
assert.ok(emaSeries(many,21).at(-1)! > emaSeries(many,21)[20]!);
assert.deepEqual(dayHighLow(bars), {high:112, low:100});
assert.equal(barIndexAtMs(bars, t0*1000), 0); assert.equal(barIndexAtMs(bars, (t0+99999)*1000), 2);
// Prev-level sanity guard: BOSCHLTD 2026-12-23 unadjusted split levels.
const bosch = [bar(0, 2950, 2765, 2910, 100)];
assert.deepEqual(sanePrevLevels(bosch, { previousClose: 54735, previousHigh: 57540, previousLow: 54735 }),
  { previousClose: null, previousHigh: null, previousLow: null, unadjusted: true }, 'unadjusted prev levels hidden');
// Normal levels pass through (CAMS same day).
assert.deepEqual(sanePrevLevels([bar(0, 749.5, 719, 741, 100)], { previousClose: 720.3, previousHigh: 743, previousLow: 717.8 }),
  { previousClose: 720.3, previousHigh: 743, previousLow: 717.8, unadjusted: false }, 'sane prev levels kept');
// Boundaries: exactly 3x / 1/3 kept, beyond hidden; per-level, sane close survives.
const ref = [bar(0, 110, 90, 100, 100)];
assert.equal(sanePrevLevels(ref, { previousClose: 300, previousHigh: 301, previousLow: 100 / 3 }).previousClose, 300);
assert.equal(sanePrevLevels(ref, { previousClose: 300, previousHigh: 301, previousLow: 100 / 3 }).previousHigh, null);
assert.equal(sanePrevLevels(ref, { previousClose: 100, previousHigh: 1000, previousLow: 30 }).previousClose, 100);
assert.equal(sanePrevLevels(ref, { previousClose: 100, previousHigh: 1000, previousLow: 30 }).previousLow, null);
assert.equal(sanePrevLevels(ref, { previousClose: 100, previousHigh: 1000, previousLow: 30 }).unadjusted, true);
// No bars / invalid values: no reference, invalid -> null, no false flag.
assert.deepEqual(sanePrevLevels([], { previousClose: 54735, previousHigh: null, previousLow: null }),
  { previousClose: 54735, previousHigh: null, previousLow: null, unadjusted: false });
assert.deepEqual(sanePrevLevels(ref, { previousClose: 0, previousHigh: Number.NaN, previousLow: null }),
  { previousClose: null, previousHigh: null, previousLow: null, unadjusted: false });
// Prev-level source choice: bhavcopy (board basis) beats a stale recorded
// session (DIXON 2026-12-23 chart prev 12895 vs board-implied ~12568).
assert.deepEqual(
  choosePrevLevels({ close: 12568, high: 12700, low: 12400, date: '2026-12-22' }, { close: 12895, high: 13000, low: 12700, date: '2026-12-19' }),
  { previousClose: 12568, previousHigh: 12700, previousLow: 12400, date: '2026-12-22', source: 'bhavcopy' });
assert.deepEqual(
  choosePrevLevels(null, { close: 12895, high: 13000, low: 12700, date: '2026-12-19' }),
  { previousClose: 12895, previousHigh: 13000, previousLow: 12700, date: '2026-12-19', source: 'recorded' });
assert.deepEqual(
  choosePrevLevels({ close: null, high: null, low: null, date: null }, { close: null, high: null, low: null, date: null }),
  { previousClose: null, previousHigh: null, previousLow: null, date: null, source: null });
console.log('verify-live-chart: all pass');
