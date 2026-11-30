/**
 * PROOF HARNESS for the TF Running Race selector — "how much would we have made".
 *
 *   pnpm exec tsx scripts/replay-tf-selector.ts
 *
 * Replays every session that has TradeFinder captures through the SAME pure
 * modules the live engine uses — `tfCandidatesAtMinute`, `selectTfCandidates`,
 * `buildSpotPlan`, `trailedSpotStop` — so a number printed here and a live pick
 * cannot diverge through code drift. Nothing is re-implemented locally except
 * the bar walk, which is what a live position guard does tick by tick.
 *
 * NO LOOKAHEAD. At each decision minute the board is filtered to captures at or
 * before that minute, the accumulation rate is measured against a board ≥30 min
 * earlier, opening-range checks use only bars strictly before the entry
 * bucket, and the entry price is the entry bar's OPEN. A same-candle tie between
 * stop and target resolves to the STOP — never flatter than reality.
 *
 * ── WHAT THIS CANNOT TELL YOU (read before believing the total) ─────────────
 *
 *  1. THETA IS NOT MODELLED. The walk is on SPOT. Holding an option to the
 *     square-off pays a full day of time decay that a spot path cannot see, and
 *     this exit model holds LONGER than the fixed-target one it replaces. Every
 *     rupee figure below is therefore OPTIMISTIC by an unmeasured amount.
 *  2. Three sessions. TF captures begin 2026-08-08 and cannot be backfilled —
 *     TF is live-capture only, so this sample grows one session per day.
 *  3. ~100 rule variants were tried on this same data. Thresholds are FITTED;
 *     a good t here is partly a multiple-comparisons artefact.
 *  4. Fills are assumed at the bar open with no slippage and no spread.
 *
 * The harness prints these with the results, every run, on purpose.
 */

process.loadEnvFile('.env.local');

import { prisma } from '@/lib/db';
import { getTfBoardsForDate, tfCandidatesAtMinute, type TfBoardAt } from '@/lib/tf-live/race';
import { getTfEligibleSectors } from '@/lib/trade-suggest/candidates';
import { DEFAULT_TF_SELECTOR_CONFIG, selectTfCandidates, type TfSelectorConfig, type TfSymbolContext } from '@/lib/tf-live/selector';
import { firstNeed, gateStrip, GATE_LABEL, GATE_ORDER } from '@/lib/tf-live/board-view';
import { getTfBeaconsAt } from '@/lib/tf-live/beacon';
import { dayMoveFromBars, loadDayBaselines, orbBreak, sinceEntryFromBars } from '@/lib/tf-live/context';
import { measureStretch } from '@/lib/tf-live/stretch';
import { OI_DISPLAY } from '@/lib/nse/live-lists';
import type { TfBeacon } from '@/lib/tf-live/parse';
import { buildSpotPlan } from '@/lib/trade-suggest/scoring';
import { trailedSpotStop } from '@/lib/auto-trade/risk/trailing-stop';
import { deriveSessionContext } from '@/lib/signals/session-context';
import { MIN_RISK_PCT, TF_RACE_MAX_RANK, TRAIL_R } from '@/lib/trade-suggest/config';
import { DEFAULT_SETTINGS } from '@/lib/auto-trade/config';
import { getAutoTradeSettings } from '@/lib/auto-trade/settings';
import { TF_RACE_ENDPOINTS_SQL } from '../lib/tf-live/endpoints';
import { OB_DEFAULT_CONFIG, replayOrderBlocks, type ObConfig } from '@/lib/order-blocks/engine';
import { loadObBars, OB_SOURCE, summarizeOrderBlocks } from '@/lib/order-blocks/read';

const q = (sql: string, ...p: unknown[]) =>
  prisma.$queryRawUnsafe(sql, ...p) as Promise<Record<string, unknown>[]>;

/** 1R in rupees — the per-lot risk ceiling the entry gate enforces. */
const RISK_RUPEES = DEFAULT_SETTINGS.maxRiskPerLotRupees;
const SQUARE_OFF_MIN = 15 * 60 + 12;
// ── Variant knobs (env) — measure an alternative WITHOUT editing the live config ──
//   REPLAY_ENTRY_END=750          last entry minute (IST minute-of-day; default 660 = 11:00)
//   REPLAY_MAX_RANK=20            TF board rank cap (default TF_RACE_MAX_RANK)
//   REPLAY_MAX_TRADES=1           trades per day (default the auto-trade setting)
//   REPLAY_SELECTOR='{"maxSinceEntryPct":99}'   selector threshold overrides (JSON)
//   REPLAY_MIN_RISK_PCT=1.5        minimum spot stop distance in % (default MIN_RISK_PCT)
//   REPLAY_TRACE='2026-10-13:HCLTECH,2026-10-12:DABUR'   print every check for these names
const ENTRY_END = Number(process.env.REPLAY_ENTRY_END ?? 11 * 60);
const ENTRY_MINUTES: number[] = [];
//   REPLAY_STEP_MIN=5   minutes between replayed scans (default 15; the live poller scans every 5)
const STEP_MIN = Number(process.env.REPLAY_STEP_MIN ?? 15);
for (let m = 9 * 60 + 45; m <= ENTRY_END; m += STEP_MIN) ENTRY_MINUTES.push(m);
const MAX_RANK = Number(process.env.REPLAY_MAX_RANK ?? TF_RACE_MAX_RANK);
// Trades per day = the operator's LIVE runtime setting (auto_trade_settings), not the coded default — the replay
// must cap entries the way the app actually does (2026-12-01: the app runs 3/day, the default is 2).
// REPLAY_MAX_TRADES still overrides. Set in main() once the settings are read.
let MAX_TRADES_PER_DAY = DEFAULT_SETTINGS.maxTradesPerDay;
let MAX_TRADES_SOURCE = 'coded default';
const SELECTOR_CFG: TfSelectorConfig = {
  ...DEFAULT_TF_SELECTOR_CONFIG,
  ...(process.env.REPLAY_SELECTOR ? (JSON.parse(process.env.REPLAY_SELECTOR) as Partial<TfSelectorConfig>) : {}),
};
const MIN_RISK = Number(process.env.REPLAY_MIN_RISK_PCT ?? MIN_RISK_PCT);
const TRACE = new Set((process.env.REPLAY_TRACE ?? '').split(',').map((s) => s.trim()).filter(Boolean));
//   REPLAY_OB_VETO=off|inside|1|2  candidate 11th check (operator 2026-11-30, option A): refuse a pick when
//     price is INSIDE a live opposite order block, or (numeric k) an opposite zone starts within k × the
//     trade's own risk ahead of entry. Zones from bars completed BEFORE the entry bar (loadObBars — the
//     live AI's read), so no lookahead. Default off = today's selector.
const OB_VETO = (process.env.REPLAY_OB_VETO ?? 'off').trim();
const OB_VETO_K = OB_VETO === 'off' || OB_VETO === 'inside' ? null : Number(OB_VETO);
if (OB_VETO_K !== null && !(OB_VETO_K > 0)) throw new Error(`REPLAY_OB_VETO must be off, inside or a positive number (got "${OB_VETO}")`);

/** The candidate 11th check: does a live opposite order block stand in this trade's way at entry? */
async function obVeto(
  symbol: string, date: string, side: 'CE' | 'PE', entry: number, stop: number, entryTs: number
): Promise<{ blocked: boolean; why: string }> {
  if (OB_VETO === 'off') return { blocked: false, why: '' };
  // Completed bars only: loadObBars drops any bar whose end is after asOf (= the entry bar's start).
  const { bars } = await loadObBars(symbol, date, entryTs * 1000);
  const state = replayOrderBlocks(symbol, OB_SOURCE, bars, OB_DEFAULT_CONFIG);
  const dayStart = bars.find((b) => b.date === date)?.startMs ?? Number.POSITIVE_INFINITY;
  const today = state.blocks.filter((b) => b.confirmedAtMs > dayStart);
  const read = summarizeOrderBlocks(today, side === 'CE' ? 'bullish' : 'bearish', entry, (state.atr.at(-1) ?? null) !== null);
  const a = read.against;
  if (a == null) return { blocked: false, why: '' };
  if (a.distancePct === 0) return { blocked: true, why: `inside opposite zone ${a.zoneLow}-${a.zoneHigh}` };
  const riskPct = (Math.abs(entry - stop) / entry) * 100;
  if (OB_VETO_K !== null && a.distancePct <= OB_VETO_K * riskPct) {
    return { blocked: true, why: `opposite zone ${a.zoneLow}-${a.zoneHigh} ${a.distancePct}% ahead ≤ ${OB_VETO_K}R (${riskPct.toFixed(2)}%)` };
  }
  return { blocked: false, why: '' };
}

//   REPLAY_OB_DOOR=off|3|2|both   SECOND ENTRY DOOR (operator 2026-12-01, an OR path): a TF top-N name that is
//     still climbing, moving, has the options pool and is in the OI / active list — but fails the chart-timing
//     checks (ORB, beacon, not extended, not chasing, move started) — may still enter when an order block ON ITS
//     SIDE was confirmed in the last OB_DOOR_FRESH_MIN minutes under the 3/3 rule, the 3/2 rule, or either.
//     Same stop, trail, daily cap and halt as door 1. Zones from bars completed before the entry bar only.
const OB_DOOR = (process.env.REPLAY_OB_DOOR ?? 'off').trim();
if (!['off', '3', '2', 'both'].includes(OB_DOOR)) throw new Error(`REPLAY_OB_DOOR must be off, 3, 2 or both (got "${OB_DOOR}")`);
const OB_DOOR_FRESH_MIN = 15;
//   REPLAY_OB_BODY_ATR=1.0   breakout-candle strength for door 2 (body ≥ k × ATR14); default = the engine's.
const OB_DOOR_BODY_ATR = process.env.REPLAY_OB_BODY_ATR ? Number(process.env.REPLAY_OB_BODY_ATR) : OB_DEFAULT_CONFIG.minBodyAtr;
//   REPLAY_OB_CONFIRM=on|off  door 2 also needs the LAST CLOSED candle to close the trade's way (green for CE).
const OB_DOOR_CONFIRM = (process.env.REPLAY_OB_CONFIRM ?? 'on').trim() !== 'off';
const OB_DOOR_RULES: ObConfig[] = (
  OB_DOOR === '3' ? [{ ...OB_DEFAULT_CONFIG, left: 3, right: 3 }]
  : OB_DOOR === '2' ? [{ ...OB_DEFAULT_CONFIG, left: 3, right: 2 }]
  : OB_DOOR === 'both' ? [{ ...OB_DEFAULT_CONFIG, left: 3, right: 3 }, { ...OB_DEFAULT_CONFIG, left: 3, right: 2 }]
  : []
).map((c) => ({ ...c, minBodyAtr: OB_DOOR_BODY_ATR }));

/** Door 2: a fresh order block on the trade's side, confirmed within OB_DOOR_FRESH_MIN before the entry bar. */
async function obDoor(symbol: string, date: string, side: 'CE' | 'PE', entryTs: number): Promise<string | null> {
  const asOf = entryTs * 1000;
  const { bars } = await loadObBars(symbol, date, asOf);
  const dayStart = bars.find((b) => b.date === date)?.startMs ?? Number.POSITIVE_INFINITY;
  const want = side === 'CE' ? 'bullish' : 'bearish';
  for (const cfg of OB_DOOR_RULES) {
    const state = replayOrderBlocks(symbol, OB_SOURCE, bars, cfg);
    const z = state.blocks.find(
      (b) => b.side === want && b.confirmedAtMs > dayStart && b.confirmedAtMs <= asOf &&
        asOf - b.confirmedAtMs <= OB_DOOR_FRESH_MIN * 60_000 &&
        (b.state === 'confirmed_active' || b.state === 'retested')
    );
    if (z) return `${cfg.left}/${cfg.right} ${want} ${z.zoneLow}-${z.zoneHigh} @${hhmm(istMin(z.confirmedAtMs))}`;
  }
  return null;
}

const istMin = (ms: number): number => {
  const p = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  return Number(p.find((x) => x.type === 'hour')!.value) * 60 + Number(p.find((x) => x.type === 'minute')!.value);
};
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const inr = (n: number) => `${n < 0 ? '-' : '+'}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`;

/** Recorded OHLCV shape used by the shared plan and path evaluator. */
interface Bar { bucketTs: number; open: number; high: number; low: number; close: number; volume: number }
interface Trade {
  date: string; symbol: string; side: 'CE' | 'PE'; entryMin: number;
  entry: number; stop: number; r: number; exit: string; tfR: number; deltaR: number; premCr: number;
  /** 1 = the TF selector (all checks); 2 = the order-block door (REPLAY_OB_DOOR). */
  door: 1 | 2; why?: string;
}

/** Walk the path: stop (with trail) or square-off. Stop wins a same-candle tie. */
function walk(side: 'CE' | 'PE', entry: number, initialStop: number, bars: Bar[], entryTs: number) {
  const bull = side === 'CE';
  const risk = Math.abs(entry - initialStop);
  if (!(risk > 0)) return null;
  const path = bars.filter((b) => b.bucketTs > entryTs && istMin(b.bucketTs * 1000) <= SQUARE_OFF_MIN)
    .sort((a, b) => a.bucketTs - b.bucketTs);
  if (path.length === 0) return null;

  let stop = initialStop;
  let extreme = entry;
  for (const b of path) {
    // Stop is checked FIRST and against the stop as it stood entering this bar —
    // trailing on the same bar that stopped us out would be lookahead.
    if (bull ? b.low <= stop : b.high >= stop) {
      return { r: (bull ? stop - entry : entry - stop) / risk, exit: stop === initialStop ? 'stop' : 'trail' };
    }
    extreme = bull ? Math.max(extreme, b.high) : Math.min(extreme, b.low);
    stop = trailedSpotStop({
      direction: bull ? 'bullish' : 'bearish',
      entrySpot: entry, currentStop: stop, riskPoints: risk, favourableExtreme: extreme, trailR: TRAIL_R,
    });
  }
  const close = path[path.length - 1].close;
  return { r: (bull ? close - entry : entry - close) / risk, exit: 'square-off' };
}

async function main(): Promise<void> {
  if (process.env.REPLAY_MAX_TRADES) {
    MAX_TRADES_PER_DAY = Number(process.env.REPLAY_MAX_TRADES);
    MAX_TRADES_SOURCE = 'REPLAY_MAX_TRADES';
  } else {
    MAX_TRADES_PER_DAY = (await getAutoTradeSettings()).maxTradesPerDay;
    MAX_TRADES_SOURCE = 'live app setting';
  }
  const dates = (await q(
    `SELECT DISTINCT date(datetime(capturedAt,'+5 hours','+30 minutes')) d
     FROM tf_live_captures WHERE endpoint IN (${TF_RACE_ENDPOINTS_SQL}) AND status='success' ORDER BY d`
  )).map((r) => String(r.d));
  // Same eligibility the live engine applies (today's lot bands — they rarely change).
  const eligible = new Set((await getTfEligibleSectors()).keys());

  console.log('\n' + '═'.repeat(92));
  console.log('  TF RUNNING RACE SELECTOR — REPLAY');
  console.log(`  ${dates.length} session(s) with TF captures: ${dates.join(', ')}`);
  console.log(`  1R = ₹${RISK_RUPEES.toLocaleString('en-IN')} · stop ${MIN_RISK_PCT}% · trail ${TRAIL_R}R · max ${MAX_TRADES_PER_DAY} trades/day (${MAX_TRADES_SOURCE}) · OB veto ${OB_VETO} · OB door ${OB_DOOR} (body ≥ ${OB_DOOR_BODY_ATR}×ATR, confirm candle ${OB_DOOR_CONFIRM ? 'on' : 'off'})`);
  console.log('═'.repeat(92));

  const trades: Trade[] = [];
  const perDay: { date: string; trades: Trade[]; halted: boolean }[] = [];
  const door2All: { date: string; symbol: string; side: 'CE' | 'PE'; entryMin: number; entry: number; stop: number; r: number; exit: string; why: string; taken: boolean }[] = [];
  const vetoed: { date: string; symbol: string; side: 'CE' | 'PE'; entryMin: number; r: number; why: string }[] = [];

  for (const date of dates) {
    let boards: TfBoardAt[] = [];
    try { boards = await getTfBoardsForDate(date); } catch { /* unreadable day */ }
    if (boards.length < 2) { console.log(`\n${date}: fewer than 2 usable boards — skipped`); continue; }

    // EQ only. Until 2026-11-17 the recorder also stored priced FUT candles under the same symbol and
    // bucket; without this filter they were interleaved with the stock's bars (entry, ORB, Supertrend,
    // stop and path all partly on futures prices — fixed 2026-11-30).
    const bars = await q(
      `SELECT symbol,bucketTs,open,high,low,close,volume FROM fyers_candles WHERE date=? AND instrument='EQ' ORDER BY symbol,bucketTs`, date);
    if (bars.length === 0) { console.log(`\n${date}: no candles recorded — skipped`); continue; }
    const bySym = new Map<string, Bar[]>();
    for (const b of bars) {
      const a = bySym.get(String(b.symbol)) ?? [];
      a.push({
        bucketTs: Number(b.bucketTs), open: Number(b.open), high: Number(b.high),
        low: Number(b.low), close: Number(b.close), volume: Number(b.volume ?? 0),
      });
      bySym.set(String(b.symbol), a);
    }
    // NSE's own OI % per symbol per bucket (stamped on the FUT candle rows each poller cycle) — the
    // input to rebuilding the visible "F&O OI Build-up" list at any past minute. Most Active has no
    // history, so the replay can only ever test HALF of the 8th check (see nseListsAt below).
    const nseOiRows = await q(
      `SELECT symbol,bucketTs,nseOiPct FROM fyers_candles WHERE date=? AND instrument='FUT' AND nseOiPct IS NOT NULL ORDER BY bucketTs`,
      date
    );
    const oi = await q(`SELECT symbol,bucketTs,premValueCr FROM oi_intraday WHERE date=? ORDER BY symbol,bucketTs`, date);
    const oiBy = new Map<string, { bucketTs: number; premValueCr: number | null }[]>();
    for (const r of oi) {
      const a = oiBy.get(String(r.symbol)) ?? [];
      a.push({ bucketTs: Number(r.bucketTs), premValueCr: r.premValueCr == null ? null : Number(r.premValueCr) });
      oiBy.set(String(r.symbol), a);
    }

    const dayTrades: Trade[] = [];
    const takenToday = new Set<string>();   // one entry per symbol per day
    const door2Seen = new Set<string>();    // door 2 signals once per symbol per day
    let dayPnl = 0;
    let halted = false;

    for (const em of ENTRY_MINUTES) {
      if (halted || dayTrades.length >= MAX_TRADES_PER_DAY) break;
      const race = tfCandidatesAtMinute(boards, em, MAX_RANK, eligible);
      if (!race.available) continue;

      // Per-symbol context, exactly as the live engine assembles it. TF beacons as
      // of this replayed minute (empty when none were stored → beacon gate rejects).
      const asOfIso = new Date(`${date}T${String(Math.floor(em / 60)).padStart(2, '0')}:${String(em % 60).padStart(2, '0')}:59+05:30`).toISOString();
      const beacons = await getTfBeaconsAt(date, asOfIso).catch(() => new Map<string, TfBeacon>());
      const context = new Map<string, TfSymbolContext>();
      const baselines = await loadDayBaselines(race.runners.map((r) => r.symbol), date);
      // The visible OI Build-up list at this minute: latest NSE OI % per symbol before `em`, top 24 by
      // it, then the same Live-Urgency filter /live applies (here: the TF-eligible set). Most Active is
      // UNKNOWN (no history), so `complete: false` — a name not in the OI list is "unknown", never
      // "in neither": the replay UNDERSTATES what the live check lets through.
      const latestOi = new Map<string, number>();
      for (const r of nseOiRows) {
        if (istMin(Number(r.bucketTs) * 1000) >= em) continue;
        latestOi.set(String(r.symbol), Number(r.nseOiPct));
      }
      const oiVisible = [...latestOi.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, OI_DISPLAY)
        .map(([symbol]) => symbol)
        .filter((symbol) => eligible.has(symbol));
      const nseListsAt = (symbol: string) => {
        const i = oiVisible.indexOf(symbol);
        return { oiBuildupRank: i < 0 ? null : i + 1, mostActiveRank: null, complete: false };
      };
      for (const runner of race.runners) {
        const sb = (bySym.get(runner.symbol) ?? []).filter((b) => b.high > 0);
        const entryTs = sb.find((b) => istMin(b.bucketTs * 1000) >= em)?.bucketTs;
        if (entryTs == null) { context.set(runner.symbol, { dayMovePct: null, breakout: null, breakout15: null, tfBeacon: beacons.get(runner.symbol)?.dir ?? null, premValueCr: null, sinceEntryPct: null, stretch: null, nseLists: nseListsAt(runner.symbol) }); continue; }
        const prior = sb.filter((b) => b.bucketTs < entryTs);
        const entry = sb.find((b) => b.bucketTs === entryTs)!.open;
        const side: 'CE' | 'PE' = (runner.pctChange ?? 0) > 0 ? 'CE' : 'PE';
        const sc = deriveSessionContext(prior);
        const prem = [...(oiBy.get(runner.symbol) ?? [])].reverse().find((r) => r.bucketTs <= entryTs)?.premValueCr ?? null;
        context.set(runner.symbol, {
          dayMovePct: dayMoveFromBars(sb, entry, side),
          breakout: orbBreak(side, entry, sc.openRangeComplete, sc.openRangeHigh, sc.openRangeLow),
          breakout15: orbBreak(side, entry, sc.openRange15Complete, sc.openRange15High, sc.openRange15Low),
          tfBeacon: beacons.get(runner.symbol)?.dir ?? null,
          premValueCr: prem,
          sinceEntryPct: sinceEntryFromBars(sb, entry, side),
          stretch: measureStretch(prior, entry, side, baselines.get(runner.symbol) ?? null),
          nseLists: nseListsAt(runner.symbol),
        });
      }

      for (const key of TRACE) {
        const [td, ts] = key.split(':');
        if (td !== date) continue;
        const runner = race.runners.find((r) => r.symbol === ts);
        if (runner == null) { console.log(`TRACE ${date} ${hhmm(em)} ${ts}: not in TF top ${MAX_RANK} (eligible)`); continue; }
        const g = gateStrip(runner.deltaR, runner.pctChange, context.get(ts), SELECTOR_CFG);
        const strip = GATE_ORDER.map((k) => `${g[k] === true ? '✓' : g[k] === false ? '✗' : '?'}${GATE_LABEL[k]}`).join(' ');
        console.log(`TRACE ${date} ${hhmm(em)} ${ts} #${runner.rankNow} R${runner.rFactorNow.toFixed(2)} ${runner.pctChange?.toFixed(2)}%  ${strip}  needs: ${firstNeed(g, context.get(ts), SELECTOR_CFG) ?? '—'}`);
      }
      const { candidates } = selectTfCandidates(race.runners, context, SELECTOR_CFG);
      for (const c of candidates) {
        if (halted || dayTrades.length >= MAX_TRADES_PER_DAY) break;
        if (takenToday.has(c.symbol)) continue;
        const sb = (bySym.get(c.symbol) ?? []).filter((b) => b.high > 0);
        const entryTs = sb.find((b) => istMin(b.bucketTs * 1000) >= em)?.bucketTs;
        if (entryTs == null) continue;
        const prior = sb.filter((b) => b.bucketTs < entryTs);
        if (prior.length < 10) continue;
        const entry = sb.find((b) => b.bucketTs === entryTs)!.open;
        if (!(entry > 0)) continue;
        const plan = buildSpotPlan(c.side, entry, sb, deriveSessionContext(prior), entryTs, { atrMult: 0, minRiskPct: MIN_RISK });
        if (plan.slSpot == null) continue;
        const res = walk(c.side, entry, plan.slSpot, sb, entryTs);
        if (res == null) continue;
        const veto = await obVeto(c.symbol, date, c.side, entry, plan.slSpot, entryTs);
        if (veto.blocked) {
          // Not taken — but record what it WOULD have made, so the veto is judged on what it removed.
          vetoed.push({ date, symbol: c.symbol, side: c.side, entryMin: em, r: res.r, why: veto.why });
          continue;
        }

        takenToday.add(c.symbol);
        const t: Trade = {
          date, symbol: c.symbol, side: c.side, entryMin: em, entry, stop: plan.slSpot,
          r: res.r, exit: res.exit, tfR: c.tfRFactor, deltaR: c.deltaR, premCr: c.premValueCr, door: 1,
        };
        dayTrades.push(t); trades.push(t);
        dayPnl += res.r * RISK_RUPEES;
        // Daily loss halt — one full stop ends the day.
        if (dayPnl <= -DEFAULT_SETTINGS.dailyLossHaltRupees) halted = true;
      }

      // ── Door 2 (order block), only after door 1 had its turn at this minute ──
      if (OB_DOOR !== 'off') {
        for (const runner of race.runners) {
          if (takenToday.has(runner.symbol) || runner.deltaR == null || runner.pctChange == null) continue;
          if (door2Seen.has(runner.symbol)) continue;
          const ctx = context.get(runner.symbol);
          const g = gateStrip(runner.deltaR, runner.pctChange, ctx, SELECTOR_CFG);
          // The TF participation checks still apply; only the chart-timing checks are replaced by the zone.
          if (!(g.climbing && g.moving && g.pool && g.inNseList)) continue;
          const side: 'CE' | 'PE' = runner.pctChange > 0 ? 'CE' : 'PE';
          const sb = (bySym.get(runner.symbol) ?? []).filter((b) => b.high > 0);
          const entryTs = sb.find((b) => istMin(b.bucketTs * 1000) >= em)?.bucketTs;
          if (entryTs == null) continue;
          const prior = sb.filter((b) => b.bucketTs < entryTs);
          if (prior.length < 10) continue;
          const why = await obDoor(runner.symbol, date, side, entryTs);
          if (why == null) continue;
          if (OB_DOOR_CONFIRM) {
            const last = prior.at(-1)!;
            if (side === 'CE' ? !(last.close > last.open) : !(last.close < last.open)) continue;
          }
          const entry = sb.find((b) => b.bucketTs === entryTs)!.open;
          if (!(entry > 0)) continue;
          const plan = buildSpotPlan(side, entry, sb, deriveSessionContext(prior), entryTs, { atrMult: 0, minRiskPct: MIN_RISK });
          if (plan.slSpot == null) continue;
          const res = walk(side, entry, plan.slSpot, sb, entryTs);
          if (res == null) continue;
          door2Seen.add(runner.symbol);
          // Every door-2 signal is recorded with what it WOULD have made, taken or not, so the door is judged
          // on its own signals — not only on the ones the 2-trades-a-day cap happened to leave room for.
          const capped = halted || dayTrades.length >= MAX_TRADES_PER_DAY;
          door2All.push({ date, symbol: runner.symbol, side, entryMin: em, entry, stop: plan.slSpot, r: res.r, exit: res.exit, why, taken: !capped });
          if (capped) continue;
          takenToday.add(runner.symbol);
          const t: Trade = {
            date, symbol: runner.symbol, side, entryMin: em, entry, stop: plan.slSpot, r: res.r, exit: res.exit,
            tfR: runner.rFactorNow, deltaR: runner.deltaR, premCr: ctx?.premValueCr ?? 0, door: 2, why,
          };
          dayTrades.push(t); trades.push(t);
          dayPnl += res.r * RISK_RUPEES;
          if (dayPnl <= -DEFAULT_SETTINGS.dailyLossHaltRupees) halted = true;
        }
      }
    }
    perDay.push({ date, trades: dayTrades, halted });
  }

  // ── Per-session detail ────────────────────────────────────────────────────
  for (const d of perDay) {
    const pnl = d.trades.reduce((s, t) => s + t.r * RISK_RUPEES, 0);
    console.log(`\n── ${d.date} ──  ${d.trades.length} trade(s)   ${inr(pnl)}${d.halted ? '   [DAILY LOSS HALT]' : ''}`);
    if (d.trades.length === 0) { console.log('   no qualifying TF race candidate all window'); continue; }
    console.log('   time   symbol        side  TF-R   ΔR30  prem₹Cr   entry      stop    exit         R      ₹');
    for (const t of d.trades) {
      console.log(
        `   ${hhmm(t.entryMin)}  ${t.symbol.padEnd(13)} ${t.side}  ${t.tfR.toFixed(2).padStart(5)} ${t.deltaR.toFixed(2).padStart(6)} ${String(Math.round(t.premCr)).padStart(8)} ` +
        `${t.entry.toFixed(2).padStart(9)} ${t.stop.toFixed(2).padStart(9)}  ${t.exit.padEnd(10)} ${(t.r >= 0 ? '+' : '') + t.r.toFixed(2)}  ${inr(t.r * RISK_RUPEES)}` +
        (t.door === 2 ? `   [door 2: ${t.why}]` : '')
      );
    }
  }

  if (OB_DOOR !== 'off') {
    const d2 = trades.filter((t) => t.door === 2);
    const d1 = trades.filter((t) => t.door === 1);
    const avg = (ts: Trade[]) => (ts.length ? ts.reduce((x, t) => x + t.r, 0) / ts.length : 0);
    console.log(`
  DOOR 2 (order block, rule ${OB_DOOR}): ${d2.length} trade(s), ${d2.filter((t) => t.r > 0).length} won, avg ${avg(d2) >= 0 ? '+' : ''}${avg(d2).toFixed(3)}R, total ${inr(d2.reduce((x, t) => x + t.r * RISK_RUPEES, 0))}`);
    const allR = door2All.map((x) => x.r);
    const mean = allR.length ? allR.reduce((a, v) => a + v, 0) / allR.length : 0;
    const se = allR.length > 1 ? Math.sqrt(allR.reduce((a, v) => a + (v - mean) ** 2, 0) / (allR.length - 1) / allR.length) : 0;
    console.log(`  DOOR 2 every signal (taken or blocked by the daily cap): ${allR.length}, ${allR.filter((v) => v > 0).length} won, avg ${mean >= 0 ? '+' : ''}${mean.toFixed(3)}R ±${se.toFixed(3)}`);
    for (const x of door2All) {
      console.log(`     ${x.date} ${hhmm(x.entryMin)} ${x.symbol.padEnd(12)} ${x.side} entry ${x.entry.toFixed(2)} stop ${x.stop.toFixed(2)} ${x.exit.padEnd(10)} ${(x.r >= 0 ? '+' : '') + x.r.toFixed(2)}R ${x.taken ? 'TAKEN' : 'cap full'}  [${x.why}]`);
    }
    console.log(`  DOOR 1 (TF selector): ${d1.length} trade(s), avg ${avg(d1) >= 0 ? '+' : ''}${avg(d1).toFixed(3)}R, total ${inr(d1.reduce((x, t) => x + t.r * RISK_RUPEES, 0))}`);
  }

  // ── Scorecard ─────────────────────────────────────────────────────────────
  const R = trades.map((t) => t.r);
  const n = R.length;
  console.log('\n' + '═'.repeat(92));
  console.log('  SCORECARD');
  console.log('═'.repeat(92));
  if (n === 0) { console.log('  No trades taken. Nothing to report — and nothing is being claimed.'); await prisma.$disconnect(); return; }

  const mean = R.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(R.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, n - 1));
  const se = sd / Math.sqrt(n);
  const wins = R.filter((x) => x > 0);
  const losses = R.filter((x) => x <= 0);
  const totalPnl = mean * RISK_RUPEES * n;
  const dayPnls = perDay.map((d) => d.trades.reduce((s, t) => s + t.r * RISK_RUPEES, 0));
  const winDays = dayPnls.filter((p) => p > 0).length;

  const row = (k: string, v: string) => console.log(`  ${k.padEnd(30)} ${v}`);
  row('sessions replayed', String(perDay.length));
  row('trades', String(n));
  row('win rate', `${Math.round((100 * wins.length) / n)}%  (${wins.length}W / ${losses.length}L)`);
  row('avg R per trade', `${mean >= 0 ? '+' : ''}${mean.toFixed(3)}  ± ${se.toFixed(3)} (t = ${(mean / se).toFixed(2)})`);
  row('avg ₹ per trade', inr(mean * RISK_RUPEES));
  row('best / worst trade', `${Math.max(...R).toFixed(2)}R / ${Math.min(...R).toFixed(2)}R`);
  if (wins.length) row('avg WIN', `${(wins.reduce((a, b) => a + b, 0) / wins.length).toFixed(2)}R`);
  if (losses.length) row('avg LOSS', `${(losses.reduce((a, b) => a + b, 0) / losses.length).toFixed(2)}R`);
  row('winning sessions', `${winDays} / ${perDay.length}`);
  row('avg per session', inr(dayPnls.reduce((a, b) => a + b, 0) / Math.max(1, perDay.length)));
  row('TOTAL', inr(totalPnl));
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  row('profit factor', grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : 'n/a (no losses)');
  const byExit = new Map<string, number>();
  for (const t of trades) byExit.set(t.exit, (byExit.get(t.exit) ?? 0) + 1);
  row('exits', [...byExit].map(([k, v]) => `${k} ${v}`).join(', '));
  if (OB_VETO !== 'off') {
    const vr = vetoed.map((v) => v.r);
    const vMean = vr.length ? vr.reduce((a, b) => a + b, 0) / vr.length : 0;
    row(`OB veto (${OB_VETO})`, `${vetoed.length} pick(s) refused; they would have made ${vr.length ? `${vMean >= 0 ? '+' : ''}${vMean.toFixed(3)}R avg` : '—'}`);
    for (const v of vetoed) {
      console.log(`     ${v.date} ${hhmm(v.entryMin)} ${v.symbol.padEnd(12)} ${v.side}  would-be ${(v.r >= 0 ? '+' : '') + v.r.toFixed(2)}R  — ${v.why}`);
    }
  }

  console.log('\n' + '─'.repeat(92));
  console.log('  READ THIS BEFORE BELIEVING THE TOTAL');
  console.log('─'.repeat(92));
  console.log(`  1. THETA IS NOT MODELLED. The walk is on SPOT. Holding an option to ${hhmm(SQUARE_OFF_MIN)} pays a`);
  console.log('     full day of decay a spot path cannot see, and this exit model holds LONGER than the');
  console.log('     fixed-target one it replaces. Every rupee above is OPTIMISTIC by an unmeasured amount.');
  console.log(`  2. ${perDay.length} session(s). TF captures start 2026-08-08 and CANNOT be backfilled (live capture only),`);
  console.log('     so this sample grows one session per day and no faster.');
  console.log('  3. ~100 rule variants were tried on this same data. The thresholds are FITTED; a good');
  console.log('     t-statistic here is partly a multiple-comparisons artefact, not an out-of-sample result.');
  console.log('  4. Fills assumed at the bar OPEN — no slippage, no bid-ask, no partial fills.');
  console.log(`  5. Only ~99-109 symbols/session carry an oi_intraday premium reading, so names without one`);
  console.log('     were rejected for missing evidence, not for being bad.');
  console.log('\n  Paper mode measures 1 and 4 against real premiums. Until it has, this is a hypothesis.\n');

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
