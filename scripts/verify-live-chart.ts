import assert from 'node:assert';
import { latestAtp, staleInfo, vwapSeries } from '../app/live/_lib/chart-math';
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
console.log('verify-live-chart: all pass');
