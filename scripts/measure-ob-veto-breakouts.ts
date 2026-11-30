/**
 * Would an ORDER-BLOCK VETO (the candidate 11th check, operator 2026-11-30, option A) improve our
 * BREAKOUT entries — and does a looser swing rule (2 bars right instead of 3) change the answer?
 *
 *   pnpm exec tsx scripts/measure-ob-veto-breakouts.ts
 *
 * Population — every stock-day with a complete recorded day (≥ 70 EQ bars), one entry each: the FIRST
 * 5-min bar from 09:45 to 11:00 whose OPEN is beyond the 09:15–09:45 opening range (orbBreak — the live
 * breakout test), bought at that open. Up → Call, down → Put. This is the breakout rule WITHOUT the TF
 * filters (TradeFinder data exists on only ~half the recorded sessions), so it measures the veto on a
 * broad breakout population, not on the live selector's exact picks.
 *
 * Plan and exit — the SAME shared code the live bot and the replay use: buildSpotPlan (stop, 1% floor),
 * trailedSpotStop (TRAIL_R), square-off at the bar starting ≤ 15:12. Unlike the replay's walk, the entry
 * bar's own high/low CAN stop the trade (entry is at its open) — never flatter than reality.
 *
 * Veto — order blocks from bars COMPLETED before the entry bar (previous recorded session as warm-up,
 * today's zones only — exactly loadObBars + the route), summarizeOrderBlocks' nearest OPPOSITE live zone in
 * the trade's path. Levels: inside it · it starts within 1R · within 2R (R = this trade's own stop distance).
 * Two engines: ob-v1.0 as shipped (3/3 swings) and a variant with right = 2.
 *
 * SPOT PATH ONLY — option decay, spread and costs are not modelled; every R is optimistic for an option
 * buyer. One market regime (the 20 recorded sessions). Read the counts before the averages.
 */
import Database from 'better-sqlite3';
import { OB_DEFAULT_CONFIG, replayOrderBlocks, type ObBar, type ObConfig } from '../lib/order-blocks/engine';
import { summarizeOrderBlocks } from '../lib/order-blocks/read';
import { buildSpotPlan } from '../lib/trade-suggest/scoring';
import { deriveSessionContext } from '../lib/signals/session-context';
import { orbBreak } from '../lib/tf-live/context';
import { trailedSpotStop } from '../lib/auto-trade/risk/trailing-stop';
import { MIN_RISK_PCT, TRAIL_R } from '../lib/trade-suggest/config';

const db = new Database('data/project-r.db', { readonly: true });
const IST_MS = 19_800_000;
const minuteOf = (ms: number) => {
  const d = new Date(ms + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
// The auto-trade entry window and square-off in force over these sessions (settings / SQUARE_OFF_MIN).
const ENTRY_START = 9 * 60 + 45;
const ENTRY_END = 11 * 60;
const SQUARE_OFF_MIN = 15 * 60 + 12;
const MIN_DAY_BARS = 70;

const ENGINES: { name: string; config: ObConfig }[] = [
  { name: 'ob-v1.0 (swing 3/3, as shipped)', config: OB_DEFAULT_CONFIG },
  { name: 'variant (swing 3 left / 2 right)', config: { ...OB_DEFAULT_CONFIG, right: 2 } },
];
type Level = 'inside' | '1R' | '2R';
const LEVELS: Level[] = ['inside', '1R', '2R'];

interface Bar extends ObBar {
  bucketTs: number;
  date: string;
}
interface Entry {
  date: string;
  symbol: string;
  side: 'CE' | 'PE';
  r: number;
  /** Per engine: distance % to the nearest opposite live zone (0 = inside), null = none; plus zones alive. */
  against: (number | null)[];
  zonesToday: number[];
  /** Per engine: live OPPOSITE-side zones anywhere (ahead of or behind price) — the sanity check that the read works. */
  oppositeAnywhere: number[];
  riskPct: number;
}

/** Stop first (against the stop as it stood entering the bar), then trail; square-off on the last bar ≤ 15:12. */
function walk(side: 'CE' | 'PE', entry: number, initialStop: number, path: Bar[]): number | null {
  const bull = side === 'CE';
  const risk = Math.abs(entry - initialStop);
  if (!(risk > 0) || path.length === 0) return null;
  let stop = initialStop;
  let extreme = entry;
  for (const b of path) {
    if (bull ? b.low <= stop : b.high >= stop) {
      const px = bull ? Math.min(b.open, stop) : Math.max(b.open, stop); // a gap through the stop fills at the open
      return (bull ? px - entry : entry - px) / risk;
    }
    extreme = bull ? Math.max(extreme, b.high) : Math.min(extreme, b.low);
    stop = trailedSpotStop({
      direction: bull ? 'bullish' : 'bearish',
      entrySpot: entry,
      currentStop: stop,
      riskPoints: risk,
      favourableExtreme: extreme,
      trailR: TRAIL_R,
    });
  }
  const close = path[path.length - 1].close;
  return (bull ? close - entry : entry - close) / risk;
}

const symbols = (db.prepare(`SELECT DISTINCT symbol FROM fyers_candles WHERE instrument = 'EQ'`).all() as { symbol: string }[]).map(
  (r) => r.symbol
);
const entries: Entry[] = [];
let symbolDays = 0;
let skippedRows = 0;

for (const symbol of symbols) {
  const rows = db
    .prepare(
      `SELECT date, bucketTs, open, high, low, close, volume FROM fyers_candles
        WHERE symbol = ? AND instrument = 'EQ' AND open > 0 ORDER BY bucketTs`
    )
    .all(symbol) as { date: string; bucketTs: number; open: number; high: number; low: number; close: number; volume: number }[];
  const bars: Bar[] = rows.map((r) => ({
    date: r.date,
    bucketTs: r.bucketTs,
    startMs: r.bucketTs * 1000,
    endMs: r.bucketTs * 1000 + 300_000,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume ?? 0,
  }));
  const dates = [...new Set(bars.map((b) => b.date))].sort();
  for (let di = 0; di < dates.length; di++) {
    const date = dates[di];
    const day = bars.filter((b) => b.date === date);
    if (day.length < MIN_DAY_BARS) continue;
    symbolDays++;
    // First entry bar (09:45–11:00) whose OPEN is beyond the completed 30-min opening range.
    let entryIdx = -1;
    let side: 'CE' | 'PE' | null = null;
    for (let k = 0; k < day.length; k++) {
      const m = minuteOf(day[k].startMs);
      if (m < ENTRY_START) continue;
      if (m > ENTRY_END) break;
      const sc = deriveSessionContext(day.slice(0, k));
      const open = day[k].open;
      if (orbBreak('CE', open, sc.openRangeComplete, sc.openRangeHigh, sc.openRangeLow) === true) side = 'CE';
      else if (orbBreak('PE', open, sc.openRangeComplete, sc.openRangeHigh, sc.openRangeLow) === true) side = 'PE';
      if (side) {
        entryIdx = k;
        break;
      }
    }
    if (entryIdx < 0 || side == null) continue;
    const entryBar = day[entryIdx];
    const entry = entryBar.open;
    const prior = day.slice(0, entryIdx);
    const plan = buildSpotPlan(side, entry, day, deriveSessionContext(prior), entryBar.bucketTs, { atrMult: 0, minRiskPct: MIN_RISK_PCT });
    if (plan.slSpot == null) continue;
    const path = day.slice(entryIdx).filter((b) => minuteOf(b.startMs) <= SQUARE_OFF_MIN);
    const r = walk(side, entry, plan.slSpot, path);
    if (r == null) continue;

    // Zones as the live read would see them at the entry bar's start: previous recorded session + today's
    // COMPLETED bars (all end at or before the entry bar starts).
    const prevDate = di > 0 ? dates[di - 1] : null;
    const history = bars.filter((b) => b.date === prevDate || (b.date === date && b.endMs <= entryBar.startMs));
    const against: (number | null)[] = [];
    const zonesToday: number[] = [];
    const oppositeAnywhere: number[] = [];
    let ok = true;
    for (const eng of ENGINES) {
      let st;
      try {
        st = replayOrderBlocks(symbol, 'measure', history, eng.config);
      } catch {
        ok = false; // out-of-order / revised rows — skip the day, never patch
        break;
      }
      const dayStart = day[0].startMs;
      const today = st.blocks.filter((b) => b.confirmedAtMs > dayStart);
      const live = today.filter((b) => b.state === 'confirmed_active' || b.state === 'retested');
      const read = summarizeOrderBlocks(today, side === 'CE' ? 'bullish' : 'bearish', entry, (st.atr.at(-1) ?? null) !== null);
      against.push(read.against ? read.against.distancePct : null);
      zonesToday.push(live.length);
      oppositeAnywhere.push(live.filter((b) => b.side === (side === 'CE' ? 'bearish' : 'bullish')).length);
    }
    if (!ok) {
      skippedRows++;
      continue;
    }
    entries.push({ date, symbol, side, r, against, zonesToday, oppositeAnywhere, riskPct: (Math.abs(entry - plan.slSpot) / entry) * 100 });
  }
}

function stats(rs: number[], dates: string[]): string {
  if (rs.length === 0) return 'n=0';
  const n = rs.length;
  const mean = rs.reduce((a, v) => a + v, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, v) => a + (v - mean) ** 2, 0) / Math.max(1, n - 1));
  const se = sd / Math.sqrt(n);
  const win = rs.filter((v) => v > 0).length / n;
  const days = new Set(dates).size;
  return `n=${String(n).padStart(4)}  ${mean >= 0 ? '+' : ''}${mean.toFixed(3)}R ±${se.toFixed(3)}  win ${(win * 100).toFixed(0)}%  (${days} days)`;
}

const blocked = (e: Entry, ei: number, lvl: Level): boolean => {
  const d = e.against[ei];
  if (d == null) return false;
  if (lvl === 'inside') return d === 0;
  return d <= (lvl === '1R' ? 1 : 2) * e.riskPct;
};

const allDates = [...new Set(entries.map((e) => e.date))].sort();
console.log(`Breakout entries: ${entries.length} over ${allDates.length} sessions (${allDates[0]} → ${allDates.at(-1)}), ${symbolDays} complete stock-days${skippedRows ? `, ${skippedRows} skipped (bad rows)` : ''}`);
console.log(`ALL breakouts                       ${stats(entries.map((e) => e.r), entries.map((e) => e.date))}\n`);
ENGINES.forEach((eng, ei) => {
  const withZone = entries.filter((e) => e.zonesToday[ei] > 0).length;
  const withAgainst = entries.filter((e) => e.against[ei] != null).length;
  const withOpposite = entries.filter((e) => e.oppositeAnywhere[ei] > 0).length;
  console.log(`── ${eng.name}`);
  console.log(
    `   at entry: ${withZone}/${entries.length} had any live zone today; ${withOpposite} had a live OPPOSITE zone anywhere; ` +
      `${withAgainst} had one AHEAD in the trade's path`
  );
  // Information (option B, not built): breakouts WITH a live with-trade zone behind price vs WITHOUT one.
  const withTrade = entries.filter((e) => e.zonesToday[ei] - e.oppositeAnywhere[ei] > 0);
  const without = entries.filter((e) => e.zonesToday[ei] - e.oppositeAnywhere[ei] === 0);
  console.log(`   with-trade zone behind price  ${stats(withTrade.map((e) => e.r), withTrade.map((e) => e.date))}`);
  console.log(`   no with-trade zone            ${stats(without.map((e) => e.r), without.map((e) => e.date))}`);
  for (const lvl of LEVELS) {
    const out = entries.filter((e) => blocked(e, ei, lvl));
    const kept = entries.filter((e) => !blocked(e, ei, lvl));
    console.log(`   veto ${lvl.padEnd(6)} REFUSED ${stats(out.map((e) => e.r), out.map((e) => e.date))}`);
    console.log(`               KEPT    ${stats(kept.map((e) => e.r), kept.map((e) => e.date))}`);
  }
  console.log('');
});
console.log('SPOT ONLY — no option decay, spread or costs; one regime; the population is breakouts WITHOUT the TF');
console.log('filters. A veto earns its place only if REFUSED is clearly worse than KEPT with a meaningful n.');
