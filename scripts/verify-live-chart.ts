import assert from 'node:assert';
import { barIndexAtMs, choosePrevLevels, isPreviousSession, dayHighLow, emaSeries, latestAtp, sanePrevLevels, staleInfo, vwapSeries } from '../app/live/_lib/chart-math';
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
// Previous session = the trading day right before today (weekends + official holidays skipped).
const hol = new Set(['2026-12-25']);
assert.equal(isPreviousSession('2026-12-22', '2026-12-23', hol), true, 'Tue -> Wed');
assert.equal(isPreviousSession('2026-12-18', '2026-12-21', hol), true, 'Fri -> Mon across weekend');
assert.equal(isPreviousSession('2026-12-24', '2026-12-28', hol), true, 'Thu -> Mon across Christmas');
assert.equal(isPreviousSession('2026-12-24', '2026-12-28', new Set()), false, 'unlisted weekday in between fails closed');
assert.equal(isPreviousSession('2026-12-09', '2026-12-23', hol), false, '9 Dec is not yesterday');
assert.equal(isPreviousSession('2026-12-23', '2026-12-23', hol), false, 'today is not previous');
assert.equal(isPreviousSession(null, '2026-12-23', hol), false, 'no date');
assert.equal(isPreviousSession('bad', '2026-12-23', hol), false, 'bad date');
// Real prod values 2026-12-23: DIXON bhavcopy 22 Dec; newest recorded EQ day 9 Dec.
const s23 = { today: '2026-12-23', holidays: hol };
const dixonBhav = { close: 12605, high: 12779, low: 12505, date: '2026-12-22' };
const dixonRec = { close: 12895, high: 13747, low: 12801, date: '2026-12-09' };
assert.deepEqual(choosePrevLevels(dixonBhav, dixonRec, s23),
  { previousClose: 12605, previousHigh: 12779, previousLow: 12505, date: '2026-12-22', source: 'bhavcopy' }, 'DIXON uses NSE 22 Dec');
assert.deepEqual(choosePrevLevels(null, dixonRec, s23),
  { previousClose: null, previousHigh: null, previousLow: null, date: null, source: null }, '9 Dec bars are never shown as yesterday');
assert.deepEqual(choosePrevLevels({ ...dixonBhav, date: '2026-12-21' }, dixonRec, s23),
  { previousClose: null, previousHigh: null, previousLow: null, date: null, source: null }, 'bhavcopy missing yesterday -> hidden');
assert.deepEqual(choosePrevLevels(null, { close: 1240, high: 1250, low: 1225, date: '2026-12-22' }, s23),
  { previousClose: 1240, previousHigh: 1250, previousLow: 1225, date: '2026-12-22', source: 'recorded' }, 'recorded bars of yesterday still used (FUT path)');
assert.deepEqual(
  choosePrevLevels({ close: null, high: null, low: null, date: null }, { close: null, high: null, low: null, date: null }, s23),
  { previousClose: null, previousHigh: null, previousLow: null, date: null, source: null });
console.log('verify-live-chart: all pass');
