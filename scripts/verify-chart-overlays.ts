/**
 * The order-block chart's 9 EMA and VWAP overlays (components/order-blocks/overlays.ts): pure arithmetic,
 * pinned against hand-computed numbers and against the app's own sessionVwap().
 * Run: npx tsx scripts/verify-chart-overlays.ts
 */
import { EMA_PERIOD, emaPoints, vwapPoints, type OverlayBar } from '../components/order-blocks/overlays';
import { sessionVwap } from '../lib/signals/indicators';

const fails: string[] = [];
const ok = (cond: boolean, msg: string) => {
  if (!cond) fails.push(msg);
};
const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;

const T0 = Date.UTC(2026, 11, 9, 3, 45); // 09:15 IST
const bar = (i: number, close: number, volume = 1000, spread = 2): OverlayBar => ({
  startMs: T0 + i * 300_000,
  high: close + spread,
  low: close - spread,
  close,
  volume,
});

// ── EMA ──────────────────────────────────────────────────────────────────────
const closes = [100, 102, 101, 103, 105, 104, 106, 108, 107, 109, 111, 110];
const bars = closes.map((c, i) => bar(i, c));
const ema = emaPoints(bars);
ok(EMA_PERIOD === 9, 'EMA period is 9');
ok(ema.length === closes.length - EMA_PERIOD + 1, `ema has ${closes.length - 8} points, got ${ema.length}`);
ok(ema[0].startMs === bars[8].startMs, 'first EMA point sits on the 9th candle');
const seed = closes.slice(0, 9).reduce((a, b) => a + b, 0) / 9; // 104
ok(near(ema[0].value, seed), `EMA seed is the average of the first 9 closes (${seed}), got ${ema[0].value}`);
const k = 2 / 10;
ok(near(ema[1].value, 109 * k + seed * (1 - k)), 'second EMA point follows close*k + prev*(1-k)');
ok(near(ema[2].value, 111 * k + ema[1].value * (1 - k)), 'third EMA point follows the recurrence');
ok(emaPoints(bars.slice(0, 8)).length === 0, 'fewer than 9 candles → no EMA line');
ok(emaPoints([]).length === 0, 'no candles → no EMA line');
// a bad close (0 / NaN) is dropped, not averaged in
const dirty = [...bars.slice(0, 4), { ...bar(4, 0) }, { ...bar(5, Number.NaN) }, ...bars.slice(4)];
ok(emaPoints(dirty).length === emaPoints(bars).length, 'zero / NaN closes are skipped');

// ── VWAP ─────────────────────────────────────────────────────────────────────
const vb: OverlayBar[] = [bar(0, 100, 1000), bar(1, 110, 3000), bar(2, 90, 0), bar(3, 120, 2000)];
const vw = vwapPoints(vb);
ok(vw.length === 3, 'a zero-volume candle gets no VWAP point');
ok(near(vw[0].value, 100), 'first VWAP = first typical price (100)');
ok(near(vw[1].value, (100 * 1000 + 110 * 3000) / 4000), 'VWAP after 2 bars is volume-weighted');
ok(near(vw[2].value, (100 * 1000 + 110 * 3000 + 120 * 2000) / 6000), 'VWAP is cumulative across the session');
ok(vwapPoints([bar(0, 100, 0)]).length === 0, 'no volume anywhere → no VWAP line');
// the app's own definition must agree with the chart
const ind = vb.map((b) => ({ bucketTs: b.startMs, open: b.close, high: b.high, low: b.low, close: b.close, volume: b.volume }));
const app = sessionVwap(ind);
ok(app !== null && near(vw[vw.length - 1].value, app), 'chart VWAP equals lib/signals sessionVwap()');

if (fails.length) {
  console.error(`FAIL (${fails.length})\n - ` + fails.join('\n - '));
  process.exit(1);
}
console.log('chart overlay checks passed');
