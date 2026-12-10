/**
 * RESEARCH: can TF R-Factor + NSE OI tell us to HOLD or EXIT a position that is already running?
 *
 *   pnpm exec tsx scripts/research-hold-exit.ts
 *
 * READ-ONLY. Changes nothing. Question: at a moment when we are holding a stock (a TF top-10 name, trade side from TF's
 * own % change), does the STATE of money-in (TF R-Factor rising or flat over 30 min) and OI (NSE futures+options OI
 * rising or falling over 30 min) say anything about what the stock does over the NEXT 30 minutes, in the trade's direction?
 *
 *   BUILDING   R rising  + OI rising   → the hold signal
 *   LEAVING    R flat    + OI falling  → the exit signal
 *   (two mixed states in between)
 *
 * "R rising" uses the live rule's own cut-off (LIVE_TF_SELECTOR_CONFIG.minDeltaR); "OI rising" is just the sign — no new
 * numbers were fitted. Forward move: entry at the OPEN of the first bar at/after the scan minute, measured to the close of
 * the 6th bar (30 min), spot, direction-adjusted. Also the worst move AGAINST the trade inside that window (MAE).
 * Compared against the same table split by recent PRICE direction, to see whether R+OI says anything price does not.
 *
 * NO LOOKAHEAD: the R board, OI buckets and price history are all as of the scan minute.
 * LIMITS: the trade side is TF's direction AT THE SCAN (a real position keeps the side it was opened on).
 * ± is over (date, stock) clusters (windows overlap heavily); EQ candles exist only for the stocks the recorder
 * followed (TF candidates + open trades), so this is a TF-top-10 sample, 2026-11-19 onward; spot only, no option theta.
 */

process.loadEnvFile('.env.local');

import { prisma } from '@/lib/db';
import { getTfBoardsForDate, tfCandidatesAtMinute, type TfBoardAt } from '@/lib/tf-live/race';
import { getTfEligibleSectors } from '@/lib/trade-suggest/candidates';
import { LIVE_TF_SELECTOR_CONFIG } from '@/lib/tf-live/selector';
import { TF_RACE_MAX_RANK } from '@/lib/trade-suggest/config';
import { TF_RACE_ENDPOINTS_SQL } from '../lib/tf-live/endpoints';

const q = (sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe(sql, ...p) as Promise<Record<string, unknown>[]>;

const MIN_DELTA_R = LIVE_TF_SELECTOR_CONFIG.minDeltaR;
const FROM = 9 * 60 + 45;
const TO = 14 * 60 + 30; // last scan whose 30-min window still ends before the 15:12 square-off
const STEP = 5;
const WINDOW_BARS = 6;

const istMin = (ms: number): number => {
  const p = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(
    new Date(ms)
  );
  return Number(p.find((x) => x.type === 'hour')!.value) * 60 + Number(p.find((x) => x.type === 'minute')!.value);
};

interface Bar {
  bucketTs: number;
  open: number;
  high: number;
  low: number;
  close: number;
}
type State = 'BUILDING' | 'R only' | 'OI only' | 'LEAVING';
interface Obs {
  date: string;
  symbol: string;
  min: number;
  state: State;
  /** Price over the last 30 min, in the trade's direction (%): positive = the stock is already going our way. */
  priceWith: number | null;
  /** Next-30-min move in the trade's direction (%). */
  fwd: number;
  /** Worst excursion AGAINST the trade inside the next 30 min (%, ≥ 0). */
  mae: number;
}

interface Stat {
  obs: number;
  clusters: number;
  mean: number;
  se: number;
  hurt: number;
}
function clusterStat(rows: Obs[], v: (o: Obs) => number): Stat | null {
  if (rows.length === 0) return null;
  const by = new Map<string, number[]>();
  for (const o of rows) {
    const k = `${o.date}|${o.symbol}`;
    const a = by.get(k) ?? [];
    a.push(v(o));
    by.set(k, a);
  }
  const cm = [...by.values()].map((a) => a.reduce((x, y) => x + y, 0) / a.length);
  const n = cm.length;
  const mean = cm.reduce((x, y) => x + y, 0) / n;
  const sd = n > 1 ? Math.sqrt(cm.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : NaN;
  return { obs: rows.length, clusters: n, mean, se: sd / Math.sqrt(n), hurt: rows.filter((o) => o.fwd < 0).length / rows.length };
}
const sgn = (v: number, d = 2) => (v >= 0 ? '+' : '') + v.toFixed(d);
function cell(rows: Obs[]): string {
  const f = clusterStat(rows, (o) => o.fwd);
  const m = clusterStat(rows, (o) => o.mae);
  if (!f || !m) return '—'.padEnd(66);
  return `${String(f.obs).padStart(5)} obs ${String(f.clusters).padStart(3)} names  next 30m ${sgn(f.mean)}% ±${Number.isFinite(f.se) ? f.se.toFixed(2) : 'n/a'}  went down ${Math.round(f.hurt * 100)}%  worst dip ${m.mean.toFixed(2)}%`.padEnd(66);
}

async function main(): Promise<void> {
  const dates = (
    await q(`SELECT DISTINCT date(datetime(capturedAt,'+5 hours','+30 minutes')) d FROM tf_live_captures WHERE endpoint IN (${TF_RACE_ENDPOINTS_SQL}) AND status='success' ORDER BY d`)
  ).map((r) => String(r.d));
  const eligible = new Set((await getTfEligibleSectors()).keys());
  const obs: Obs[] = [];
  const used: string[] = [];
  let staleOi = 0;

  for (const date of dates) {
    let boards: TfBoardAt[] = [];
    try {
      boards = await getTfBoardsForDate(date);
    } catch {
      /* unreadable day */
    }
    if (boards.length < 2) continue;
    const rows = await q(`SELECT symbol,bucketTs,open,high,low,close FROM fyers_candles WHERE date=? AND instrument='EQ' AND high>0 ORDER BY symbol,bucketTs`, date);
    if (rows.length === 0) continue;
    const bySym = new Map<string, Bar[]>();
    for (const b of rows) {
      const a = bySym.get(String(b.symbol)) ?? [];
      a.push({ bucketTs: Number(b.bucketTs), open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close) });
      bySym.set(String(b.symbol), a);
    }
    const oiRows = await q(`SELECT symbol,bucketTs,nseOiPct FROM fyers_candles WHERE date=? AND instrument='FUT' AND nseOiPct IS NOT NULL ORDER BY bucketTs`, date);
    const oiSeries = new Map<string, { m: number; pct: number }[]>();
    for (const r of oiRows) {
      const a = oiSeries.get(String(r.symbol)) ?? [];
      a.push({ m: istMin(Number(r.bucketTs) * 1000), pct: Number(r.nseOiPct) });
      oiSeries.set(String(r.symbol), a);
    }
    const oiAt = (symbol: string, m: number): number | null => {
      const a = oiSeries.get(symbol);
      if (!a) return null;
      for (let i = a.length - 1; i >= 0; i--) if (a[i].m < m) return a[i].pct;
      return null;
    };
    if (oiSeries.size === 0) continue;
    used.push(date);

    for (let em = FROM; em <= TO; em += STEP) {
      const race = tfCandidatesAtMinute(boards, em, TF_RACE_MAX_RANK, eligible);
      if (!race.available) continue;
      for (const runner of race.runners) {
        if (runner.deltaR == null || runner.pctChange == null || runner.pctChange === 0) continue;
        const dir = runner.pctChange > 0 ? 1 : -1;
        const sb = bySym.get(runner.symbol);
        if (!sb) continue;
        const i0 = sb.findIndex((b) => istMin(b.bucketTs * 1000) >= em);
        if (i0 < 1 || i0 + WINDOW_BARS - 1 >= sb.length) continue;
        // The 6 forward bars must be consecutive 5-min buckets (no recording gap).
        if (sb[i0 + WINDOW_BARS - 1].bucketTs - sb[i0].bucketTs !== (WINDOW_BARS - 1) * 300) continue;
        const entry = sb[i0].open;
        if (!(entry > 0)) continue;
        const fwd = (dir * (sb[i0 + WINDOW_BARS - 1].close - entry)) / entry * 100;
        let worst = 0;
        for (let j = i0; j < i0 + WINDOW_BARS; j++) {
          const adverse = dir > 0 ? (entry - sb[j].low) / entry : (sb[j].high - entry) / entry;
          if (adverse * 100 > worst) worst = adverse * 100;
        }
        // Price over the previous 30 min (6 bars before the entry bar).
        const back = sb[i0 - WINDOW_BARS];
        const priceWith = back && sb[i0].bucketTs - back.bucketTs === WINDOW_BARS * 300 ? (dir * (entry - back.open)) / back.open * 100 : null;

        const oiNow = oiAt(runner.symbol, em);
        const oiAgo = oiAt(runner.symbol, em - 30);
        if (oiNow == null || oiAgo == null) continue;
        // An OI reading that did not move at all in 30 min is usually a stale NSE value, not "falling" — left out.
        if (oiNow === oiAgo) {
          staleOi++;
          continue;
        }
        const rRising = runner.deltaR > MIN_DELTA_R;
        const oiRising = oiNow - oiAgo > 0;
        const state: State = rRising && oiRising ? 'BUILDING' : rRising ? 'R only' : oiRising ? 'OI only' : 'LEAVING';
        obs.push({ date, symbol: runner.symbol, min: em, state, priceWith, fwd, mae: worst });
      }
    }
  }

  const line = '═'.repeat(118);
  console.log(`\n${line}\n  HOLD / EXIT RESEARCH — TF R-Factor + NSE OI → what the stock does in the NEXT 30 min (in the trade's direction)\n${line}`);
  console.log(`  sessions: ${used.length} (${used.join(', ')})`);
  console.log(`  observations: ${obs.length} · distinct (date,stock): ${new Set(obs.map((o) => o.date + o.symbol)).size}`);
  console.log(`  R rising = TF R-Factor up by more than ${MIN_DELTA_R} in 30 min (the live rule) · OI rising = NSE OI change over 30 min above zero`);
  console.log(`  left out: ${staleOi} observations whose OI reading did not change in 30 min (stale feed)`);
  console.log(`  all observations           ${cell(obs)}`);

  console.log(`\n${'─'.repeat(118)}\n  A. THE FOUR STATES\n${'─'.repeat(118)}`);
  for (const s of ['BUILDING', 'R only', 'OI only', 'LEAVING'] as State[]) console.log(`  ${s.padEnd(10)} ${cell(obs.filter((o) => o.state === s))}`);

  console.log(`\n${'─'.repeat(118)}\n  B. SAME TABLE, SPLIT BY WHAT PRICE HAS ALREADY DONE (does R+OI say anything price does not?)\n${'─'.repeat(118)}`);
  for (const [name, pick] of [
    ['price already going our way (last 30 min ≥ 0)', (o: Obs) => o.priceWith != null && o.priceWith >= 0],
    ['price going against us (last 30 min < 0)', (o: Obs) => o.priceWith != null && o.priceWith < 0],
  ] as const) {
    console.log(`  ${name}`);
    for (const s of ['BUILDING', 'R only', 'OI only', 'LEAVING'] as State[]) console.log(`    ${s.padEnd(10)} ${cell(obs.filter((o) => pick(o) && o.state === s))}`);
  }

  console.log(`\n${'─'.repeat(118)}\n  C. OI ALONE and R ALONE (each signal without the other)\n${'─'.repeat(118)}`);
  const oiUp = obs.filter((o) => o.state === 'BUILDING' || o.state === 'OI only');
  const oiDown = obs.filter((o) => o.state === 'R only' || o.state === 'LEAVING');
  const rUp = obs.filter((o) => o.state === 'BUILDING' || o.state === 'R only');
  const rFlat = obs.filter((o) => o.state === 'OI only' || o.state === 'LEAVING');
  console.log(`  OI rising   ${cell(oiUp)}\n  OI falling  ${cell(oiDown)}\n  R rising    ${cell(rUp)}\n  R flat      ${cell(rFlat)}`);

  console.log(`\n${'─'.repeat(118)}\n  READ THIS BEFORE BELIEVING ANY LINE\n${'─'.repeat(118)}`);
  console.log('  1. ± is over (date,stock) clusters; windows overlap, so a gap under ~2× its ± is noise.');
  console.log('  2. Spot only (no option theta/spread); stocks are the TF top-10 the recorder followed, not all of F&O.');
  console.log('  3. "went down" = the stock finished the next 30 min below where it started, in the trade direction.');
  console.log('  4. This tests a PREDICTION, not a full exit rule: a real rule also needs the stop, costs and what to do after exiting.\n');

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
