import { NextResponse } from 'next/server';

import { prisma } from '@/lib/db';
import { adminOnly } from '@/lib/auth/server';
import { isTradingDay, todayIST } from '@/lib/market-data';
import { ENTRY_END_MIN, ENTRY_START_MIN } from '@/lib/auto-trade/config';
import { getAutoTradeSettings } from '@/lib/auto-trade/settings';
import { getTfBeaconsAt } from '@/lib/tf-live/beacon';
import {
  climbingSince,
  droppedClimbers,
  firstNeed,
  gateStrip,
  pickSector,
  realSectors,
  sectorPeerReading,
  sectorStrength,
  type SectorPeerReading,
  type SectorStrength,
  rPath,
  rTrend,
  type ClimbedStock,
  type DroppedClimber,
  type GateStrip,
} from '@/lib/tf-live/board-view';
import { dayClimbers, loadDayClimbers } from '@/lib/tf-live/day-climbers';
import { TF_RACE_ENDPOINTS_SQL } from '@/lib/tf-live/endpoints';
import { parseSectorScope, parseTfIndices, type TfBeacon } from '@/lib/tf-live/parse';
import {
  boardAtMinute,
  getTfBoardsForDate,
  getTfRaceForWindow,
  istMinutesNow,
  RACE_WINDOW_START_MIN,
  tfCandidatesAtMinute,
} from '@/lib/tf-live/race';
import { getTfEligibleSectors } from '@/lib/trade-suggest/candidates';
import type { MarketSideways } from '@/lib/tf-live/market-sideways';
import { loadMarketSideways } from '@/lib/tf-live/market-sideways-data';
import { buildRecordedTfContext } from '@/lib/tf-live/context';
import { getTfLiveCaptureForDate, istDayUtcBounds } from '@/lib/tf-live/store';
import { LIVE_TF_SELECTOR_CONFIG, selectTfCandidates } from '@/lib/tf-live/selector';
import type { Stretch } from '@/lib/tf-live/stretch';
import type { TrendShape } from '@/lib/tf-live/trend-shape';
import type { NseListMembership } from '@/lib/nse/live-lists';
import { loadVisibleNseLists } from '@/lib/nse/live-lists';
import { getPulseFeed } from '@/lib/nse/pulse-cache';
import type { MarketStatus } from '@/lib/nse/pulse';
import { LIVE_PATH_NSE_WAIT_MS } from '@/lib/nse/combined-oi';
import { MARKET_SIDEWAYS_GATE, TF_BOARD_MAX_AGE_MIN, TF_RACE_MAX_RANK } from '@/lib/trade-suggest/config';
import { obDoorBoard, obDoorItemsForCard, type ObDoorBoardRow } from '@/lib/order-blocks/ob-door';
import { loadRecordedEqPrices } from '@/lib/fyers/quote-snapshots';
import { hiddenRunners, verdictExpiry } from '@/app/live/_lib/display-guards';
import { getStats } from '@/lib/trade-suggest/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * The TF climbers board (09:35-11:00 IST window). Participation evidence only —
 * see lib/tf-live/race.ts for why this never drives a trade alone.
 *
 * DISPLAY ROUTE ONLY. The scanner and the auto-trader call `raceAtMinute` /
 * `getTfRaceForWindow` directly and are unaffected by anything here — in
 * particular the fallback below must never reach the trade path, where a board
 * from a previous session would be exactly the wrong input.
 *
 * Retention: OFF-HOURS ONLY (weekend/holiday, or before 09:15 IST) today's
 * window is empty, which used to render as "needs at least 2 captures" while
 * every other card on /live still showed the last session's closing snapshot.
 * Same page, two different days — so this falls back to the most recent session
 * that HAS a usable race and reports `date` + `stale` so the card can say which
 * day it is showing. A frozen board must never pass for a live one.
 *
 * ONCE TODAY'S SESSION HAS OPENED (weekday, ≥ 09:15 IST) THE FALLBACK IS OFF.
 * Operator, 2026-08-13: at 09:xx the card was serving 2026-08-12's 14:56 board
 * and rendering HAL/GODREJCP as green "the scanner would take this" — yesterday's
 * accumulation presented as today's answer. TF's R-Factor is a per-session
 * counter that resets each morning (lib/tf-live/race.ts), so a prior session's
 * board says nothing whatsoever about a stock today. During a live session the
 * honest answer to "no board yet" is "no board yet — go check /tf", not a
 * board from another day.
 */
/**
 * Per-minute response cache. The body re-parses every board capture of the day
 * (~11 MB of JSON by the close), and the cockpit card polls every 30 s. Every
 * time-dependent field (board age, verdict, countdown) has minute resolution, so
 * keying on (today, latest board capture, current IST minute) makes a 30-second
 * poll from any number of viewers cost at most one computation per minute.
 */
const cache = globalThis as unknown as {
  __tfRaceCache?: { key: string; body: unknown };
};

export async function GET(req: Request) {
  const denied = adminOnly(req);
  if (denied) return denied;
  try {
    const url = new URL(req.url);
    // Climbed Stocks day history: which dates have captures, and one day's climbers.
    if (url.searchParams.get('dates') === 'true') {
      const rows = (await prisma.$queryRawUnsafe(
        `SELECT DISTINCT date(datetime(capturedAt,'+5 hours','+30 minutes')) AS d FROM tf_live_captures
          WHERE endpoint IN (${TF_RACE_ENDPOINTS_SQL}) AND status = 'success'
          ORDER BY d DESC LIMIT 60`
      )) as { d: string }[];
      return NextResponse.json({ success: true, dates: rows.map((r) => r.d) });
    }
    const historyDate = url.searchParams.get('date');
    if (historyDate != null) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(historyDate)) {
        return NextResponse.json({ success: false, error: 'date must be YYYY-MM-DD' }, { status: 400 });
      }
      const { lastBoardMinute, climbed } = await loadDayClimbers(historyDate);
      return NextResponse.json({ success: true, date: historyDate, lastBoardMinute, climbed });
    }

    const today = todayIST();
    const nowMin = istMinutesNow();
    // Range on capturedAt so SQLite seeks to today instead of testing date() on every row.
    const { from: dayFrom, to: dayTo } = istDayUtcBounds(today);
    const latest = (await prisma.$queryRawUnsafe(
      `SELECT MAX(capturedAt) AS t FROM tf_live_captures
        WHERE endpoint IN (${TF_RACE_ENDPOINTS_SQL}) AND status = 'success'
          AND capturedAt >= ? AND capturedAt < ?
          AND date(datetime(capturedAt,'+5 hours','+30 minutes')) = ?`,
      dayFrom,
      dayTo,
      today
    )) as { t: string | null }[];
    const key = `${today}|${latest[0]?.t ?? ''}|${nowMin}`;
    if (cache.__tfRaceCache?.key === key) return NextResponse.json(cache.__tfRaceCache.body);
    const body = await buildBody(today, nowMin);
    cache.__tfRaceCache = { key, body };
    return NextResponse.json(body);
  } catch (error) {
    return NextResponse.json({ success: false, error: (error as Error).message }, { status: 500 });
  }
}

/**
 * The EFFECTIVE entry window — the runtime settings the risk gates enforce, not
 * the code defaults. 2026-10-08: prod's settings allowed entries until 13:30
 * while the card counted down to the 11:00 default, so it said "closes in 10
 * min" at 10:50 and a paper entry then opened at 11:10.
 */
async function entryWindow(): Promise<{ windowStartMin: number; windowEndMin: number }> {
  try {
    const s = await getAutoTradeSettings();
    return { windowStartMin: s.entryStartMin ?? ENTRY_START_MIN, windowEndMin: s.entryEndMin ?? ENTRY_END_MIN };
  } catch {
    return { windowStartMin: ENTRY_START_MIN, windowEndMin: ENTRY_END_MIN };
  }
}

async function buildBody(today: string, nowMin: number) {
  // Weekday and past the open — today's session is (or should be) running.
  // Weekday NSE holidays are not excluded here on purpose: the alternative is
  // a holiday-table read that fails OPEN into "show yesterday", which is the
  // exact failure being fixed. A holiday simply shows "no board today", which
  // is true, and nobody trades that session anyway.
  const sessionOpenedToday = isTradingDay();
  let date = today;
  let result = await getTfRaceForWindow(date);
  if (!result.hasRace && !sessionOpenedToday) {
    // Most recent session with successful captures, today excluded (already tried).
    const rows = (await prisma.$queryRawUnsafe(
      `SELECT DISTINCT date(datetime(capturedAt,'+5 hours','+30 minutes')) d
         FROM tf_live_captures
         WHERE endpoint IN (${TF_RACE_ENDPOINTS_SQL}) AND status = 'success'
           AND date(datetime(capturedAt,'+5 hours','+30 minutes')) < ?
         ORDER BY d DESC LIMIT 5`,
      today
    )) as { d: string }[];
    for (const row of rows) {
      const prior = await getTfRaceForWindow(row.d);
      if (prior.hasRace) {
        date = row.d;
        result = prior;
        break;
      }
    }
  }
  const stale = date !== today;

  // ── The FULL board, not just names that climbed ────────────────────────
  //
  // Rank-climb is a poor proxy for "accumulating": rank is relative and
  // capped, so a name already strong at the 09:35 baseline cannot climb and
  // vanished from the card entirely. Measured against the real boards, the
  // climb filter hid 6 of TF's top 20 on 2026-08-11 and 8 on 2026-08-12 —
  // including PNB at TF R 4.33, the SECOND-strongest name on the whole board.
  // It also kept showing names that climbed early then froze, which is the
  // profile that measured -0.286R (n=1160) against +0.474R for surging ones.
  //
  // So the card now shows TF's top N ranked by R-Factor, with the accumulation
  // RATE as the signal and the climb demoted to context. `runners` /
  // `newEntrants` above are left untouched for any existing consumer.
  let board: TfBoardRow[] = [];
  // TF top-N names hidden from the card because we can't trade them.
  let hidden: { rank: number; symbol: string }[] = [];
  let dropped: DroppedClimber[] = [];
  let climbed: ClimbedStock[] = [];
  // The clock time the board was captured at. Surfaced because the card's
  // "09:35-11:00 IST" badge is the ENTRY WINDOW, not the age of the data:
  // post-market this serves the day's LAST board (14:56 on 2026-08-12), and
  // showing it under a 09:35-11:00 heading reads as though it were the
  // 11:00 board (operator, 2026-08-13). State the real time instead.
  let boardMinuteIST: number | null = null;
  // Age of the board in minutes, and whether the scanner would act on it at
  // all. `null` age = the board is from another session, i.e. infinitely old.
  let boardAgeMin: number | null = null;
  let verdictsLive = false;
  let verdictNote: string | null = null;
  let marketSideways: MarketSideways | null = null;
  // NIFTY level/% for the card header — /live showed no index reading at all, so
  // every 2026-12-23/24 check scored Nifty alignment "unknown" (or left /live for
  // TradeFinder's home page). Same NSE marketStatus feed the movers page uses,
  // through the shared cache with the live-path wait cap; null when NSE is
  // unreachable or the board is not today's — never a stale index as live.
  let nifty: { last: number; pctChange: number; fetchedAt: number; stale: boolean } | null = null;
  let nseListFeedAgeMs: { oi: number | null; value: number | null; volume: number | null } | null = null;
  try {
    const boards = await getTfBoardsForDate(date);
    const asOfMinute = boards.length > 0 ? boards[boards.length - 1].minuteIST : 0;
    // The SAME names the trade engine judges: TF's top 20 minus the 'avoid' lot
    // band (never shown on /live) and names without a live future. Before
    // 2026-10-08 the card judged all of the top 20 while the engine judged only
    // rank-climbers, so the card could say TAKE for a name the engine never saw.
    const eligibleSectors = await getTfEligibleSectors();
    const eligible = new Set(eligibleSectors.keys());
    const full = boardAtMinute(boards, asOfMinute, TF_RACE_MAX_RANK);
    const shown = full.runners.filter((r) => eligible.has(r.symbol));
    hidden = hiddenRunners(full.runners, eligible);
    const candidates = tfCandidatesAtMinute(boards, asOfMinute, TF_RACE_MAX_RANK, eligible);
    // Only a board that exists has a capture time. Reporting 0 here rendered
    // as "board 00:00", which is a time, not an absence.
    boardMinuteIST = boards.length > 0 ? asOfMinute : null;

    // ── The verdict is only issued off a board the SCANNER would accept ──
    //
    // "Green = the scanner would take it" is a present-tense claim about what
    // the engine would do right now, so it may only be computed from evidence
    // the engine would actually accept: today's board, no older than
    // TF_BOARD_MAX_AGE_MIN. Past that, lib/trade-suggest/engine.ts returns
    // zero picks and says why — so a green row there is the card contradicting
    // the engine it claims to be reporting.
    //
    // This is not only about yesterday. TradeFinder signs this account out
    // roughly daily AND mid-session (263 consecutive failures over 3h20m on
    // 2026-08-10), so "today's board, three hours stale" is the normal case,
    // and it produced the same false green rows.
    boardAgeMin = stale || boardMinuteIST == null ? null : nowMin - boardMinuteIST;
    if (boardMinuteIST == null) {
      // NO BOARD AT ALL. Reached today when TradeFinder has captured nothing
      // (their session is signed out) — observed live at 10:00 IST on
      // 2026-08-13. The earlier cut fell through to `verdictsLive = true`
      // here, asserting the verdicts were current off zero evidence. The card
      // happened to be shielded (it renders the "no board" branch first), but
      // a fail-OPEN default has no business in the module whose entire purpose
      // is refusing to speak without evidence.
      verdictNote = 'No TradeFinder board captured today yet.';
    } else if (stale) {
      verdictNote = `This board is from ${date}, not today. TradeFinder's R-Factor is a per-session counter that restarts each morning, so nothing here is a call for today.`;
    } else if (!stale && verdictExpiry(nowMin, (await entryWindow()).windowEndMin) != null) {
      // TAKE post-close (WAAREEENER, 2026-12-22): fresh board, expired window.
      verdictNote = verdictExpiry(nowMin, (await entryWindow()).windowEndMin);
    } else if (boardAgeMin != null && boardAgeMin > TF_BOARD_MAX_AGE_MIN) {
      verdictNote = `Board is ${boardAgeMin} min old (the scanner refuses anything over ${TF_BOARD_MAX_AGE_MIN}) — showing the numbers, withholding the verdict. Check /tf is still capturing.`;
    } else {
      verdictsLive = true;
    }

    // Verdict from the SAME rule the auto-trader uses, on point-in-time
    // recorded evidence. Reusing selectTfCandidates is deliberate: a card that
    // re-implemented the gates would drift from the engine and quietly start
    // disagreeing with the trades actually being taken.
    const entries = shown.map((r) => ({
      symbol: r.symbol,
      side: (r.pctChange ?? 0) > 0 ? ('CE' as const) : ('PE' as const),
    }));
    // TF's beacon and sector values from the captures of the SAME moment as the board.
    const boardAt = boards.at(-1)?.capturedAt;
    const beacons = await getTfBeaconsAt(date, boardAt).catch(() => new Map<string, TfBeacon>());
    // /live's visible lists are LIVE-only: read them for today's FRESH board. A past
    // or stale board gets null (unknown) — its dot is grey and it is never
    // "tradeable". The entry window closing does NOT make the lists unreadable:
    // gating on verdictsLive flipped every 9/9 to grey "unknown" at 11:00 on
    // 2026-12-23/24 while the board was still fresh. Verdicts stay withheld via
    // verdictsLive/tradeable; only the evidence dot reads the lists.
    const listsLive = !stale && boardAgeMin != null && boardAgeMin <= TF_BOARD_MAX_AGE_MIN;
    const nseLists = listsLive ? await loadVisibleNseLists() : null;
    nseListFeedAgeMs = nseLists?.feedAgeMs ?? null;
    if (listsLive) {
      try {
        const feed = await getPulseFeed<MarketStatus>('marketStatus', { maxWaitMs: LIVE_PATH_NSE_WAIT_MS });
        if (feed.data.nifty50.last > 0) {
          nifty = { last: feed.data.nifty50.last, pctChange: feed.data.nifty50.pctChange, fetchedAt: feed.fetchedAt, stale: feed.stale };
        }
      } catch {
        nifty = null; // NSE unreachable — the header says so, never a guess.
      }
    }
    const context = await buildRecordedTfContext(date, entries, asOfMinute, beacons, nseLists);
    const basketsBySymbol = new Map<string, string[]>();
    const sectorValues = new Map<string, number>();
    const pctBySymbol = new Map<string, number | null>();
    const sectorCapture = await getTfLiveCaptureForDate('sector_scope', date, boardAt).catch(() => null);
    if (sectorCapture) {
      for (const r of parseSectorScope(sectorCapture.payload)) {
        basketsBySymbol.set(r.symbol.toUpperCase(), r.baskets);
        pctBySymbol.set(r.symbol.toUpperCase(), r.pctChange);
      }
      for (const r of parseTfIndices('sector_scope', sectorCapture.payload)) {
        if (r.value != null) sectorValues.set(r.name, r.value);
      }
    }
    const picked = new Set(
      selectTfCandidates(candidates.runners, context, LIVE_TF_SELECTOR_CONFIG).candidates.map((c) => c.symbol)
    );

    // Market-regime gate — the SAME rule, inputs and minute the scanner uses (engine.ts), so a stuck
    // market reads "no trade" here exactly when the auto-trader stands aside (operator rule 2026-10-29).
    marketSideways = verdictsLive && MARKET_SIDEWAYS_GATE ? await loadMarketSideways(date, nowMin) : null;
    const sidewaysBlocks = marketSideways?.stuck === true;
    if (sidewaysBlocks && marketSideways) verdictNote = marketSideways.reason;

    // ── DOOR 2 (order block) per row — lib/order-blocks/ob-door.ts, the SAME obDoorEligible + obDoorTakes the
    // scanner runs (engine.ts), on the same entry window (runtime auto-trade settings) and the same recorded
    // 5-min candles (loadObBars — no broker call). PRICE: loadRecordedEqPrices applies freshestEqQuote, the rule
    // /api/live/quote uses for the `ltp` the scanner decides on — so with the same recorded rows the price is
    // the same. It can still differ in TIME: the scanner reads at its scan, the card at its last recompute
    // (cached per 5-min bar, refreshed when a new candle / snapshot lands). Door-2 ELIGIBILITY reads this
    // card's recorded context (pool from oi_intraday at the board minute) where the scanner reads live NSE
    // rows — the same known difference door 1's dots already carry. The engine also skips names its RETEST
    // door triggered this scan; the card does not compute retests, so such a name would read "TAKE · OB" here
    // while the scanner books it as a retest (still a take).
    const door2Withheld = !verdictsLive
      ? (verdictNote ?? 'the board is not one the scanner would act on')
      : sidewaysBlocks
        ? 'no trade — sideways market (market-sideways gate)'
        : null;
    // Best-effort like the rest of the board: a door-2 failure leaves the 10th dot grey and takes nothing.
    let door2 = new Map<string, ObDoorBoardRow>();
    try {
      const win = await entryWindow();
      const prices = await loadRecordedEqPrices(
        entries.map((e) => e.symbol),
        date
      ).catch(() => new Map<string, { ltp: number | null; stamp: string }>());
      const doorItems = await obDoorItemsForCard(entries, date, Date.now(), prices, {
        startMin: win.windowStartMin,
        endMin: win.windowEndMin,
      });
      door2 = obDoorBoard(shown, candidates.runners, context, picked, doorItems, door2Withheld);
    } catch (error) {
      console.warn(`[TfRace] order-block door unavailable: ${(error as Error).message}`);
    }

    board = shown.map((r) => {
      const side: 'CE' | 'PE' = (r.pctChange ?? 0) > 0 ? 'CE' : 'PE';
      const ctx = context.get(r.symbol);
      // Forced false off a board the engine would refuse. Suppressing it HERE
      // rather than in the card means no consumer of this route can render a
      // stale board as actionable.
      const tradeable = verdictsLive && !sidewaysBlocks && picked.has(r.symbol);
      // Door 2: withheld under the same stale-board / sideways rules inside obDoorBoard; never a door-1 pick.
      const ob = door2.get(r.symbol) ?? null;
      const obTake = ob?.take === true;
      const gates = gateStrip(r.deltaR, r.pctChange, ctx, LIVE_TF_SELECTOR_CONFIG);
      const needs = firstNeed(gates, ctx, LIVE_TF_SELECTOR_CONFIG);
      return {
        symbol: r.symbol,
        rankNow: r.rankNow,
        rankAtBaseline: r.rankAtBaseline,
        climb: r.climb,
        rFactor: r.rFactorNow,
        deltaR: r.deltaR,
        pctChange: r.pctChange,
        side,
        tradeable: tradeable || obTake,
        // Which door takes it: 'breakout' = all nine checks (door 1), 'order-block' = door 2.
        takeDoor: tradeable ? ('breakout' as const) : obTake ? ('order-block' as const) : null,
        // The 10th dot: door 2's order-block read for this name and side.
        obDoor: ob,
        // First failing gate, in the order selectTfCandidates checks them, so
        // the card explains the engine instead of guessing alongside it. A name
        // that cleared every gate on a board too old to act on is labelled as
        // exactly that — never left reading as a pass.
        blockedBy: tradeable || obTake
          ? null
          : picked.has(r.symbol)
            ? stale
              ? `cleared the gates on ${date}, not today`
              : sidewaysBlocks
                ? 'no trade — sideways market (market-sideways gate)'
                : 'board too old to act on'
            : (needs ?? 'below the pick limit'),
        premValueCr: ctx?.premValueCr ?? null,
        sinceEntryPct: ctx?.sinceEntryPct ?? null,
        stretch: ctx?.stretch ?? null,
        nseLists: ctx?.nseLists ?? null,
        breakout: ctx?.breakout ?? null,
        gates,
        needs,
        trend: rTrend(boards, r.symbol, asOfMinute),
        climbingSince: climbingSince(boards, r.symbol, asOfMinute, LIVE_TF_SELECTOR_CONFIG.minDeltaR),
        rPath: rPath(boards, r.symbol, RACE_WINDOW_START_MIN, asOfMinute),
        beacon: beacons.get(r.symbol) ?? null,
        sector: pickSector(basketsBySymbol.get(r.symbol) ?? [], sectorValues),
        // TF has no basket for some app sectors (CAPITAL GOODS…) — peer-median %
        // from the same capture, own unit, display only (board-view.ts).
        sectorFallback:
          pickSector(basketsBySymbol.get(r.symbol) ?? [], sectorValues) == null
            ? sectorPeerReading(
                eligibleSectors.get(r.symbol) ?? '',
                [...eligibleSectors].filter(([sym, sec]) => sec !== '' && sec === eligibleSectors.get(r.symbol) && sym !== r.symbol).map(([sym]) => pctBySymbol.get(sym) ?? null)
              )
            : null,
        // ADVISORY 9th dot (board-view.ts sectorStrength) — never a check, never read by the selector.
        sectorStrength: sectorStrength(
          pickSector(basketsBySymbol.get(r.symbol) ?? [], sectorValues),
          realSectors(sectorValues),
          side
        ),
        // ADVISORY 10th dot (lib/tf-live/trend-shape.ts) — never a check, never read by the selector.
        trendShape: ctx?.trendShape ?? null,
      };
    });
    // Climbers that left the top 20 stay visible (operator, 2026-10-08).
    climbed = dayClimbers(boards, asOfMinute, eligible);
    dropped = droppedClimbers(boards, {
      asOfMin: asOfMinute,
      fromMin: RACE_WINDOW_START_MIN,
      topN: TF_RACE_MAX_RANK,
      minDeltaR: LIVE_TF_SELECTOR_CONFIG.minDeltaR,
      onBoardNow: new Set(shown.map((r) => r.symbol)),
    }).filter((d) => eligible.has(d.symbol));
  } catch (error) {
    // The board is an enhancement; its failure must not blank the card.
    console.warn(`[TfRace] full board unavailable: ${(error as Error).message}`);
  }

  const cohort = await getStats(90).catch(() => null);
  return {
    success: true,
    ...result,
    hidden,
    cohort: cohort
      ? { days: cohort.days, honestReviewed: cohort.honestReviewed, hits: cohort.hits, hitRatePct: cohort.hitRatePct, avgOutcomeR: cohort.avgOutcomeR }
      : null,
    stale,
    date,
    board,
    boardMinuteIST,
    boardAgeMin,
    verdictsLive,
    verdictNote,
    // The market-sideways read for this verdict (null off a stale/absent board or with the gate off).
    marketSideways,
    nifty,
    nseListFeedAgeMs,
    sessionOpenedToday,
    dropped,
    climbed,
    // The rank cut the board and the engine apply (TF's top N) — the card words itself from this.
    rankLimit: TF_RACE_MAX_RANK,
    // The ENTRY window (auto-trade config) — not the race's 09:35 measuring start.
    ...(await entryWindow()),
  };
}

/** One row of the full TF board, as the /live card renders it. */
interface TfBoardRow {
  symbol: string;
  rankNow: number;
  rankAtBaseline: number;
  climb: number;
  rFactor: number;
  /** TF R-Factor gained over the trailing 30 min. Null = no earlier board. */
  deltaR: number | null;
  pctChange: number | null;
  side: 'CE' | 'PE';
  /** TAKE through either door: all nine checks (door 1) OR a triggered order block (door 2). */
  tradeable: boolean;
  takeDoor: 'breakout' | 'order-block' | null;
  /** Door 2 (order block) for this name — the 10th dot. Null only if the read failed outright. */
  obDoor: ObDoorBoardRow | null;
  blockedBy: string | null;
  premValueCr: number | null;
  sinceEntryPct: number | null;
  /** Stretch vs the stock's normal day — feeds the "not chasing" check. */
  stretch: Stretch | null;
  /** Which of /live's visible NSE lists the stock is in (null = lists unavailable / not today). */
  nseLists: NseListMembership | null;
  breakout: boolean | null;
  /** The nine selector checks, in its order — all true ⇔ the selector picks it. */
  gates: GateStrip;
  /** Plain English for the first check not passed, or null. */
  needs: string | null;
  trend: 'faster' | 'slower' | 'steady' | null;
  /** IST minute the current unbroken climb began, or null when not climbing. */
  climbingSince: number | null;
  rPath: { minute: number; r: number }[];
  beacon: TfBeacon | null;
  sector: { name: string; value: number } | null;
  /** Peer-median sector % when TF publishes no basket for the sector. Display only. */
  sectorFallback: SectorPeerReading | null;
  /** Advisory only: how this stock's sector is moving relative to the trade's direction. */
  sectorStrength: SectorStrength | null;
  /** Advisory only: TradeFinder-style "trend day" chart shape as of the board. */
  trendShape: TrendShape | null;
}
