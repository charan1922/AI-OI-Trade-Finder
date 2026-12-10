/**
 * RESEARCH: does each of the entry checkpoints actually separate good trades from bad ones?
 *
 *   pnpm exec tsx scripts/research-gate-checkpoints.ts
 *   RESEARCH_ENTRY_END=780 RESEARCH_STEP_MIN=5 pnpm exec tsx scripts/research-gate-checkpoints.ts
 *
 * READ-ONLY. Changes no setting and no rule. It replays every recorded session through the SAME pure modules the
 * live scanner uses (`tfCandidatesAtMinute`, `gateStrip`, `buildSpotPlan`, `trailedSpotStop`) and, for EVERY
 * TF top-N runner at EVERY scan minute — not only the ones that passed — records the nine check states and what
 * a spot trade taken at that minute would have made under today's exit model (cut at 1R, trail 2R, 15:12 square-off).
 *
 * Why not just look at the graded picks: every pick already passed all nine checks, so they cannot say what any one
 * check removes. This sees the names the checks refused.
 *
 * NO LOOKAHEAD: board, beacons and OI list as of the scan minute; ORB / extension / stretch from bars strictly before
 * the entry bar; entry = the entry bar's OPEN; a same-candle stop/target tie resolves to the stop.
 *
 * HONEST LIMITS (printed again with the results):
 *  - Observations are NOT independent (the same stock is seen at several scans, and stocks move together on a
 *    day), so every ± below is computed over (date, stock) CLUSTERS, not over raw observations.
 *  - EQ candles exist for the whole F&O universe only on a few days; after 2026-11-18 the recorder keeps EQ
 *    candles only for the priority set (TF candidates + open trades). A runner with no candles has no outcome and
 *    is counted as "no outcome", never as a loss.
 *  - "In OI / active list" is rebuilt from rank_snapshots (NSE's OI board and Most Active lists, recorded every
 *    5 min since 2026-11-09, already filtered to the F&O universe). The stored OI board is a filtered top 50, so
 *    "visible" is approximated by the first RESEARCH_OI_CUT ranks (default 10; /live shows about 10 per list).
 *  - Spot path only: option theta and spread are not modelled. Thresholds in the live rules were chosen on parts of
 *    this same data; a good number here is not an out-of-sample result.
 */

process.loadEnvFile('.env.local');

import { prisma } from '@/lib/db';
import { getTfBoardsForDate, tfCandidatesAtMinute, type TfBoardAt } from '@/lib/tf-live/race';
import { getTfEligibleSectors } from '@/lib/trade-suggest/candidates';
import { LIVE_TF_SELECTOR_CONFIG, type TfSymbolContext } from '@/lib/tf-live/selector';
import { GATE_LABEL, GATE_ORDER, gateStrip, type GateStrip } from '@/lib/tf-live/board-view';
import { getTfBeaconsAt } from '@/lib/tf-live/beacon';
import { dayMoveFromBars, loadDayBaselines, orbBreak, sinceEntryFromBars } from '@/lib/tf-live/context';
import { measureStretch } from '@/lib/tf-live/stretch';
import type { TfBeacon } from '@/lib/tf-live/parse';
import { buildSpotPlan } from '@/lib/trade-suggest/scoring';
import { trailedSpotStop } from '@/lib/auto-trade/risk/trailing-stop';
import { deriveSessionContext } from '@/lib/signals/session-context';
import { MIN_RISK_PCT, TF_RACE_MAX_RANK, TRAIL_R } from '@/lib/trade-suggest/config';
import { TF_RACE_ENDPOINTS_SQL } from '../lib/tf-live/endpoints';

const q = (sql: string, ...p: unknown[]) => prisma.$queryRawUnsafe(sql, ...p) as Promise<Record<string, unknown>[]>;

const CFG = LIVE_TF_SELECTOR_CONFIG;
const SQUARE_OFF_MIN = 15 * 60 + 12;
const ENTRY_END = Number(process.env.RESEARCH_ENTRY_END ?? 11 * 60);
const STEP_MIN = Number(process.env.RESEARCH_STEP_MIN ?? 5);
/** How many of the stored (already F&O-filtered) OI Build-up ranks count as "visible". /live shows ≈ 10 per list. */
const OI_CUT = Number(process.env.RESEARCH_OI_CUT ?? 10);
const MINUTES: number[] = [];
for (let m = 9 * 60 + 45; m <= ENTRY_END; m += STEP_MIN) MINUTES.push(m);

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
  volume: number;
}

/** Same walk as scripts/replay-tf-selector.ts: stop (trailing) or square-off; a same-candle tie goes to the stop. */
function walk(side: 'CE' | 'PE', entry: number, initialStop: number, bars: Bar[], entryTs: number): number | null {
  const bull = side === 'CE';
  const risk = Math.abs(entry - initialStop);
  if (!(risk > 0)) return null;
  const path = bars.filter((b) => b.bucketTs > entryTs && istMin(b.bucketTs * 1000) <= SQUARE_OFF_MIN).sort((a, b) => a.bucketTs - b.bucketTs);
  if (path.length === 0) return null;
  let stop = initialStop;
  let extreme = entry;
  for (const b of path) {
    if (bull ? b.low <= stop : b.high >= stop) return (bull ? stop - entry : entry - stop) / risk;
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

interface Obs {
  date: string;
  symbol: string;
  side: 'CE' | 'PE';
  min: number;
  rank: number;
  tfR: number;
  deltaR: number | null;
  pct: number | null;
  gates: GateStrip;
  /** Raw values behind the threshold checks, for the bucket tables. */
  pool: number | null;
  sinceEntry: number | null;
  firstCandle: number | null;
  fromPrevCloseAdr: number | null;
  /** Candidate climbing score (see climbScores): percentile of the money-in rate / of the OI build-up, 0 when not rising. */
  pR: number | null;
  pOI: number | null;
  pRrob: number | null;
  pOIrob: number | null;
  r: number | null;
}

// ── Candidate "climbing" score — percentile of TF R-Factor gain AND of NSE OI build-up, the LOWER of the two ──
/** Percentile of v inside sorted ascending values (ties count half). */
function pctRank(sorted: number[], v: number): number {
  let less = 0;
  let eq = 0;
  for (const x of sorted) {
    if (x < v) less++;
    else if (x === v) eq++;
  }
  return (less + eq / 2) / sorted.length;
}
const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const GRID = [0, 1, 2, 3, 4, 5, 6]; // t, t-5, … t-30 (minutes ×5)
/** Two readings of "how much did it rise over the last 30 min": endpoints, and 6 × the median 5-min step (robust to one lump). */
function risePair(series: (number | null)[]): { end: number | null; rob: number | null } {
  if (series.some((v) => v == null)) return { end: null, rob: null };
  const v = series as number[]; // v[0] = now … v[6] = 30 min ago
  const steps: number[] = [];
  for (let i = 0; i < 6; i++) steps.push(v[i] - v[i + 1]);
  return { end: v[0] - v[6], rob: 6 * median(steps) };
}

// ── statistics over (date, symbol) clusters ────────────────────────────────────────────────────
interface Stat {
  obs: number;
  clusters: number;
  mean: number;
  se: number;
  win: number;
}
function stat(rows: Obs[]): Stat | null {
  const withR = rows.filter((o) => o.r != null);
  if (withR.length === 0) return null;
  const by = new Map<string, number[]>();
  for (const o of withR) {
    const k = `${o.date}|${o.symbol}`;
    const a = by.get(k) ?? [];
    a.push(o.r as number);
    by.set(k, a);
  }
  const cm = [...by.values()].map((a) => a.reduce((x, y) => x + y, 0) / a.length);
  const n = cm.length;
  const mean = cm.reduce((x, y) => x + y, 0) / n;
  const sd = n > 1 ? Math.sqrt(cm.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)) : NaN;
  return { obs: withR.length, clusters: n, mean, se: sd / Math.sqrt(n), win: cm.filter((v) => v > 0).length / n };
}
const f = (v: number, d = 2) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '  n/a');
const cell = (s: Stat | null) =>
  s == null ? '—'.padEnd(34) : `${String(s.clusters).padStart(4)} names ${f(s.mean)}R ±${Number.isFinite(s.se) ? s.se.toFixed(2) : 'n/a'} win ${Math.round(s.win * 100)}%`.padEnd(34);

function reportClimbScore(obs: Obs[], allOtherPass: (o: Obs, k: keyof GateStrip) => boolean): void {
  const line = '═'.repeat(110);
  const hasScore = (o: Obs) => o.pR != null && o.pOI != null;
  const lower = (a: number | null, b: number | null) => (a == null || b == null ? null : Math.min(a, b));
  const variants: { name: string; get: (o: Obs) => number | null }[] = [
    { name: 'money-rate only (endpoint)', get: (o) => o.pR },
    { name: 'OI build-up only (endpoint)', get: (o) => o.pOI },
    { name: 'NEW score = lower of the two (endpoint)', get: (o) => lower(o.pR, o.pOI) },
    { name: 'NEW score = lower of the two (robust median step)', get: (o) => lower(o.pRrob, o.pOIrob) },
  ];
  console.log(`\n${line}\n  E. CANDIDATE CLIMBING SCORE vs the current rule ("TF R-Factor rose > ${CFG.minDeltaR} in 30 min")\n${line}`);
  console.log(`  scored observations: ${obs.filter(hasScore).length} of ${obs.length} (needs a full 30-min history on both feeds)`);
  const cur = obs.filter(hasScore);
  console.log(`  ${'current rule'.padEnd(52)}${cell(stat(cur.filter((o) => o.gates.climbing === true)))}${cell(stat(cur.filter((o) => o.gates.climbing === false)))}  (pass | fail)`);
  console.log(`  ${'—'.padEnd(52)}${'flagged (score ≥ 0.5)'.padEnd(34)}${'not flagged'.padEnd(34)}`);
  for (const v of variants) {
    const g = cur.filter((o) => v.get(o) != null);
    console.log(`  ${v.name.padEnd(52)}${cell(stat(g.filter((o) => (v.get(o) as number) >= 0.5)))}${cell(stat(g.filter((o) => (v.get(o) as number) < 0.5)))}`);
  }
  const main = variants[2];
  console.log(`\n  Score bands (NEW, endpoint) — does a higher score mean a better trade?`);
  const bands: [string, number, number][] = [['0 (not rising)', -1, 0.000001], ['0 – 0.25', 0.000001, 0.25], ['0.25 – 0.5', 0.25, 0.5], ['0.5 – 0.75', 0.5, 0.75], ['0.75 – 1', 0.75, 1.0001]];
  for (const [nm, lo, hi] of bands) {
    const g = cur.filter((o) => { const v = main.get(o); return v != null && v >= lo && v < hi; });
    console.log(`  ${nm.padEnd(18)}${cell(stat(g))}  (${g.length} obs)`);
  }
  console.log(`\n  Does it add anything the current rule lacks? (agreement table)`);
  for (const [a, b] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    const g = cur.filter((o) => (o.gates.climbing === true) === a && ((main.get(o) ?? 0) >= 0.5) === b);
    console.log(`  current ${a ? 'PASS' : 'FAIL'} · new ${b ? 'FLAG' : 'no  '}   ${cell(stat(g))}  (${g.length} obs)`);
  }
  console.log(`\n  Among stocks passing the OTHER 8 checks (what the auto-trader would see):`);
  const others = cur.filter((o) => allOtherPass(o, 'climbing'));
  console.log(`  ${'current rule pass'.padEnd(30)}${cell(stat(others.filter((o) => o.gates.climbing === true)))}`);
  console.log(`  ${'new score flagged'.padEnd(30)}${cell(stat(others.filter((o) => (main.get(o) ?? 0) >= 0.5)))}`);
  console.log(`  ${'both'.padEnd(30)}${cell(stat(others.filter((o) => o.gates.climbing === true && (main.get(o) ?? 0) >= 0.5)))}`);
  console.log(`  ${'new flagged but current fails'.padEnd(30)}${cell(stat(others.filter((o) => o.gates.climbing !== true && (main.get(o) ?? 0) >= 0.5)))}`);
}

async function main(): Promise<void> {
  const dates = (
    await q(`SELECT DISTINCT date(datetime(capturedAt,'+5 hours','+30 minutes')) d FROM tf_live_captures WHERE endpoint IN (${TF_RACE_ENDPOINTS_SQL}) AND status='success' ORDER BY d`)
  ).map((r) => String(r.d));
  const eligible = new Set((await getTfEligibleSectors()).keys());
  const obs: Obs[] = [];
  const skippedDays: string[] = [];

  for (const date of dates) {
    let boards: TfBoardAt[] = [];
    try {
      boards = await getTfBoardsForDate(date);
    } catch {
      /* unreadable day */
    }
    if (boards.length < 2) {
      skippedDays.push(`${date} (no usable boards)`);
      continue;
    }
    const rows = await q(`SELECT symbol,bucketTs,open,high,low,close,volume FROM fyers_candles WHERE date=? AND instrument='EQ' ORDER BY symbol,bucketTs`, date);
    if (rows.length === 0) {
      skippedDays.push(`${date} (no EQ candles)`);
      continue;
    }
    const bySym = new Map<string, Bar[]>();
    for (const b of rows) {
      const a = bySym.get(String(b.symbol)) ?? [];
      a.push({ bucketTs: Number(b.bucketTs), open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), volume: Number(b.volume ?? 0) });
      bySym.set(String(b.symbol), a);
    }
    // NSE's OI Build-up and Most Active lists as recorded every 5 min (rank_snapshots, already filtered to the
    // F&O / lot-band universe /live shows; rank = position in that visible list).
    const rankRows = await q(`SELECT bucketTs,feed,symbol,rank FROM rank_snapshots WHERE date=? AND feed IN ('oi','active-value','active-volume') ORDER BY bucketTs`, date);
    const rankBuckets = new Map<number, { oi: Map<string, number>; active: Map<string, number> }>();
    for (const r of rankRows) {
      const t = Number(r.bucketTs);
      const b = rankBuckets.get(t) ?? { oi: new Map<string, number>(), active: new Map<string, number>() };
      const sym = String(r.symbol);
      const rk = Number(r.rank);
      if (r.feed === 'oi') b.oi.set(sym, rk);
      else b.active.set(sym, Math.min(rk, b.active.get(sym) ?? Infinity));
      rankBuckets.set(t, b);
    }
    const rankTimes = [...rankBuckets.keys()].sort((a, b) => a - b);
    // NSE futures+options OI % change since yesterday's close, per symbol every 5 min (fyers_candles FUT rows).
    const oiRows = await q(`SELECT symbol,bucketTs,nseOiPct FROM fyers_candles WHERE date=? AND instrument='FUT' AND nseOiPct IS NOT NULL ORDER BY bucketTs`, date);
    const oiSeries = new Map<string, { m: number; pct: number }[]>();
    for (const r of oiRows) {
      const a = oiSeries.get(String(r.symbol)) ?? [];
      a.push({ m: istMin(Number(r.bucketTs) * 1000), pct: Number(r.nseOiPct) });
      oiSeries.set(String(r.symbol), a);
    }
    /** OI % at minute m: the latest 5-min bucket that STARTED before m (no lookahead). */
    const oiAt = (symbol: string, m: number): number | null => {
      const a = oiSeries.get(symbol);
      if (!a) return null;
      for (let i = a.length - 1; i >= 0; i--) if (a[i].m < m) return a[i].pct;
      return null;
    };
    const oi = await q(`SELECT symbol,bucketTs,premValueCr FROM oi_intraday WHERE date=? ORDER BY symbol,bucketTs`, date);
    const oiBy = new Map<string, { bucketTs: number; premValueCr: number | null }[]>();
    for (const r of oi) {
      const a = oiBy.get(String(r.symbol)) ?? [];
      a.push({ bucketTs: Number(r.bucketTs), premValueCr: r.premValueCr == null ? null : Number(r.premValueCr) });
      oiBy.set(String(r.symbol), a);
    }

    for (const em of MINUTES) {
      const race = tfCandidatesAtMinute(boards, em, TF_RACE_MAX_RANK, eligible);
      if (!race.available) continue;
      const asOfIso = new Date(`${date}T${String(Math.floor(em / 60)).padStart(2, '0')}:${String(em % 60).padStart(2, '0')}:59+05:30`).toISOString();
      const beacons = await getTfBeaconsAt(date, asOfIso).catch(() => new Map<string, TfBeacon>());
      const baselines = await loadDayBaselines(race.runners.map((r) => r.symbol), date);
      // ── Climbing score inputs for the WHOLE eligible board at this minute (percentiles need the crowd) ──
      const boardAt = (m: number) => [...boards].reverse().find((b) => b.minuteIST <= m) ?? null;
      const gridBoards = GRID.map((k) => boardAt(em - 5 * k));
      const nowBoard = gridBoards[0];
      const rUniverse = new Map<string, { end: number | null; rob: number | null }>();
      const oiUniverse = new Map<string, { end: number | null; rob: number | null }>();
      if (nowBoard) {
        for (const sym of nowBoard.rank.keys()) {
          if (!eligible.has(sym)) continue;
          rUniverse.set(sym, risePair(gridBoards.map((b) => b?.rFactor.get(sym) ?? null)));
        }
      }
      for (const sym of eligible) oiUniverse.set(sym, risePair(GRID.map((k) => oiAt(sym, em - 5 * k))));
      const sortedOf = (m: Map<string, { end: number | null; rob: number | null }>, key: 'end' | 'rob') =>
        [...m.values()].map((v) => v[key]).filter((v): v is number => v != null).sort((a, b) => a - b);
      const sorted = {
        rEnd: sortedOf(rUniverse, 'end'), rRob: sortedOf(rUniverse, 'rob'),
        oEnd: sortedOf(oiUniverse, 'end'), oRob: sortedOf(oiUniverse, 'rob'),
      };
      /** Percentile of the crowd, but 0 when the thing is not rising at all. */
      const score = (v: number | null, arr: number[]): number | null => (v == null || arr.length < 20 ? null : v <= 0 ? 0 : pctRank(arr, v));
      // Latest recorded snapshot whose bucket STARTED before this scan minute and is no older than 10 min.
      let snap: { oi: Map<string, number>; active: Map<string, number> } | null = null;
      for (let i = rankTimes.length - 1; i >= 0; i--) {
        const m = istMin(rankTimes[i] * 1000);
        if (m < em && em - m <= 10) {
          snap = rankBuckets.get(rankTimes[i]) ?? null;
          break;
        }
      }
      const nseListsAt = (symbol: string) => {
        if (snap == null) return { oiBuildupRank: null, mostActiveRank: null, complete: false };
        const oiRank = snap.oi.get(symbol);
        const actRank = snap.active.get(symbol);
        return {
          oiBuildupRank: oiRank != null && oiRank <= OI_CUT ? oiRank : null,
          mostActiveRank: actRank ?? null,
          complete: snap.oi.size > 0,
        };
      };

      for (const runner of race.runners) {
        const sb = (bySym.get(runner.symbol) ?? []).filter((b) => b.high > 0);
        const side: 'CE' | 'PE' = (runner.pctChange ?? 0) > 0 ? 'CE' : 'PE';
        const entryTs = sb.find((b) => istMin(b.bucketTs * 1000) >= em)?.bucketTs;
        let ctx: TfSymbolContext;
        let r: number | null = null;
        if (entryTs == null) {
          ctx = { dayMovePct: null, breakout: null, breakout15: null, tfBeacon: beacons.get(runner.symbol)?.dir ?? null, premValueCr: null, sinceEntryPct: null, stretch: null, nseLists: nseListsAt(runner.symbol) };
        } else {
          const prior = sb.filter((b) => b.bucketTs < entryTs);
          const entry = sb.find((b) => b.bucketTs === entryTs)!.open;
          const sc = deriveSessionContext(prior);
          const prem = [...(oiBy.get(runner.symbol) ?? [])].reverse().find((x) => x.bucketTs <= entryTs)?.premValueCr ?? null;
          ctx = {
            dayMovePct: dayMoveFromBars(sb, entry, side),
            breakout: orbBreak(side, entry, sc.openRangeComplete, sc.openRangeHigh, sc.openRangeLow),
            breakout15: orbBreak(side, entry, sc.openRange15Complete, sc.openRange15High, sc.openRange15Low),
            tfBeacon: beacons.get(runner.symbol)?.dir ?? null,
            premValueCr: prem,
            sinceEntryPct: sinceEntryFromBars(sb, entry, side),
            stretch: measureStretch(prior, entry, side, baselines.get(runner.symbol) ?? null),
            nseLists: nseListsAt(runner.symbol),
          };
          if (prior.length >= 10 && entry > 0) {
            const plan = buildSpotPlan(side, entry, sb, sc, entryTs, { atrMult: 0, minRiskPct: MIN_RISK_PCT });
            if (plan.slSpot != null) r = walk(side, entry, plan.slSpot, sb, entryTs);
          }
        }
        obs.push({
          date,
          symbol: runner.symbol,
          side,
          min: em,
          rank: runner.rankNow,
          tfR: runner.rFactorNow,
          deltaR: runner.deltaR,
          pct: runner.pctChange,
          gates: gateStrip(runner.deltaR, runner.pctChange, ctx, CFG),
          pool: ctx.premValueCr ?? null,
          sinceEntry: ctx.sinceEntryPct ?? null,
          firstCandle: ctx.stretch?.firstCandle ?? null,
          fromPrevCloseAdr: ctx.stretch?.fromPrevCloseAdr ?? null,
          pR: score(rUniverse.get(runner.symbol)?.end ?? null, sorted.rEnd),
          pOI: score(oiUniverse.get(runner.symbol)?.end ?? null, sorted.oEnd),
          pRrob: score(rUniverse.get(runner.symbol)?.rob ?? null, sorted.rRob),
          pOIrob: score(oiUniverse.get(runner.symbol)?.rob ?? null, sorted.oRob),
          r,
        });
      }
    }
  }

  // ── report ────────────────────────────────────────────────────────────────────────────────────
  const line = '═'.repeat(110);
  const withOutcome = obs.filter((o) => o.r != null);
  console.log(`\n${line}\n  ENTRY-CHECKPOINT RESEARCH — scans ${MINUTES.length ? `${Math.floor(MINUTES[0] / 60)}:${String(MINUTES[0] % 60).padStart(2, '0')}–${Math.floor(ENTRY_END / 60)}:${String(ENTRY_END % 60).padStart(2, '0')}` : ''} every ${STEP_MIN} min · TF top ${TF_RACE_MAX_RANK} (eligible)\n${line}`);
  console.log(`  sessions used: ${new Set(obs.map((o) => o.date)).size} (${[...new Set(obs.map((o) => o.date))].join(', ')})`);
  if (skippedDays.length) console.log(`  skipped: ${skippedDays.join('; ')}`);
  console.log(`  observations: ${obs.length} · with a tradable outcome: ${withOutcome.length} · distinct (date,stock): ${new Set(obs.map((o) => o.date + o.symbol)).size}`);
  console.log(`  OI Build-up counted as visible: stored ranks 1–${OI_CUT} (from rank_snapshots) · Most Active: every stored name`);
  console.log(`  baseline — EVERY TF top-${TF_RACE_MAX_RANK} runner, no check applied:  ${cell(stat(obs))}`);

  const pass = (o: Obs, k: keyof GateStrip) => o.gates[k] === true;
  const allOtherPass = (o: Obs, k: keyof GateStrip) => GATE_ORDER.every((g) => g === k || pass(o, g));

  console.log(`\n${'─'.repeat(110)}\n  A. EACH CHECK ALONE — pass vs fail (R is per-trade at 1R = the stop; ± = standard error over (date,stock) clusters)\n${'─'.repeat(110)}`);
  console.log(`  ${'check'.padEnd(24)}${'PASS'.padEnd(34)}${'FAIL'.padEnd(34)}${'unknown(grey)'.padEnd(8)}`);
  for (const k of GATE_ORDER) {
    const p = obs.filter((o) => o.gates[k] === true);
    const fl = obs.filter((o) => o.gates[k] === false);
    const un = obs.filter((o) => o.gates[k] == null);
    console.log(`  ${(GATE_LABEL[k] as string).padEnd(24)}${cell(stat(p))}${cell(stat(fl))}${String(un.length).padStart(6)} obs`);
  }

  console.log(`\n${'─'.repeat(110)}\n  B. WHAT EACH CHECK REMOVES — the other 8 pass, this one passes (= would be picked) vs this one fails\n${'─'.repeat(110)}`);
  console.log(`  ${'check'.padEnd(24)}${'others pass + THIS passes'.padEnd(34)}${'others pass + THIS FAILS'.padEnd(34)}`);
  for (const k of GATE_ORDER) {
    const base = obs.filter((o) => allOtherPass(o, k));
    console.log(`  ${(GATE_LABEL[k] as string).padEnd(24)}${cell(stat(base.filter((o) => o.gates[k] === true)))}${cell(stat(base.filter((o) => o.gates[k] === false)))}`);
  }

  console.log(`\n${'─'.repeat(110)}\n  C. BY HOW MANY OF THE 9 CHECKS PASS\n${'─'.repeat(110)}`);
  for (let n = 0; n <= GATE_ORDER.length; n++) {
    const g = obs.filter((o) => GATE_ORDER.filter((k) => o.gates[k] === true).length === n);
    if (g.length) console.log(`  ${String(n).padStart(2)} of ${GATE_ORDER.length} pass   ${cell(stat(g))}  (${g.length} obs)`);
  }

  const buckets = (title: string, vals: (o: Obs) => number | null, edges: number[], unit = '') => {
    console.log(`\n${'─'.repeat(110)}\n  ${title}\n${'─'.repeat(110)}`);
    const names: string[] = [];
    for (let i = 0; i <= edges.length; i++) {
      names.push(i === 0 ? `< ${edges[0]}${unit}` : i === edges.length ? `≥ ${edges[edges.length - 1]}${unit}` : `${edges[i - 1]} – ${edges[i]}${unit}`);
    }
    names.forEach((nm, i) => {
      const g = obs.filter((o) => {
        const v = vals(o);
        if (v == null) return false;
        const idx = edges.findIndex((e) => v < e);
        return (idx === -1 ? edges.length : idx) === i;
      });
      console.log(`  ${nm.padEnd(16)}${cell(stat(g))}  (${g.length} obs)`);
    });
    console.log(`  ${'no reading'.padEnd(16)}${cell(stat(obs.filter((o) => vals(o) == null)))}  (${obs.filter((o) => vals(o) == null).length} obs)`);
  };
  console.log(`\n${line}\n  D. THE THRESHOLDS THEMSELVES — outcome by value, all runners (current rule in brackets)\n${line}`);
  buckets(`② climbing — TF R-Factor rise over 30 min   [rule: > ${CFG.minDeltaR}]`, (o) => o.deltaR, [0.05, 0.3, 0.6, 1.0]);
  buckets(`③ moving — |TF % change|   [rule: ≥ ${CFG.minAbsPctChange}%]`, (o) => (o.pct == null ? null : Math.abs(o.pct)), [0.3, 0.75, 1.5, 2.5], '%');
  buckets(`options pool ₹ Cr   [rule: ≥ ${CFG.minPremValueCr}]`, (o) => o.pool, [20, 50, 100, 250]);
  buckets(`not extended — move since 09:45 in trade direction   [rule: < ${CFG.maxSinceEntryPct}%]`, (o) => o.sinceEntry, [0, 1, 2, 3], '%');
  buckets(`not chasing — 09:15 candle ÷ normal daily range   [rule: < ${CFG.maxFirstCandleAdr}×]`, (o) => o.firstCandle, [0.75, 1.0, 1.25, 1.5], '×');
  buckets(`not chasing — move from prev close ÷ normal daily range   [rule: < ${CFG.maxFromPrevCloseAdr}×]`, (o) => o.fromPrevCloseAdr, [0.5, 1.0, 1.5, 2.0], '×');
  buckets(`TF Intraday-Boost rank now   [rule: top ${TF_RACE_MAX_RANK}]`, (o) => o.rank, [3, 6, 11]);
  buckets(`TF R-Factor level`, (o) => o.tfR, [1.4, 2, 3, 4]);

  reportClimbScore(obs, allOtherPass);

  console.log(`\n${'─'.repeat(110)}\n  READ THIS BEFORE BELIEVING ANY LINE\n${'─'.repeat(110)}`);
  console.log('  1. ± is over (date,stock) clusters. A difference smaller than ~2× its ± is noise, not a finding.');
  console.log('  2. Small samples: a check that "removed 3 names" proves nothing either way. Look at the cluster counts.');
  console.log('  3. "in OI / active list" is rebuilt from rank_snapshots (stored OI board = filtered top 50, so "visible" is approximated by the first RESEARCH_OI_CUT ranks).');
  console.log('  4. Spot path only — no option theta or spread. Thresholds were set on parts of this same data.');
  console.log('  5. Names without recorded EQ candles have no outcome and are not counted in any R figure.\n');

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
