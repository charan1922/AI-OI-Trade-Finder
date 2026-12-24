/**
 * /trade-suggest engine — assembles the daily "max 3 near-ATM option buys"
 * suggestion from signals the app already computes:
 *
 *   candidates (NSE watchlist feeds, F&O-gated, sector attached)
 *     → one batched POST /api/live/quote  (R-Factor + bias, OI urgency, depth)
 *     → setupScore verdict + opening-range state (fyers_candles)
 *     → hard gates (TF fingerprint: OI evidence via futures level ≥1.1× OR
 *       NSE combined ≥5%, spread ≤0.3%, R-Factor ≥4.38 on the 1–10 scale,
 *       direction agreement)
 *     → composite score → top 3 → nearest listed ATM strike from
 *       master_contracts OPTSTK → spot-level entry/SL/target plan → persist.
 *
 * The watchlist + quote steps go through the existing HTTP routes (same
 * origin) on purpose: they carry the Dhan rate gate, F&O gating, OI recording
 * and R-Factor wiring — re-implementing them here would just fork that logic.
 *
 * Money-touching option resolution verifies the exact daily master snapshot
 * before selecting an executable contract. Stale or mixed snapshots fail closed.
 */

import { orderBlockRead } from '@/lib/order-blocks/read';
import { buildRetestWatchlist, retestSpotPlan, type RetestWatchItem } from '@/lib/order-blocks/retest';
import { saveRetestWatchlist } from '@/lib/order-blocks/retest-store';
import { buildObDoorList, obDoorEligible, obDoorTakes, type ObDoorItem } from '@/lib/order-blocks/ob-door';
import { setupScore } from '@/app/live/_lib/setup-score';
import type { LiveQuoteResponse, LiveUrgencyRow } from '@/app/live/_lib/types';
import { prisma } from '@/lib/db';
import { isMarketHours, todayIST } from '@/lib/market-data';
import { getEqBucketStatus, getFyersCandles, getNseOiSeries, fyersBucketFor, type StoredFyersBar } from '@/lib/fyers/candle-store';
import { evaluateFreshnessBestEffort, requiredCompletedBucket } from '@/lib/priority-refresh/freshness';
import { getNseOiRowMap } from '@/lib/nse/combined-oi';
import type { OiStock } from '@/lib/nse/pulse';
import { resolveStockOptionFromMaster, type StockOptionResolution } from '@/lib/options/stock-option-resolver';
import { aggregateSectors, type SectorAggregate } from '@/lib/sector/aggregate';
import { combinedOiSlope } from '@/lib/signals/combined-oi-slope';
import { atr, sessionVwap, supertrend } from '@/lib/signals/indicators';
import { deriveSessionContext } from '@/lib/signals/session-context';
import {
  TARGET_RR,
  CAPITAL_BUDGET,
  CHAOTIC_OPEN_MAX_RATIO,
  MAX_PICKS,
  SUGGESTION_MAX_SPREAD_PCT,
  MIN_NSE_OI_PCT,
  MIN_OI_LEVEL,
  TF_BOARD_MAX_AGE_MIN,
  MARKET_SIDEWAYS_GATE,
  TF_RACE_MAX_RANK,
  PICK_OVERSAMPLE,
  SL_ATR_MULT,
  WINDOW_END_MIN,
  WINDOW_START_MIN,
} from '@/lib/trade-suggest/config';
import { ORDER_ENTRY_MAX_SPREAD_PCT } from '@/lib/auto-trade/config';
import { getAutoTradeSettings } from '@/lib/auto-trade/settings';
import { getOpenTrades } from '@/lib/auto-trade/store';
import { getNumberSetting } from '@/lib/config/feature-toggles';
import {
  discoverCandidateSnapshot,
  getTfEligibleSectors,
  internalAuthHeaders,
  internalOrigin,
  type CandidateSnapshot,
} from '@/lib/trade-suggest/candidates';
import { chaoticOpenRatio } from '@/lib/trade-suggest/chaotic-open';
import { detectConsolidationBreakout } from '@/lib/trade-suggest/consolidation-breakout';
import { moveSince945 } from '@/lib/trade-suggest/move-since-945';
import type { MoveFreshness } from '@/lib/trade-suggest/move-freshness';
import { corroborateWithTf, getTfSnapshot, type TfSnapshot } from '@/lib/tf-live/snapshot';
import { getTfBeaconsAt } from '@/lib/tf-live/beacon';
import { fetchFyersDepth, spreadFromDepth } from '@/lib/fyers/market-feed';
import { toEqSymbol } from '@/lib/fyers/symbols';
import { loadMarketSideways } from '@/lib/tf-live/market-sideways-data';
import {
  dayMoveFromBars,
  loadDayBaselines,
  orbBreak,
  sinceEntryFromBars,
} from '@/lib/tf-live/context';
import { measureStretch } from '@/lib/tf-live/stretch';
import { listMembership, loadVisibleNseLists } from '@/lib/nse/live-lists';
import type { TfBeacon } from '@/lib/tf-live/parse';
// istMinutesNow is imported, NOT redefined here. It was duplicated in this file
// while /api/tf/race used the exported copy — two implementations of the same
// clock, one of which decides whether a board is fresh enough to TRADE on
// (TF_BOARD_MAX_AGE_MIN) and the other whether the card may show a verdict.
// If they ever drifted, the page would disagree with the engine about staleness.
import {
  getTfBoardsForDate,
  getTfRaceForWindow,
  getTfSectorBoard,
  istMinutesNow,
  tfCandidatesAtMinute,
} from '@/lib/tf-live/race';
import { buildGateRows, recordGateObservations } from '@/lib/tf-live/gate-log';
import {
  describeRejections,
  selectTfCandidates,
  RETEST_TF_SELECTOR_CONFIG,
  type TfCandidate,
  type TfSymbolContext,
} from '@/lib/tf-live/selector';
import { applyChartStopRisk, attachPremiums, type PremiumPolicy } from '@/lib/trade-suggest/premiums';
import { isLotTooCheap, nextMonthVerdict } from '@/lib/trade-suggest/min-lot-cost';
import { buildSpotPlan, computeCompositeScore } from '@/lib/trade-suggest/scoring';
import { getSuggestions, upsertSuggestions } from '@/lib/trade-suggest/store';
import type {
  OptionPlan,
  SuggestResponse,
  SuggestWindow,
  TfSelectionSummary,
  TradeSuggestion,
} from '@/lib/trade-suggest/types';

const TAG = '[TradeSuggest]';


// ─── Time window ─────────────────────────────────────────────────────────────

function istNow(): { minuteOfDay: number; label: string } {
  const ist = new Date(Date.now() + (330 + new Date().getTimezoneOffset()) * 60_000);
  return {
    minuteOfDay: ist.getHours() * 60 + ist.getMinutes(),
    label: ist.toTimeString().slice(0, 8),
  };
}

/** "HH:MM IST" for an IST minute-of-day — dynamic window labels. */
function istLabel(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')} IST`;
}

function windowState(startMin = WINDOW_START_MIN, endMin = WINDOW_END_MIN): SuggestWindow {
  const { minuteOfDay, label } = istNow();
  return {
    active: isMarketHours() && minuteOfDay >= startMin && minuteOfDay <= endMin,
    opensAt: istLabel(startMin),
    closesAt: istLabel(endMin),
    nowIST: label,
  };
}

// ─── Candidate gathering (existing routes, same origin) ──────────────────────

/**
 * Loopback base for server-side self-fetches. A container CANNOT reach its own
 * PUBLIC URL from inside (the public host does not route back to the
 * instance) — using it yields "fetch failed". 127.0.0.1:$PORT always works and
 * still passes through proxy.ts's gate (hence internalAuthHeaders). runTradeSuggest
 * uses THIS for its internal fetches, ignoring the caller's request origin, so no
 * caller (HTTP route or poller) can accidentally pass the unreachable public URL.
 */
// Loopback/auth candidate discovery lives in candidates.ts so the poller and
// scanner consume one frozen snapshot instead of refetching after the Fyers batch.

/**
 * Auth header for the internal same-origin fetches below. On the deployed server
 * the whole app is behind proxy.ts (HTTP Basic Auth via APP_PASSWORD); a
 * server-to-self fetch carries no browser credentials, so without this the
 * `/api/live/*` calls 401 and the scan fails. Sends the same password the gate
 * checks. Empty locally (no APP_PASSWORD → gate is off), so dev is unaffected.
 */

/** 20-day bhavcopy baselines for the DISPLAY factors (EQ turnover, combined
 *  fut+opt OI) — loaded only for the shortlist, one query. Mirrors the
 *  rfactor-baselines convention: newest-first, ≤20 positive values, ≥5 min.
 *  Also used by the assistant's symbol-snapshot tool. */
export async function loadFactorBaselines(symbols: string[]): Promise<
  Map<
    string,
    {
      eqTurnover20dAvg: number | null;
      combinedOiPrev: number | null;
      combinedOi20dAvg: number | null;
    }
  >
> {
  const out = new Map<
    string,
    {
      eqTurnover20dAvg: number | null;
      combinedOiPrev: number | null;
      combinedOi20dAvg: number | null;
    }
  >();
  if (symbols.length === 0) return out;
  const avg = (values: number[]): number | null => {
    const xs = values.filter((v) => v > 0).slice(0, 20);
    return xs.length >= 5 ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  };
  try {
    const placeholders = symbols.map(() => '?').join(',');
    const rows = await prisma.$queryRawUnsafe<
      {
        symbol: string;
        eqTurnover: number | null;
        futOi: number | null;
        optOi: number | null;
      }[]
    >(
      `SELECT symbol, eqTurnover, futOi, optOi FROM bhavcopy_days
        WHERE symbol IN (${placeholders}) AND date < ? ORDER BY symbol, date DESC`,
      ...symbols,
      todayIST()
    );
    const bySymbol = new Map<string, typeof rows>();
    for (const r of rows) {
      const arr = bySymbol.get(r.symbol) ?? [];
      if (arr.length < 25) arr.push(r);
      bySymbol.set(r.symbol, arr);
    }
    for (const [symbol, rs] of bySymbol) {
      const prevCombined = Number(rs[0]?.futOi ?? 0) + Number(rs[0]?.optOi ?? 0);
      out.set(symbol, {
        eqTurnover20dAvg: avg(rs.map((r) => Number(r.eqTurnover ?? 0))),
        combinedOiPrev: prevCombined > 0 ? prevCombined : null,
        combinedOi20dAvg: avg(rs.map((r) => Number(r.futOi ?? 0) + Number(r.optOi ?? 0))),
      });
    }
  } catch (err) {
    console.warn(`${TAG} factor baselines failed: ${(err as Error).message}`);
  }
  return out;
}

async function fetchQuotes(origin: string, symbols: string[]): Promise<LiveQuoteResponse> {
  const res = await fetch(`${origin}/api/live/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...internalAuthHeaders() },
    // fresh: the scanner feeds real trade decisions — always bypass the /live
    // shared response cache (app/api/live/_lib/quote-response-cache.ts) so it
    // sees quotes exactly as fresh as before that cache existed.
    body: JSON.stringify({ symbols, fresh: true }),
    cache: 'no-store',
  });
  return (await res.json()) as LiveQuoteResponse;
}

// ─── Near-ATM contract resolution (fresh daily OPTSTK snapshot required) ─────

async function resolveAtmOption(
  symbol: string,
  spot: number,
  side: 'CE' | 'PE',
  tradeDate: string,
  afterExpiry?: string
): Promise<StockOptionResolution> {
  return resolveStockOptionFromMaster(prisma, { symbol, spot, side, tradeDate, afterExpiry });
}

// ─── The run ─────────────────────────────────────────────────────────────────
// (Composite score + spot-plan math live in scoring.ts, shared with the
//  offline replay harness — scripts/replay-window.ts.)

export async function runTradeSuggest(
  _origin: string,
  opts: { force?: boolean; candidateSnapshot?: CandidateSnapshot } = {}
): Promise<SuggestResponse> {
  // Internal fetches always go to loopback (the container can't reach its own
  // public URL) — the caller's origin is accepted for signature compat but ignored.
  const origin = internalOrigin();
  const date = todayIST();
  // Scanner window bounds: runtime-tunable from /config (minutes-of-day IST),
  // defaults = the strategy's proven 09:40–11:00.
  let [windowStartMin, windowEndMin] = await Promise.all([
    getNumberSetting('WINDOW_START_MIN', WINDOW_START_MIN),
    getNumberSetting('WINDOW_END_MIN', WINDOW_END_MIN),
  ]);
  if (windowStartMin >= windowEndMin) {
    windowStartMin = WINDOW_START_MIN;
    windowEndMin = WINDOW_END_MIN;
  }
  const window = windowState(windowStartMin, windowEndMin);
  const base: SuggestResponse = {
    success: true,
    window,
    marketOpen: isMarketHours(),
    date,
    scanExecuted: false,
    scanned: 0,
    gated: {},
    suggestions: [],
    earlierToday: await getSuggestions(date),
  };

  // The measured morning window is a production invariant. `force` remains an
  // explicit diagnostic escape hatch for the API; autonomous scans cannot
  // silently widen the strategy through a stored toggle.
  if (!window.active && !opts.force) {
    base.note = base.marketOpen
      ? `Outside the suggestion window (${window.opensAt}–${window.closesAt}).`
      : 'Market is closed.';
    return base;
  }
  if (!window.active && base.marketOpen) {
    base.note = `Forced out-of-window scan — entries outside ${window.opensAt}–${window.closesAt} are unproven for this strategy.`;
  }
  if (!base.marketOpen) {
    base.note = 'Market is closed — live quotes unavailable, no suggestions possible.';
    return base;
  }

  // From here onward this is a real scan, even when TF correctly supplies an
  // empty candidate universe. Zero TF names is itself an outcome worth
  // narrating; `scanned` must not double as an execution flag.
  base.scanExecuted = true;

  const maxPicks = await getNumberSetting('MAX_PICKS', MAX_PICKS);
  // Capital budget = the auto-trade page's editable maxCapitalRupees (one source
  // of truth). A pick whose single lot costs more than this is skipped, so the
  // scanner only surfaces contracts THIS account can actually afford (e.g. ₹30k
  // Dhan balance -> only ≤₹30k/lot picks). getAutoTradeSettings never throws —
  // falls back to its default (= CAPITAL_BUDGET) on a DB hiccup.
  const capitalBudget = (await getAutoTradeSettings()).maxCapitalRupees || CAPITAL_BUDGET;

  // TradeFinder's INDEPENDENT board for today, read ONCE per scan and shared by
  // both the open-position signals and the new picks. A second pipeline
  // agreeing on a name is corroboration; TF having no data is MISSING evidence,
  // never confirmation. The failure path is silent by design — TF tokens are
  // pasted by hand on /tf and lapse often, and a scan that produces real trade
  // decisions must never depend on that.
  let tfSnapshot: TfSnapshot = {
    date,
    available: false,
    capturedAt: null,
    ageMinutes: null,
    total: 0,
    bySymbol: new Map(),
  };
  try {
    tfSnapshot = await getTfSnapshot(date);
  } catch (err) {
    console.warn(`${TAG} TradeFinder snapshot unavailable: ${(err as Error).message}`);
  }

  // 1. Current TF Running Race candidates (F&O-gated, sector attached). The
  //    discovery path has no legacy NSE-mover/full-universe fallback.
  const candidateSnapshot = opts.candidateSnapshot ?? (await discoverCandidateSnapshot());
  const sectorBySymbol = new Map(candidateSnapshot.sectorEntries);
  // Names suggested EARLIER today stay in the quote batch even after they drop
  // off the movers lists / below the gates: an open position needs its live
  // price all day so the commentary can call HOLD / EXIT with real numbers
  // (Jul-10 lesson: "OFSS, KPITTECH — DROPPED from screen entirely" left the
  // narrator blind on open calls). ≤ a handful of extra symbols in the same
  // single batched Dhan request — no extra API calls.
  const [earlierToday, openAutoTrades] = await Promise.all([getSuggestions(date), getOpenTrades()]);
  for (const e of earlierToday) {
    if (!sectorBySymbol.has(e.symbol)) sectorBySymbol.set(e.symbol, e.sector ?? '');
  }
  for (const trade of openAutoTrades) {
    if (!sectorBySymbol.has(trade.symbol)) {
      sectorBySymbol.set(trade.symbol, earlierToday.find((earlier) => earlier.symbol === trade.symbol)?.sector ?? '');
    }
  }
  const symbols = [...sectorBySymbol.keys()];
  base.scanned = symbols.length;
  if (symbols.length === 0) {
    const tf = await buildTfSelection(date, [], new Map());
    base.tfSelection = tf.summary;
    base.note = tf.summary.reason;
    return base;
  }

  // 2. One batched live snapshot
  const quotes = await fetchQuotes(origin, symbols);
  const marketDataAsOfMs = Date.parse(quotes.asOf ?? '');
  base.marketDataAsOfMs = Number.isFinite(marketDataAsOfMs) ? marketDataAsOfMs : undefined;
  if (!quotes.success || quotes.rows.length === 0) {
    base.note = `Live quote path returned no rows${quotes.error ? ` (${quotes.error})` : ''} — check /api/dhan/token.`;
    return base;
  }

  // NSE oi-spurts rows — one shared-cache call; the alternate OI-evidence path
  // for options-led builds. Full rows (not just the %-change) so the gate can
  // check the build is GENUINELY options-led (optShare) and the options
  // tradeable (premValue), not just infer it from combined-OI %-change.
  const nseOiRowMap = await getNseOiRowMap();
  const oiSpurtSymbols = new Set(nseOiRowMap.keys());

  // Position-management feed: every earlier-today call with its live price,
  // regardless of whether the name still clears any gate this scan.
  base.tracked = earlierToday.map((e) => ({
    symbol: e.symbol,
    side: e.optionType,
    direction: e.optionType === 'CE' ? ('bullish' as const) : ('bearish' as const),
    entrySpot: e.spotAtSuggest,
    slSpot: e.slSpot,
    targetSpot: e.targetSpot,
    ltp: quotes.rows.find((r) => r.symbol === e.symbol)?.ltp ?? null,
    suggestedAt: e.suggestedAt,
  }));

  // Market tilt + sector flow among the scanned candidates — CONTEXT ONLY,
  // never a gate (replay 2026-07-03: a tilt gate would have blocked the day's
  // one winner). Basis is change-from-OPEN (what the live rows carry).
  let tiltUp = 0;
  let tiltDown = 0;
  let tiltFlat = 0;
  const flowBySector = new Map<string, { names: number; chgSum: number; chgN: number; oiSpurts: number }>();
  for (const row of quotes.rows) {
    const chg = row.changePctOpen;
    if (chg == null || chg === 0) tiltFlat++;
    else if (chg > 0) tiltUp++;
    else tiltDown++;
    const sector = sectorBySymbol.get(row.symbol) ?? '';
    if (sector) {
      const f = flowBySector.get(sector) ?? {
        names: 0,
        chgSum: 0,
        chgN: 0,
        oiSpurts: 0,
      };
      f.names++;
      if (chg != null) {
        f.chgSum += chg;
        f.chgN++;
      }
      if (oiSpurtSymbols.has(row.symbol)) f.oiSpurts++;
      flowBySector.set(sector, f);
    }
  }
  base.tilt = {
    up: tiltUp,
    down: tiltDown,
    flat: tiltFlat,
    basis: 'since-open',
    lean: tiltUp > tiltDown * 1.5 ? 'CE' : tiltDown > tiltUp * 1.5 ? 'PE' : 'neutral',
  };
  base.sectorFlow = [...flowBySector.entries()]
    .map(([sector, f]) => ({
      sector,
      names: f.names,
      avgChgPct: f.chgN > 0 ? Math.round((f.chgSum / f.chgN) * 100) / 100 : null,
      oiSpurts: f.oiSpurts,
    }))
    .sort((a, b) => (b.avgChgPct ?? 0) - (a.avgChgPct ?? 0));

  // Sector ACTIVITY rank (SHADOW evidence, NOT a gate/score): order sectors by
  // how many of their names sit on NSE's OI build-up list — the big-player-
  // activity proxy the whole strategy keys on — tie-broken by the size of the
  // sector's turnover move. Each pick is stamped with its sector's rank so we
  // can later MEASURE whether picks from low-activity sectors underperform
  // (the COLPAL/FMCG complaint, 2026-07-20) before sector strength ever gates.
  // 1 = most active.
  const sectorActivityRank = new Map<string, number>();
  [...base.sectorFlow]
    .sort((a, b) => b.oiSpurts - a.oiSpurts || Math.abs(b.avgChgPct ?? 0) - Math.abs(a.avgChgPct ?? 0))
    .forEach((f, i) => sectorActivityRank.set(f.sector, i + 1));

  // Sector STRENGTH per the heatmap's own aggregation (turnover-weighted move
  // + advance/decline breadth — lib/sector/aggregate.ts), from the quote rows
  // already in hand. DISPLAY EVIDENCE on picks, deliberately not a gate or
  // score input until the replay benchmark proves it (same rule as the
  // combined-OI slope; a market-wide tilt gate already failed that test).
  const sectorAgg = new Map<string, SectorAggregate>(
    aggregateSectors(
      quotes.rows
        .map((r) => ({
          sector: sectorBySymbol.get(r.symbol) ?? '',
          pct: r.changePctOpen ?? 0,
          turnover: r.turnover ?? 0,
        }))
        .filter((t) => t.sector)
    ).map((a) => [a.sector, a])
  );

  // Current thesis evidence for earlier suggestions is built independently of
  // the survivor pipeline below. A held name often disappears precisely because
  // its OI/trend/breakout weakened; management must see that deterioration even
  // when the scanner correctly refuses to suggest a fresh entry.
  base.managedPositionSignals = await Promise.all(
    openAutoTrades.map(async (trade) => {
      const row = quotes.rows.find((candidate) => candidate.symbol === trade.symbol) ?? null;
      const direction = trade.direction;
      const bars = await getFyersCandles(trade.symbol, date, 'EQ').catch(() => [] as StoredFyersBar[]);
      const session = deriveSessionContext(bars);
      const liveSpot = row?.ltp ?? null;
      const vw = sessionVwap(bars);
      const st = supertrend(bars);
      const orBreakout =
        liveSpot == null || !session.openRangeComplete
          ? null
          : direction === 'bullish'
            ? session.openRangeHigh != null && liveSpot > session.openRangeHigh
            : session.openRangeLow != null && liveSpot < session.openRangeLow;
      const nseOiPct = nseOiRowMap.get(trade.symbol)?.changeInOiPct ?? null;
      let combinedOiSlope30m: number | null = null;
      try {
        combinedOiSlope30m = combinedOiSlope(
          await getNseOiSeries(trade.symbol, date),
          Math.floor(Date.now() / 1000)
        );
      } catch (error) {
        console.warn(`${TAG} managed OI slope failed for ${trade.symbol}: ${(error as Error).message}`);
      }
      const tradeSector = sectorBySymbol.get(trade.symbol) ?? '';
      const sector = sectorAgg.get(tradeSector) ?? null;
      const sectorAligned =
        sector == null || Math.abs(sector.weightedPct) < 0.1
          ? null
          : direction === 'bullish'
            ? sector.weightedPct > 0
            : sector.weightedPct < 0;
      const move = moveSince945(bars, liveSpot, direction === 'bullish' ? 'CE' : 'PE');
      return {
        symbol: trade.symbol,
        direction,
        changePctOpen: row?.changePctOpen ?? null,
        rFactor: row?.rFactor ?? null,
        confidence: row?.rFactorConfidence ?? null,
        oiLevel: row?.oiLevel ?? null,
        oiUrgency: row?.oiUrgency ?? null,
        nseOiPct,
        combinedOiSlope30m,
        vwapAligned:
          liveSpot == null || vw == null ? null : direction === 'bullish' ? liveSpot > vw : liveSpot < vw,
        supertrendAligned:
          st == null ? null : direction === 'bullish' ? st.direction === 'up' : st.direction === 'down',
        orBreakout,
        tfBreakout: row?.breakout ?? null,
        sectorAligned,
        // For a HELD position the freshness read is an EXIT input, not an entry
        // one: a thesis that has flipped to 'fading' since 09:45 is the move
        // unwinding while we are still in it.
        sinceEntryPct: move.sinceEntryPct,
        moveFreshness: move.moveFreshness,
        tfCorroboration: corroborateWithTf(tfSnapshot, trade.symbol),
        // Order-block context for the HELD name (advisory; a broken with-trade
        // zone is thesis damage the AI may review for an exit — never a gate).
        orderBlocks: await orderBlockRead(trade.symbol, date, direction, liveSpot),
        dataAsOfMs: base.marketDataAsOfMs ?? null,
      };
    })
  );

  // Gate + enrich
  const gated: Record<string, number> = {
    noPrice: 0,
    illiquid: 0,
  };

  interface Enriched {
    row: LiveUrgencyRow;
    sector: string;
    direction: 'bullish' | 'bearish';
    orBreakout: boolean;
    bars: StoredFyersBar[];
    or: { openRangeHigh: number | null; openRangeLow: number | null };
    setupLevel: string;
    setupReasons: string[];
    extended: boolean;
    nseOiPct: number | null;
    /** Options share of fut+opt value (NSE oi-spurts) — how options-led the build is. */
    optShare: number | null;
    /** Opening 15-min range ÷ settled 5-min ATR (chaotic-open.ts); null = not yet computable. */
    chaosRatio: number | null;
    /** Direction-aware "App Since 9:45" reading (move-freshness.ts). */
    moveFreshness: MoveFreshness;
    /** Price-signed % since the 09:45 candle's open (moveSince945) — the figure the pick shows. */
    sinceEntryPct: number | null;
    score: number;
  }
  const survivors: Enriched[] = [];

  // ── TF Running Race selector ─────────────────────────────────────────────
  // Permanent, fail-closed entry universe. There is no runtime switch and no
  // legacy App R-Factor fallback: a missing/stale board produces zero entries.
  const tf = await buildTfSelection(date, quotes.rows, nseOiRowMap);
  base.tfSelection = tf.summary;
  if (!tf.tradeable) {
    gated.tfBoardStale = (gated.tfBoardStale ?? 0) + 1;
    console.log(`${TAG} TF selector: ${tf.summary.reason}`);
    base.gated = gated;
    base.suggestions = [];
    return base;
  }
  const tfBySymbol = new Map(tf.candidates.map((candidate) => [candidate.symbol, candidate]));

  // ── Order-block RETEST watch-list (operator 2026-11-19, lib/order-blocks/retest.ts) ──
  // Retest-eligible names get a concrete plan; a TRIGGERED one (a completed candle
  // traded back into its zone, price not bounced away) joins the candidate set and is
  // priced/gated exactly like a breakout pick. Best-effort: a failure here never
  // affects the breakout path.
  const retestTriggered = new Map<string, RetestWatchItem>();
  try {
    const ltpBySymbol = new Map(quotes.rows.map((r) => [r.symbol, r.ltp ?? null] as const));
    // The retest window IS the auto-trade entry window (runtime settings, /auto-trade) —
    // never a second copy of 09:45–11:00 here. getAutoTradeSettings never throws.
    const entrySettings = await getAutoTradeSettings();
    const retestWindow = { startMin: entrySettings.entryStartMin, endMin: entrySettings.entryEndMin };
    const watch = await buildRetestWatchlist(
      tf.retestCandidates.map((c) => ({ symbol: c.symbol, side: c.side })),
      date,
      Date.now(),
      ltpBySymbol,
      retestWindow
    );
    base.retestWatchlist = watch;
    void saveRetestWatchlist(date, watch, { window: retestWindow, targetR: TARGET_RR }).catch((error) =>
      console.warn(`${TAG} retest watch-list not saved: ${(error as Error).message}`)
    );
    for (const item of watch) {
      const cand = tf.retestCandidates.find((c) => c.symbol === item.symbol);
      if (item.status !== 'triggered' || !cand || tfBySymbol.has(item.symbol)) continue;
      retestTriggered.set(item.symbol, item);
      tfBySymbol.set(item.symbol, cand);
      base.tfSelection?.selected.push({
        symbol: cand.symbol,
        side: cand.side,
        tfRFactor: cand.tfRFactor,
        tfRankNow: cand.tfRankNow,
        deltaR: cand.deltaR,
        premValueCr: cand.premValueCr,
        kind: 'retest',
      });
    }
    if (watch.length > 0) {
      console.log(`${TAG} retest watch-list: ${watch.map((w) => `${w.symbol} ${w.side} ${w.status}`).join(', ')}`);
    }
  } catch (error) {
    console.warn(`${TAG} retest watch-list failed: ${(error as Error).message}`);
  }

  // ── DOOR 2: order block + confirmation candle (operator 2026-12-01, lib/order-blocks/ob-door.ts) ──
  // Names that pass the TF participation checks but not the breakout set (chart-timing checks off) enter
  // when a fresh order block on their side is confirmed by the next candle — at the first scan after it.
  // Priced and gated exactly like every other pick. Best-effort: a failure never touches door 1 or retests.
  const obDoorTriggered = new Map<string, ObDoorItem>();
  try {
    const ltpBySymbol = new Map(quotes.rows.map((r) => [r.symbol, r.ltp ?? null] as const));
    const entrySettings = await getAutoTradeSettings();
    const doorWindow = { startMin: entrySettings.entryStartMin, endMin: entrySettings.entryEndMin };
    const names = tf.obDoorCandidates.filter((c) => !tfBySymbol.has(c.symbol));
    const doorItems = await buildObDoorList(
      names.map((c) => ({ symbol: c.symbol, side: c.side })),
      date,
      Date.now(),
      ltpBySymbol,
      doorWindow
    );
    base.obDoorList = doorItems;
    // The take rule is shared with the /live card (obDoorTakes), so the card's "TAKE · OB" is this pick.
    for (const { cand, item } of obDoorTakes(names, doorItems, new Set(tfBySymbol.keys()))) {
      obDoorTriggered.set(item.symbol, item);
      tfBySymbol.set(item.symbol, cand);
      base.tfSelection?.selected.push({
        symbol: cand.symbol,
        side: cand.side,
        tfRFactor: cand.tfRFactor,
        tfRankNow: cand.tfRankNow,
        deltaR: cand.deltaR,
        premValueCr: cand.premValueCr,
        kind: 'order-block',
      });
    }
    if (doorItems.length > 0) {
      console.log(`${TAG} order-block door: ${doorItems.map((d) => `${d.symbol} ${d.side} ${d.rule} ${d.status}`).join(', ')}`);
    }
  } catch (error) {
    console.warn(`${TAG} order-block door failed: ${(error as Error).message}`);
  }

  // Real bid/ask for the few TF candidates. Since the Fyers migration (ea74b3e,
  // 2026-10-06) the quote rows carry no order book (bid/ask/spreadPct null) and a
  // null spread reads as "illiquid" below — which rejected EVERY TF candidate
  // (2026-10-08: ADANIENT and JUBLFOOD selected, "survivors 0"). One depth call
  // per candidate (≤ maxCandidates, through the shared Fyers gate); a failed call
  // leaves the spread null, so the name stays rejected (fail closed).
  for (const row of quotes.rows) {
    if (!tfBySymbol.has(row.symbol) || row.spreadPct != null) continue;
    const depth = await fetchFyersDepth(toEqSymbol(row.symbol)).catch(() => null);
    const book = depth ? spreadFromDepth(depth) : null;
    if (book) {
      row.bid = book.bid;
      row.ask = book.ask;
      row.spreadPct = book.spreadPct;
    }
  }

  for (const row of quotes.rows) {
    // On the TF path, a name that is not a qualified race runner is not a
    // candidate at all. Counted once so the operator sees the funnel.
    const tfPick = tfBySymbol.get(row.symbol);
    if (!tfPick) {
      gated.notOnTfRace = (gated.notOnTfRace ?? 0) + 1;
      continue;
    }

    const ltp = row.ltp ?? 0;
    if (ltp <= 0) {
      gated.noPrice++;
      continue;
    }
    const verdict = setupScore(row);
    if (verdict.level === 'illiquid' || row.spreadPct == null || row.spreadPct > SUGGESTION_MAX_SPREAD_PCT) {
      gated.illiquid++;
      continue;
    }
    // Direction comes only from TF's own board move. App R-Factor bias is
    // display evidence and never chooses CE versus PE.
    // Candles confirm the TF direction and provide the structural stop plan.
    const direction: 'bullish' | 'bearish' = tfPick.side === 'CE' ? 'bullish' : 'bearish';
    const bars = await getFyersCandles(row.symbol, date, 'EQ');
    const sc = deriveSessionContext(bars);
    const orBreakout =
      sc.openRangeComplete &&
      (direction === 'bullish'
        ? sc.openRangeHigh != null && ltp > sc.openRangeHigh
        : sc.openRangeLow != null && ltp < sc.openRangeLow);
    // NSE/Futures OI remains attached as descriptive evidence, but it no longer
    // admits a non-TF name or rejects a qualified TF runner.
    const oiRow = nseOiRowMap.get(row.symbol) ?? null;
    const nseOiPct = oiRow?.changeInOiPct ?? null;
    const optShare = oiRow?.optShare ?? null;


    // Opening character remains evidence on every pick. The old hard veto was
    // based on four trades and was never represented in the TF replay, so it
    // must not silently change the tested candidate set.
    const chaosRatio = chaoticOpenRatio(bars);

    // Move freshness here is EVIDENCE for the read. The gate lives in the TF
    // selector (check ⑨, operator rule 2026-10-29: 'quiet' and 'fading' reject),
    // so a pick that reaches this point has already passed it — never a second gate.
    const { sinceEntryPct, moveFreshness } = moveSince945(bars, ltp, tfPick.side);
    survivors.push({
      row,
      sector: sectorBySymbol.get(row.symbol) ?? '',
      direction,
      orBreakout,
      bars,
      or: { openRangeHigh: sc.openRangeHigh, openRangeLow: sc.openRangeLow },
      setupLevel: verdict.level,
      setupReasons: verdict.reasons,
      extended: verdict.extended,
      nseOiPct,
      optShare,
      chaosRatio,
      moveFreshness,
      sinceEntryPct,
      score: 0,
    });
  }

  // 4. Sector breadth among survivors (same sector, same direction = confirmation)
  const breadth = new Map<string, number>();
  for (const s of survivors) {
    if (!s.sector) continue;
    const key = `${s.sector}:${s.direction}`;
    breadth.set(key, (breadth.get(key) ?? 0) + 1);
  }

  // 5. Composite score (shared math — scoring.ts; extended movers penalized
  //    inside, evidence: 2026-07-03 window reconstruction)
  for (const s of survivors) {
    const r = s.row;
    s.score = computeCompositeScore({
      rFactor: r.rFactor,
      confidence: r.rFactorConfidence,
      oiUrgency: r.oiUrgency,
      oiLevel: r.oiLevel,
      orBreakout: s.orBreakout,
      imbalance: r.imbalance,
      direction: s.direction,
      sectorPeers: breadth.get(`${s.sector}:${s.direction}`) ?? 1,
      setupLevel: s.setupLevel,
      extended: s.extended,
    });
  }
  // ORDER. The composite score must NOT decide which names get
  // traded: 30% of its weight is App R-Factor + confidence and another 30% is
  // the OI stack, while TF's own R-Factor carries ZERO weight. Sorting by it
  // would re-rank TF's board by exactly the number this path exists to stop
  // consulting — and since auto-trade takes the top MAX_PICKS, App R-Factor
  // would still be choosing the trades (caught in review, 2026-08-13).
  //
  // The selector already returns candidates ranked by TF R-Factor desc, so the
  // fix is to preserve that order. The score is still COMPUTED and stored as
  // display evidence; it just stops steering the money on this path.
  const tfOrder = new Map([...tfBySymbol.keys()].map((symbol, i) => [symbol, i]));
  const orderOf = (candidate: Enriched) => tfOrder.get(candidate.row.symbol) ?? Number.MAX_SAFE_INTEGER;
  survivors.sort((a, b) => orderOf(a) - orderOf(b) || b.score - a.score);

  // 6. Resolve contracts + live premiums for the top candidates (oversampled so
  //    an unaffordable contract can be replaced by the next qualified name),
  //    then keep the first MAX_PICKS that fit the capital budget.
  //    Extension from the open is evidence-only here. The TF selector already
  //    owns the replayed do-not-chase rule (movement since 09:45), so an older
  //    pre-TF hard ban must not create an untested second candidate set.
  const shortlist = survivors
    .slice(0, maxPicks + PICK_OVERSAMPLE);
  const factorBaselines = await loadFactorBaselines(shortlist.map((s) => s.row.symbol));
  const sessionFrac = Math.min(1, Math.max(0.02, (istNow().minuteOfDay - (9 * 60 + 15)) / 375));
  const optionResolutionBySymbol = new Map<string, StockOptionResolution>();
  for (const s of shortlist) {
    const side: 'CE' | 'PE' = s.direction === 'bullish' ? 'CE' : 'PE';
    const resolved = await resolveAtmOption(s.row.symbol, s.row.ltp ?? 0, side, date);
    optionResolutionBySymbol.set(s.row.symbol, resolved);
    if (resolved.resolution.rolled) gated.expiryWeekRoll = (gated.expiryWeekRoll ?? 0) + 1;
    if (resolved.resolution.status !== 'selected')
      gated.optionResolutionFailed = (gated.optionResolutionFailed ?? 0) + 1;
    if (resolved.resolution.status === 'master-stale') gated.staleMaster = (gated.staleMaster ?? 0) + 1;
    if (resolved.resolution.status === 'master-incomplete')
      gated.incompleteMaster = (gated.incompleteMaster ?? 0) + 1;
    if (resolved.resolution.status === 'no-listed-expiry') gated.noListedExpiry = (gated.noListedExpiry ?? 0) + 1;
    if (resolved.resolution.status === 'no-eligible-expiry') gated.noEligibleExpiry = (gated.noEligibleExpiry ?? 0) + 1;
    if (resolved.resolution.status === 'no-strike') gated.noStrike = (gated.noStrike ?? 0) + 1;
    if (resolved.resolution.status === 'invalid-master-data')
      gated.invalidMasterData = (gated.invalidMasterData ?? 0) + 1;
    if (resolved.resolution.status === 'query-error') gated.optionQueryError = (gated.optionQueryError ?? 0) + 1;
  }
  // Display the stop/risk policy that will ACTUALLY fire, not the coded default:
  // both values are runtime-editable on /auto-trade, and the scanner previously
  // hard-coded them, so changing the setting silently desynced what the page
  // showed from what the guard enforced (PR#18 review). Best-effort — a settings
  // read must never break a scan, and getAutoTradeSettings already fails safe.
  let premiumPolicy: PremiumPolicy | undefined;
  let maxOptionSpreadPct = ORDER_ENTRY_MAX_SPREAD_PCT;
  try {
    const at = await getAutoTradeSettings();
    premiumPolicy = {
      stopPct: at.optionStopPct,
      maxRiskPerLot: at.maxRiskPerLotRupees,
      squareOffMin: at.squareOffMin,
    };
    maxOptionSpreadPct = at.maxSpreadPct;
  } catch {
    premiumPolicy = undefined; // fall back to the coded defaults inside attachPremiums
  }
  await attachPremiums(
    [...optionResolutionBySymbol.values()]
      .map((resolved) => resolved.plan)
      .filter((option): option is OptionPlan => option !== null),
    premiumPolicy
  );

  // One lot under MIN_LOT_COST_RUPEES → use the next month when its live book is tradeable, else skip.
  const nextMonth = new Map<string, StockOptionResolution>();
  for (const s of shortlist) {
    const near = optionResolutionBySymbol.get(s.row.symbol)?.plan;
    if (!near || !isLotTooCheap(near)) continue;
    const side: 'CE' | 'PE' = s.direction === 'bullish' ? 'CE' : 'PE';
    nextMonth.set(s.row.symbol, await resolveAtmOption(s.row.symbol, s.row.ltp ?? 0, side, date, near.expiryDate));
  }
  await attachPremiums(
    [...nextMonth.values()].map((r) => r.plan).filter((option): option is OptionPlan => option !== null),
    premiumPolicy
  );
  const lotTooCheap = new Set<string>();
  for (const [symbol, next] of nextMonth) {
    const near = optionResolutionBySymbol.get(symbol)?.plan;
    const verdict = nextMonthVerdict(next.plan, maxOptionSpreadPct);
    const nearText = `${symbol} ${near?.expiryDate} lot ₹${Math.round(near?.premium?.perLotCost ?? 0).toLocaleString('en-IN')}`;
    if (verdict.ok) {
      optionResolutionBySymbol.set(symbol, next);
      gated.cheapLotNextMonth = (gated.cheapLotNextMonth ?? 0) + 1;
      console.log(`${TAG} ${nearText} is too cheap — using ${next.plan?.expiryDate}`);
    } else {
      lotTooCheap.add(symbol);
      gated.lotTooCheap = (gated.lotTooCheap ?? 0) + 1;
      console.log(`${TAG} ${nearText} is too cheap and next month is not usable (${verdict.reason}) — skipped`);
    }
  }

  const picks: TradeSuggestion[] = [];
  let skippedUnaffordable = 0;
  // One informational requirement for the whole scan, so picks cannot receive
  // different bucket stamps if construction crosses a five-minute boundary.
  const informationalRequiredBucketTs = requiredCompletedBucket(Date.now());
  for (const s of shortlist) {
    if (picks.length >= maxPicks) break;
    const r = s.row;
    const ltp = r.ltp ?? 0;
    const side: 'CE' | 'PE' = s.direction === 'bullish' ? 'CE' : 'PE';
    const optionResult = optionResolutionBySymbol.get(r.symbol);
    const option = optionResult?.plan ?? null;
    const optionResolution = optionResult?.resolution;
    if (!option)
      console.warn(
        `${TAG} no OPTSTK contract for ${r.symbol}: ${optionResolution?.status ?? 'unknown'} — ${optionResolution?.detail ?? 'no resolver metadata'}`
      );
    // Untradeable names must not eat the pick budget (audit 2026-12-22).
    if (!option?.premium) {
      gated.noPremium = (gated.noPremium ?? 0) + 1;
      continue;
    }
    if (lotTooCheap.has(r.symbol)) continue; // counted and logged above
    if (option.premium.perLotCost > capitalBudget) {
      skippedUnaffordable++;
      console.log(
        `${TAG} ${r.symbol} skipped: one lot costs ₹${Math.round(option.premium.perLotCost).toLocaleString('en-IN')} > ₹${capitalBudget.toLocaleString('en-IN')} budget`
      );
      continue;
    }
    const a14 = atr(s.bars);
    const retest = retestTriggered.get(r.symbol) ?? null;
    const obDoor = obDoorTriggered.get(r.symbol) ?? null;
    // A triggered order-block retest — and a door-2 order-block entry — is planned off its zone: stop at
    // the far edge, fixed 2R target (lib/order-blocks/retest.ts). Breakouts are unchanged.
    const plan = retest
      ? retestSpotPlan(retest, ltp)
      : obDoor
        ? retestSpotPlan(obDoor, ltp)
        : buildSpotPlan(side, ltp, s.bars, s.or, fyersBucketFor(Date.now()), {
          atr: a14,
          atrMult: SL_ATR_MULT,
        });
    // Per-lot risk at the CHART stop — the number auto-trade's gate enforces.
    if (option) {
      applyChartStopRisk(option, { spot: ltp, slSpot: plan.slSpot, tradeDate: date, nowMs: Date.now() }, premiumPolicy);
    }

    // Display factors — evidence for the trader, deliberately not gates (see
    // types.PickFactors for the replay findings behind that call).
    const vw = sessionVwap(s.bars);
    const st = supertrend(s.bars);
    const fb = factorBaselines.get(r.symbol);
    const eqTurnNow = s.bars.reduce((acc, b) => acc + b.close * b.volume, 0);
    const eqTurnoverRatio =
      fb?.eqTurnover20dAvg != null && eqTurnNow > 0
        ? Math.round((eqTurnNow / (fb.eqTurnover20dAvg * sessionFrac)) * 100) / 100
        : null;
    const combinedOiLevel =
      fb?.combinedOiPrev != null && fb.combinedOi20dAvg != null && s.nseOiPct != null
        ? Math.round(((fb.combinedOiPrev * (1 + s.nseOiPct / 100)) / fb.combinedOi20dAvg) * 1000) / 1000
        : null;
    // Combined-OI build RATE over the trailing ~30 min, from the per-5-min
    // nseOiPct series the poller persists — distinguishes "building right now"
    // from a stale morning print (the snapshot above can't). Display evidence,
    // not a gate, until the replay benchmark says otherwise.
    let combinedOiSlope30m: number | null = null;
    try {
      combinedOiSlope30m = combinedOiSlope(await getNseOiSeries(r.symbol, date), Math.floor(Date.now() / 1000));
    } catch (err) {
      console.warn(`${TAG} combined-OI slope failed for ${r.symbol}: ${(err as Error).message}`);
    }
    // Sector alignment: is the pick swimming with its sector's turnover-weighted
    // move? Null when the sector is missing or too flat (<0.1%) to call.
    const sa = sectorAgg.get(s.sector) ?? null;
    const sectorPct = sa == null ? null : Math.round(sa.weightedPct * 100) / 100;
    const sectorAligned =
      sa == null || Math.abs(sa.weightedPct) < 0.1
        ? null
        : s.direction === 'bullish'
          ? sa.weightedPct > 0
          : sa.weightedPct < 0;
    const factors = {
      vwap: vw == null ? null : Math.round(vw * 100) / 100,
      vwapAligned: vw == null ? null : side === 'CE' ? ltp > vw : ltp < vw,
      supertrend: st?.direction ?? null,
      supertrendLine: st == null ? null : Math.round(st.line * 100) / 100,
      supertrendAligned: st == null ? null : side === 'CE' ? st.direction === 'up' : st.direction === 'down',
      atr: a14 == null ? null : Math.round(a14 * 100) / 100,
      atrPct: a14 == null || ltp <= 0 ? null : Math.round((a14 / ltp) * 10000) / 100,
      eqTurnoverRatio,
      combinedOiLevel,
      combinedOiSlope30m,
      nseOiPct: s.nseOiPct,
      onOiSpurtList: oiSpurtSymbols.has(r.symbol),
      sectorPct,
      sectorAdvanceRatio: sa?.advanceRatio == null ? null : Math.round(sa.advanceRatio * 100) / 100,
      sectorAligned,
    };

    // Coil-and-pop read (consolidation-breakout.ts): the highest-quality entry
    // shape available, because the coil's far edge is a stop the MARKET drew
    // rather than a percentage we invented. Evidence only — it never admits a
    // name past a gate; it tells the ranking and both AIs which admitted name
    // has real structure behind it. Point-in-time: the forming bucket excluded.
    const consolidation = detectConsolidationBreakout(s.bars, s.direction, fyersBucketFor(Date.now()));

    // TradeFinder's independent verdict on the same name (tf-live/snapshot.ts).
    const tfCorroboration = corroborateWithTf(tfSnapshot, r.symbol);

    // SHADOW sector-activity evidence (not a gate/score): where this pick's
    // sector ranks among all scanned sectors by OI activity. Evidence only.
    const sectorRank = sectorActivityRank.get(s.sector) ?? null;
    const sectorRankTotal = sectorActivityRank.size;
    const sectorTopN = Math.min(5, sectorRankTotal);
    const sectorActivityReason =
      sectorRank != null && sectorRankTotal > 0
        ? sectorRank <= sectorTopN
          ? `sector activity (shadow): ${s.sector} is a top-${sectorTopN} sector by OI activity (#${sectorRank} of ${sectorRankTotal})`
          : `⚠ sector activity (shadow): ${s.sector} ranks #${sectorRank} of ${sectorRankTotal} by OI activity — not a leading sector (evidence only, not gated)`
        : null;

    const reasons = [
      ...(s.extended
        ? [
            `⚠ already moved ${(r.changePctOpen ?? 0) >= 0 ? '+' : ''}${(r.changePctOpen ?? 0).toFixed(1)}% from open — extension recorded as evidence; the TF selector's since-09:45 band decides chase risk`,
          ]
        : []),
      // Move freshness FIRST among the evidence: it is the one line that says
      // whether the move is still in front of the trade or already behind it.
      ...(s.moveFreshness.profile === 'unknown'
        ? []
        : [
            `${s.moveFreshness.profile === 'fresh' ? '🔥 fresh move' : s.moveFreshness.profile === 'spent' ? '⚠ spent move' : s.moveFreshness.profile === 'fading' ? '⚠ fading move' : 'quiet move'}: ${s.moveFreshness.detail}`,
          ]),
      ...(consolidation
        ? [
            `📦 consolidation breakout (${consolidation.grade}): ${consolidation.detail}. The base edge ${consolidation.pivot} is the structural invalidation level.`,
          ]
        : []),
      ...(tfCorroboration ? [tfCorroboration.detail] : []),
      `R-Factor ${r.rFactor?.toFixed(2)} (${s.direction}, confidence ${((r.rFactorConfidence ?? 0) * 100).toFixed(0)}%)`,
      `futures OI ${r.oiLevel?.toFixed(2)}× 20-day avg${r.oiUrgency != null && r.oiUrgency > 0 ? `, urgency ${r.oiUrgency.toFixed(1)}/10` : ''}`,
      ...(s.nseOiPct != null && s.nseOiPct >= MIN_NSE_OI_PCT
        ? [
            `NSE combined OI ${s.nseOiPct >= 0 ? '+' : ''}${s.nseOiPct.toFixed(1)}% (futures+options${(r.oiLevel ?? 0) < MIN_OI_LEVEL ? ' — options-led build' : ''}${s.optShare != null ? `, opt-share ${(s.optShare * 100).toFixed(0)}%` : ''})`,
          ]
        : []),
      ...(combinedOiLevel != null && combinedOiLevel >= 1.1
        ? [`combined fut+opt OI ≈${combinedOiLevel.toFixed(2)}× 20-day avg (derived from bhavcopy + NSE live %)`]
        : []),
      ...(combinedOiSlope30m != null && combinedOiSlope30m >= 1
        ? [`combined OI +${combinedOiSlope30m.toFixed(1)} pts in the last ~30 min — build is live, not a stale print`]
        : combinedOiSlope30m != null && combinedOiSlope30m <= -1
          ? [`⚠ combined OI ${combinedOiSlope30m.toFixed(1)} pts in the last ~30 min — the build is unwinding`]
          : []),
      s.orBreakout
        ? 'trading beyond the opening range (breakout confirmed)'
        : 'inside opening range — breakout not yet confirmed',
      // Open character (chaotic-open.ts): stamped on every pick so the nightly
      // scorecard accrues win/loss evidence per opening profile.
      ...(s.chaosRatio != null
        ? [
            s.chaosRatio > CHAOTIC_OPEN_MAX_RATIO
              ? `⚠ chaotic open: first 15 min ranged ${s.chaosRatio.toFixed(1)}× the stock's settled 5-min ATR (research marker ${CHAOTIC_OPEN_MAX_RATIO}×; evidence only)`
              : `calm open: first 15 min ranged ${s.chaosRatio.toFixed(1)}× the stock's settled 5-min ATR`,
          ]
        : []),
      ...(r.breakout != null && r.breakout.grade !== 'none'
        ? [
            r.breakout.grade === 'fakeout-risk'
              ? `⚠ TF breakout check: ${r.breakout.detail}`
              : `TF breakout check (${r.breakout.grade}): ${r.breakout.detail}`,
          ]
        : []),
      ...(vw != null
        ? [
            `${side === 'CE' ? (ltp > vw ? 'above' : '⚠ below') : ltp < vw ? 'below' : '⚠ above'} session VWAP ${vw.toFixed(2)}`,
          ]
        : []),
      ...(eqTurnoverRatio != null && eqTurnoverRatio >= 3
        ? [
            `equity turnover ≈${eqTurnoverRatio.toFixed(1)}× its time-adjusted 20-day pace (mornings naturally over-read ~2×)`,
          ]
        : []),
      ...(factors.onOiSpurtList ? ["on NSE's OI build-up list (big-player positioning)"] : []),
      ...(sa != null && sectorAligned != null
        ? [
            sectorAligned
              ? `sector agrees: ${s.sector} ${sectorPct! >= 0 ? '+' : ''}${sectorPct!.toFixed(2)}% (turnover-weighted), ${sa.advancers}↑/${sa.decliners}↓`
              : `⚠ fighting its sector: ${s.sector} ${sectorPct! >= 0 ? '+' : ''}${sectorPct!.toFixed(2)}% (turnover-weighted), ${sa.advancers}↑/${sa.decliners}↓`,
          ]
        : []),
      ...((breadth.get(`${s.sector}:${s.direction}`) ?? 1) > 1
        ? [`sector confirmation: ${breadth.get(`${s.sector}:${s.direction}`)} ${s.sector} names moving ${s.direction}`]
        : []),
      ...(sectorActivityReason ? [sectorActivityReason] : []),
      ...(optionResolution?.rolled
        ? [`option expiry policy: ${optionResolution.detail}`]
        : optionResolution != null && optionResolution.status !== 'selected'
          ? [`option contract unavailable (${optionResolution.status}): ${optionResolution.detail}`]
          : []),
      ...s.setupReasons,
    ];

    // Candle freshness stamp: prove the REQUIRED completed bucket was FINALIZED
    // (written after it closed), matching the placement-time gate — the forming
    // bar being present is not proof. Informational here (the auto-trade gate
    // re-checks from the store at placement); priority/sector fields stay empty
    // until the priority-refresh planner is wired into the scanner.
    const freshness = await evaluateFreshnessBestEffort(
      informationalRequiredBucketTs,
      () => getEqBucketStatus(r.symbol, date, informationalRequiredBucketTs),
      (error) =>
        console.warn(
          `${TAG} candle freshness metadata failed for ${r.symbol}: ${error instanceof Error ? error.message : String(error)}`
        )
    );

    picks.push({
      rank: picks.length + 1,
      symbol: r.symbol,
      sector: s.sector,
      direction: s.direction,
      score: Math.round(s.score * 1000) / 1000,
      option,
      optionResolution,
      plan,
      rFactor: r.rFactor ?? 0,
      rFactorConfidence: r.rFactorConfidence ?? 0,
      oiLevel: r.oiLevel ?? 0,
      oiUrgency: r.oiUrgency,
      changePctOpen: r.changePctOpen,
      spreadPct: r.spreadPct,
      imbalance: r.imbalance,
      orBreakout: s.orBreakout,
      tfBreakout: r.breakout ?? null,
      consolidation,
      sinceEntryPct: s.sinceEntryPct,
      moveFreshness: s.moveFreshness,
      tfCorroboration,
      setupLevel: s.setupLevel,
      extended: s.extended,
      factors,
      reasons,
      candleContext: {
        requiredBucketTs: freshness.requiredBucketTs,
        latestBucketTs: freshness.latestBucketTs,
        fresh: freshness.fresh,
      },
      // Advisory order-block read at the planned entry (operator 2026-11-19).
      orderBlocks: await orderBlockRead(r.symbol, date, s.direction, r.ltp ?? plan.entrySpot),
      entryKind: retest ? 'retest' : obDoor ? 'order-block' : 'breakout',
      retest,
      obDoor,
    });
  }

  if (skippedUnaffordable > 0) gated.unaffordableLot = skippedUnaffordable;
  base.gated = gated;
  base.suggestions = picks;

  // TradeFinder session context: how fresh their board is, and who is climbing
  // it inside the 09:45–11:00 entry window. The race needs ≥2 captures in that
  // window — with fewer it reports hasRace:false rather than inventing a
  // trajectory from one point (see tf-live/race.ts).
  try {
    const race = await getTfRaceForWindow(date);
    // TF's own sector board — evidence only, never a gate (see TfScanContext).
    const sectors = await getTfSectorBoard(date).catch(() => ({ rows: [] }));
    base.tfContext = {
      sectors: sectors.rows,
      available: tfSnapshot.available,
      capturedAt: tfSnapshot.capturedAt,
      ageMinutes: tfSnapshot.ageMinutes,
      total: tfSnapshot.total,
      hasRace: race.hasRace,
      climbers: race.runners.map((runner) => ({
        symbol: runner.symbol,
        rankNow: runner.rankNow,
        deltaSinceWindowStart: runner.deltaSinceWindowStart,
        rFactorNow: runner.rFactorNow,
      })),
      newEntrants: race.newEntrants.map((runner) => ({
        symbol: runner.symbol,
        rankNow: runner.rankNow,
        rFactorNow: runner.rFactorNow,
      })),
    };
  } catch (err) {
    console.warn(`${TAG} TradeFinder race unavailable: ${(err as Error).message}`);
    base.tfContext = {
      available: tfSnapshot.available,
      capturedAt: tfSnapshot.capturedAt,
      ageMinutes: tfSnapshot.ageMinutes,
      total: tfSnapshot.total,
      hasRace: false,
      climbers: [],
      newEntrants: [],
    };
  }

  // 7. Persist (first sighting keeps its original spot/time; repeats bump timesSeen)
  try {
    await upsertSuggestions(date, picks);
    base.earlierToday = await getSuggestions(date);
  } catch (err) {
    console.warn(`${TAG} persist failed: ${(err as Error).message}`);
  }

  console.log(
    `${TAG} scanned ${base.scanned}, survivors ${survivors.length}, picks ${picks.length}: ${picks.map((p) => `${p.symbol} ${p.option?.strike ?? '?'}${p.option?.optionType ?? ''}`).join(', ') || '—'}`
  );
  return base;
}

/**
 * Bridge between the LIVE data the engine already holds and the PURE selector
 * in lib/tf-live/selector.ts.
 *
 * Everything the selector needs that it cannot read off TF's board — opening-
 * range breakout, the options premium pool, the move since
 * 09:45 — is assembled here from the same quote rows and candles the rest of
 * the scan uses, so a candidate's evidence is the evidence the operator sees.
 *
 * FAILS CLOSED. A missing/stale board, a DB error, or an unparseable capture all
 * return `tradeable: false` with a stated reason. There is deliberately NO
 * fallback to the App R-Factor engine: that is the path measuring −0.199R, and
 * silently reverting to it is how a TF outage turns into a losing session.
 */
async function buildTfSelection(
  date: string,
  rows: LiveUrgencyRow[],
  nseOiRowMap: Map<string, OiStock>
): Promise<{
  tradeable: boolean;
  candidates: TfCandidate[];
  /** Names that pass the RETEST eligibility (breakout-only checks off) but not the breakout set. */
  retestCandidates: TfCandidate[];
  /** Names that pass DOOR 2's eligibility (chart-timing checks off) but not the breakout set. */
  obDoorCandidates: TfCandidate[];
  summary: TfSelectionSummary;
}> {
  const nowMin = istMinutesNow();
  const notTradeable = (reason: string): {
    tradeable: false;
    candidates: TfCandidate[];
    retestCandidates: TfCandidate[];
    obDoorCandidates: TfCandidate[];
    summary: TfSelectionSummary;
  } => ({
    tradeable: false,
    candidates: [],
    retestCandidates: [],
    obDoorCandidates: [],
    summary: { available: false, reason, boardAgeMin: null, considered: 0, selected: [] },
  });

  let boards;
  try {
    boards = await getTfBoardsForDate(date);
  } catch (err) {
    return notTradeable(`TradeFinder captures unreadable: ${(err as Error).message}`);
  }
  if (boards.length === 0) return notTradeable('No TradeFinder capture today — not trading blind.');

  // Candidates = TF's top N (TF_RACE_MAX_RANK) that are tradeable (not 'avoid', live future) — the
  // SAME set the /live TF Climbers card judges; no rank-climb filter (2026-10-08).
  let eligible: Map<string, string>;
  try {
    eligible = await getTfEligibleSectors();
  } catch (err) {
    return notTradeable(`F&O eligibility unreadable: ${(err as Error).message}`);
  }
  const race = tfCandidatesAtMinute(boards, nowMin, TF_RACE_MAX_RANK, new Set(eligible.keys()));
  if (!race.available || race.boardMinuteIST == null) {
    return notTradeable(
      "TradeFinder's board has not yet separated enough to rank (needs a baseline after 09:35)."
    );
  }
  const ageMin = nowMin - race.boardMinuteIST;
  if (ageMin < -1) {
    return notTradeable(`TradeFinder board timestamp is in the future (${-ageMin} min ahead) — not trading on it.`);
  }
  if (ageMin > TF_BOARD_MAX_AGE_MIN) {
    // The normal failure, not the rare one: TF signs this account out roughly
    // daily and mid-session (263 consecutive failures over 3h20m on 2026-08-10).
    return notTradeable(
      `TradeFinder board is ${ageMin} min old (max ${TF_BOARD_MAX_AGE_MIN}) — no new entries until it refreshes.`
    );
  }

  // Market-regime gate (operator rule 2026-10-29): a STUCK market means no new entries this
  // scan. Still a real, executed scan with zero picks (tradeable stays true), so commentary
  // narrates "no trade — sideways market" instead of the scan disappearing. Unknown never blocks.
  if (MARKET_SIDEWAYS_GATE) {
    const regime = await loadMarketSideways(date, nowMin);
    if (regime.stuck === true) {
      console.log(`${TAG} market regime: ${regime.reason}`);
      return {
        tradeable: true,
        candidates: [],
        retestCandidates: [],
        obDoorCandidates: [],
        summary: { available: true, reason: regime.reason, boardAgeMin: ageMin, considered: race.runners.length, selected: [] },
      };
    }
  }

  // Per-symbol context, from data already in hand.
  const byRow = new Map(rows.map((r) => [r.symbol, r]));
  const beacons = await getTfBeaconsAt(date, race.capturedAt ?? undefined).catch(() => new Map<string, TfBeacon>());
  const context = new Map<string, TfSymbolContext>();
  // Normal daily range per runner, from the official daily bars — the "don't chase"
  // check ⑥ (one query for the whole board; missing → null → that name is rejected).
  const baselines = await loadDayBaselines(
    race.runners.map((r) => r.symbol),
    date
  );
  // /live's visible F&O OI Build-up / Most Active lists, read ONCE for the whole board (the
  // 8th check). Null when NSE is unreachable or the lists are stale → every name is UNKNOWN
  // and is rejected (fail closed), with the reason surfaced in the scan summary.
  const nseLists = await loadVisibleNseLists();
  for (const runner of race.runners) {
    const row = byRow.get(runner.symbol);
    const side: 'CE' | 'PE' = (runner.pctChange ?? 0) > 0 ? 'CE' : 'PE';
    const bars = await getFyersCandles(runner.symbol, date, 'EQ').catch(() => [] as StoredFyersBar[]);
    const sc = deriveSessionContext(bars);
    const ltp = row?.ltp ?? null;
    context.set(runner.symbol, {
      // Check ⑧ — with sinceEntryPct, classifies the move (quiet / fading reject).
      dayMovePct: dayMoveFromBars(bars, ltp, side),
      // The GATE is the 30-min range (operator, 2026-10-09); 15-min is a recorded shadow.
      breakout: orbBreak(side, ltp, sc.openRangeComplete, sc.openRangeHigh, sc.openRangeLow),
      breakout15: orbBreak(side, ltp, sc.openRange15Complete, sc.openRange15High, sc.openRange15Low),
      // TF's own beacon, from the same capture minute as the board (fail closed).
      tfBeacon: beacons.get(runner.symbol)?.dir ?? null,
      // Prefer the LIVE oi-spurts reading (matches NSE exactly); fall back to
      // whatever the quote row recorded. Null stays null — never zero, which
      // would read as "thin" instead of "unknown" and silently pass a gate.
      premValueCr: nseOiRowMap.get(runner.symbol)?.premValueCr ?? row?.nsePremValueCr ?? null,
      // Direction-aware, anchored on the 09:45 CANDLE — never the recorded quote,
      // which can sit stale for 40+ minutes (ADANIGREEN 2026-10-08: 3.45% vs a
      // true 1.93%). Same definition as the card and the replay.
      sinceEntryPct: sinceEntryFromBars(bars, ltp, side),
      // Long 09:15 candle / already ran 2+ normal days → rejected (operator rule 2026-10-09).
      stretch: measureStretch(bars, ltp, side, baselines.get(runner.symbol) ?? null),
      nseLists: nseLists ? listMembership(nseLists, runner.symbol) : null,
    });
  }

  const result = selectTfCandidates(race.runners, context, undefined, nowMin);
  // Retest eligibility: the same checks minus the four breakout-only ones (selector.ts).
  const breakoutSet = new Set(result.candidates.map((c) => c.symbol));
  const retestCandidates = selectTfCandidates(race.runners, context, RETEST_TF_SELECTOR_CONFIG, nowMin).candidates.filter(
    (c) => !breakoutSet.has(c.symbol)
  );
  // Door 2 eligibility — the SAME call the /live card makes (lib/order-blocks/ob-door.ts obDoorEligible).
  const obDoorCandidates = obDoorEligible(race.runners, context, breakoutSet);
  // Record what every check said about every top-N stock (research only; never blocks or delays the scan).
  void recordGateObservations(
    buildGateRows({
      date,
      nowMs: Date.now(),
      runners: race.runners,
      context,
      ltpBySymbol: new Map(race.runners.map((r) => [r.symbol, byRow.get(r.symbol)?.ltp ?? null])),
      picked: breakoutSet,
      door2Eligible: new Set(obDoorCandidates.map((c) => c.symbol)),
      boardAgeMin: ageMin,
    })
  );
  return {
    tradeable: true,
    candidates: result.candidates,
    retestCandidates,
    obDoorCandidates,
    summary: {
      available: true,
      reason: describeRejections(result.rejected, result.considered, result.candidates.length),
      boardAgeMin: ageMin,
      considered: result.considered,
      selected: result.candidates.map((c) => ({
        symbol: c.symbol,
        side: c.side,
        tfRFactor: c.tfRFactor,
        tfRankNow: c.tfRankNow,
        deltaR: c.deltaR,
        premValueCr: c.premValueCr,
        kind: 'breakout' as const,
      })),
    },
  };
}
