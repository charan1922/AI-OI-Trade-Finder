/**
 * Tool executors — where the AI's requests meet the hard gates. Every mutating
 * tool re-validates EVERYTHING in code (risk/gates.ts) against fresh DB state
 * and fresh quotes; the model's arguments are treated as untrusted input.
 *
 * The executors close over a ToolRuntime (this cycle's scan + settings) built
 * once per engine pass — the model can only ever act on THIS cycle's picks.
 */

import { isMarketHours } from '@/lib/market-data';
import { validatePickSelfCheck } from '../decision/pick-validation';
import { rankSectorsByActivity } from '@/lib/trade-suggest/sector-rank';
import { isAutoTradeLiveEnabled } from '@/lib/env';
import { getNumberSetting, getToggle } from '@/lib/config/feature-toggles';
import { getEqBucketStatus } from '@/lib/fyers/candle-store';
import { BLOCK_STALE_AUTO_ENTRY } from '@/lib/priority-refresh/config';
import { evaluateFreshness, requiredCompletedBucket } from '@/lib/priority-refresh/freshness';
import { COMMENTARY_ENTRY_CUTOFF_MIN_DEFAULT } from '@/lib/ai-commentary/generate';
import { getTfRaceForWindow, type TfRaceResult } from '@/lib/tf-live/race';
import { getTfSnapshot, type TfSnapshot } from '@/lib/tf-live/snapshot';
import type { SuggestResponse, TradeSuggestion } from '@/lib/trade-suggest/types';
import { findTfSelectedSuggestion, tfSelectedSuggestions } from '@/lib/trade-suggest/tf-provenance';
import { alerts } from '../alerts';
import { getExecutionAdapter } from '../brokers';
import {
  CHECK_ORDER_TTL_MS,
  isEntryWindow,
  istMinuteLabel,
  MAX_RISK_PER_LOT_FALLBACK,
  minuteOfDayIST,
  nowISTClock,
} from '../config';
import { entryKindFields, entryProvenanceForPick } from '../entry-kind';
import { backstopsFromFill, exitTrade, placeEntryOrder, targetRupeesForPosition, type ExecOutcome } from '../execution';
import { fetchLiveSpot, fetchOptionQuote, fetchOptionQuotes, latestSpot, type OptionQuote } from '../quotes';
import { backstopStopPct } from '../risk/option-model';
import { measureEntryStretch } from '@/lib/tf-live/context';
import { loadMarketSideways } from '@/lib/tf-live/market-sideways-data';
import { checkEntryGates, checkStopMove, openStopRiskRupees, type EntryGateInput } from '../risk/gates';
import { getRiskLatch } from '../risk/latch';
import { getAutoTradeSettings } from '../settings';
import { isVerifiedTradingDay } from '@/lib/backtest/trading-calendar';
import {
  buildScanContext,
  evaluateEntryConsideration,
  type DecisionOpenPosition,
  type EntryConsideration,
} from '../decision/context-policy';
import {
  countEntriesToday,
  dailyRealizedPnl,
  getExposure,
  getOpenTrades,
  getPendingApprovals,
  getTrade,
  insertTrade,
  symbolTradedToday,
  updateTrade,
} from '../store';
import type { AccountState, AutoTradeSettings, ToolTraceEntry } from '../types';

export interface ToolRuntime {
  scan: SuggestResponse | null;
  settings: AutoTradeSettings;
  date: string;
  /** Pass-scoped one-entry policy (AT-006): the "one place_entry_order per
   *  pass, only after a fresh check_order ALLOW" rule used to live ONLY in the
   *  prompt — this state makes it code-enforced. Reset by the engine per pass. */
  pass: {
    entryAttempted: boolean;
    /** symbol → epoch-ms of its latest check_order ALLOW this pass. */
    checkedAllowAt: Map<string, number>;
  };
}

/** Fresh pass-policy state — the engine builds one per pass. */
export function newPassPolicyState(): ToolRuntime['pass'] {
  return { entryAttempted: false, checkedAllowAt: new Map() };
}

interface ToolResult {
  result: unknown;
  trace: ToolTraceEntry;
}

function findPick(rt: ToolRuntime, symbol: string): TradeSuggestion | null {
  return findTfSelectedSuggestion(rt.scan, symbol);
}

/** Compact, grounded view of one pick (mirrors the commentary trim). */
export async function buildAccountState(
  rt: ToolRuntime,
  options: { includeBrokerFunds?: boolean } = {}
): Promise<AccountState> {
  const s = rt.settings;
  const liveVenue = s.mode === 'approval' || s.mode === 'live';
  // NOTE: the venue's own P&L is deliberately NOT read here. `includeBrokerFunds`
  // is set by exactly one caller — the immediate pre-placement gate — and the
  // adapter's serial() gate (600ms on Fyers) means a second account call cannot
  // run in parallel with getFunds(); it would add ~600ms + a round trip to every
  // entry. That path is latency-budgeted on purpose. Since the figure feeds no
  // gate, it belongs where it is consumed: the operator console reads it through
  // lib/auto-trade/broker-pnl-cache.ts, off the hot path and TTL-coalesced.
  const brokerFundsPromise =
    options.includeBrokerFunds && liveVenue
      ? getExecutionAdapter(s, s.mode).getFunds()
      : Promise.resolve({ available: null });
  const [entriesToday, exposure, pnl, pending, entryCutoffMin, brokerFunds] = await Promise.all([
    countEntriesToday(rt.date),
    getExposure(rt.date),
    dailyRealizedPnl(rt.date),
    getPendingApprovals(rt.date),
    getNumberSetting('COMMENTARY_ENTRY_CUTOFF_MIN', COMMENTARY_ENTRY_CUTOFF_MIN_DEFAULT).catch(
      () => COMMENTARY_ENTRY_CUTOFF_MIN_DEFAULT
    ),
    brokerFundsPromise,
  ]);
  let brokerFundsAvailable: number | null = null;
  if (s.mode === 'paper') {
    brokerFundsAvailable = Math.max(0, s.maxCapitalRupees - exposure.deployedRupees);
  } else if (options.includeBrokerFunds) {
    brokerFundsAvailable = brokerFunds.available;
  }
  const effectiveEntryEndMin = Math.min(s.entryEndMin, entryCutoffMin - 1, s.squareOffMin - 1);
  return {
    mode: s.mode,
    broker: s.mode === 'paper' ? 'paper' : s.broker,
    aiProvider: s.aiProvider,
    mimoModel: s.mimoModel,
    killSwitch: s.killSwitch,
    liveEnvEnabled: isAutoTradeLiveEnabled(),
    marketOpen: isMarketHours(),
    entryWindowActive: isEntryWindow(undefined, s.entryStartMin, effectiveEntryEndMin),
    entryWindowOpensAt: istMinuteLabel(s.entryStartMin),
    entryWindowClosesAt: istMinuteLabel(effectiveEntryEndMin),
    squareOffAt: istMinuteLabel(s.squareOffMin),
    nowIST: nowISTClock(),
    entriesToday,
    maxTradesPerDay: s.maxTradesPerDay,
    openLots: exposure.openLots,
    maxOpenLots: s.maxOpenLots,
    deployedRupees: exposure.deployedRupees,
    maxCapitalRupees: s.maxCapitalRupees,
    optionStopPct: s.optionStopPct,
    maxRiskPerLotRupees: s.maxRiskPerLotRupees,
    dailyRealizedPnlRupees: pnl,
    dailyLossHaltRupees: s.dailyLossHaltRupees,
    profitTargetMode: s.profitTargetMode,
    profitTargetRupees: s.profitTargetRupees,
    pendingApprovals: pending.length,
    brokerFundsAvailable,
    brokerFundsCheckedAtPlacement: true,
  };
}

/**
 * Decide whether this pass can expose entry tools/context using pass-wide
 * deterministic gates. Quote, spread, slippage and per-contract affordability
 * stay deferred to check_order because they require a selected contract.
 */
export async function buildEntryConsideration(
  rt: ToolRuntime,
  accountState: AccountState
): Promise<EntryConsideration> {
  const suggestions = tfSelectedSuggestions(rt.scan);
  const [latch, exchangeSessionVerified, staleEntryProtectionEnabled] = await Promise.all([
    getRiskLatch(),
    isVerifiedTradingDay(rt.date),
    getToggle('BLOCK_STALE_AUTO_ENTRY', BLOCK_STALE_AUTO_ENTRY),
  ]);

  let freshCandidateAvailable = suggestions.length > 0;
  if (staleEntryProtectionEnabled && suggestions.length > 0) {
    const requiredBucketTs = requiredCompletedBucket(Date.now());
    const freshness = await Promise.all(
      suggestions.map(async (suggestion) => {
        const status = await getEqBucketStatus(suggestion.symbol, rt.date, requiredBucketTs);
        return evaluateFreshness(status, requiredBucketTs).fresh;
      })
    );
    freshCandidateAvailable = freshness.some(Boolean);
  }

  return evaluateEntryConsideration({
    accountState,
    hasEntryCandidate: suggestions.length > 0,
    exchangeSessionVerified,
    riskLatchReasons: latch.blocked ? latch.reasons.map((reason) => `${reason.key} (${reason.detail})`) : [],
    staleEntryProtectionEnabled,
    freshCandidateAvailable,
  });
}

export interface PositionMarketSeed {
  optionQuotes?: ReadonlyMap<string, OptionQuote>;
  attemptedOptionIds?: ReadonlySet<string>;
  spotBySymbol?: ReadonlyMap<string, number | null>;
}

/**
 * Every open position with one batched option quote. A guard snapshot can seed
 * this function so the first AI message reuses prices already fetched seconds
 * earlier instead of issuing another Dhan call.
 */
export async function buildOpenPositionsContext(
  rt: ToolRuntime,
  seed: PositionMarketSeed = {}
): Promise<DecisionOpenPosition[]> {
  const open = await getOpenTrades();
  const quotes = new Map(seed.optionQuotes ?? []);
  const missingIds = open
    .map((trade) => trade.optSecurityId)
    .filter((id) => {
      const normalized = String(Number(id));
      return !quotes.has(normalized) && !seed.attemptedOptionIds?.has(normalized);
    });
  for (const [id, quote] of await fetchOptionQuotes(missingIds)) quotes.set(id, quote);

  return Promise.all(
    open.map(async (trade) => {
      const quote = quotes.get(String(Number(trade.optSecurityId))) ?? null;
      const spot = seed.spotBySymbol?.has(trade.symbol)
        ? (seed.spotBySymbol.get(trade.symbol) ?? null)
        : await latestSpot(trade.symbol, rt.date);
      return {
        tradeId: trade.id,
        symbol: trade.symbol,
        direction: trade.direction,
        // How it got in — judge the thesis by THIS (a zone entry fails only on a close beyond its far edge).
        ...entryKindFields(trade),
        contract: `${trade.strike}${trade.optionType}`,
        strike: trade.strike,
        optionType: trade.optionType,
        expiryDate: trade.expiryDate,
        lotSize: trade.lotSize,
        lots: trade.lots,
        entrySpot: trade.entrySpot,
        slSpot: trade.slSpot,
        targetSpot: trade.targetSpot,
        entryFillPremium: trade.entryFillPremium,
        slPremium: trade.slPremium,
        targetPremium: trade.targetPremium > 1_000_000 ? null : trade.targetPremium,
        targetPremiumRead: trade.targetPremium > 1_000_000 ? 'off (uncapped — no cash target; trailing stop governs)' : `₹${trade.targetPremium}`, 
        livePremium: quote?.ltp ?? null,
        liveBid: quote?.bid ?? null,
        liveAsk: quote?.ask ?? null,
        liveSpreadPct: quote?.spreadPct ?? null,
        quoteFreshThisPass: quote != null,
        liveSpot: spot,
        spotPointsFromEntry: spot != null ? Math.round((spot - trade.entrySpot) * 100) / 100 : null,
        openedAt: trade.openedAt,
        // Finished value for the model: the raw field is UTC ISO, and a model converting it itself told the
        // operator "opened 09:40 IST" for a 10:10 IST fill (2026-10-30). Quote THIS one.
        openedAtIST: trade.openedAt
          ? new Date(trade.openedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })
          : null,
        entryReason: trade.aiReasonEntry,
      };
    })
  );
}

/** Assemble the gate input for one pick, with a FRESH premium quote (the
 *  slippage guard compares it to the scanner's quote from this cycle). */
async function buildGateInput(
  rt: ToolRuntime,
  pick: TradeSuggestion
): Promise<{ input: EntryGateInput; freshPremium: number | null }> {
  const scanPremium = pick.option?.premium?.ltp ?? null;
  const [state, fresh, liveSpot, tradedToday, entryCutoffMin, latch, sessionVerified, blockStaleAutoEntry] =
    await Promise.all([
      buildAccountState(rt, { includeBrokerFunds: true }),
      pick.option ? fetchOptionQuote(pick.option.optSecurityId) : null,
      // Read with the ask: the per-lot risk is modelled from the two together.
      fetchLiveSpot(pick.symbol),
      symbolTradedToday(rt.date, pick.symbol),
      getNumberSetting('COMMENTARY_ENTRY_CUTOFF_MIN', COMMENTARY_ENTRY_CUTOFF_MIN_DEFAULT),
      getRiskLatch(),
      isVerifiedTradingDay(rt.date),
      getToggle('BLOCK_STALE_AUTO_ENTRY', BLOCK_STALE_AUTO_ENTRY),
    ]);
  // Freshness is read LAST, after the slower gate inputs above, so it reflects
  // the closest possible moment to placement (plan §26, PR#10 review). Prove the
  // REQUIRED completed bucket was FINALIZED (fetched after it closed), not merely
  // present — a still-forming bucket has an earlier write time and reads stale.
  const requiredBucketTs = requiredCompletedBucket(Date.now());
  const bucketStatus = await getEqBucketStatus(pick.symbol, rt.date, requiredBucketTs);
  const freshness = evaluateFreshness(bucketStatus, requiredBucketTs);
  // How far the stock has already moved from yesterday's close the trade's way, at the LIVE spot — the
  // MAX_MOVE_FROM_PREV_CLOSE_PCT no-entry gate. Null (no official close / no spot) fails the gate closed.
  const optType = pick.option?.optionType ?? null;
  const moved = optType != null ? await measureEntryStretch(pick.symbol, rt.date, liveSpot, optType) : null;
  const freshPremium = fresh?.ltp ?? null;
  const askPrice = fresh?.ask ?? null;
  const slippagePct =
    scanPremium != null && scanPremium > 0 && freshPremium != null
      ? ((freshPremium - scanPremium) / scanPremium) * 100
      : null;
  const lotSize = pick.option?.lotSize ?? 0;
  // Capital + broker-funds are sized off the ASK, the price a market BUY
  // actually lifts — same basis the per-lot risk ceiling already uses. Pricing
  // them off the ltp/mid mark (as they used to) understated the cash committed
  // and could permit an order whose executable cost pushes deployed premium over
  // the budget (PR#18 review). The mark stays the basis of the slippage-vs-scan
  // DRIFT check above, which must compare like-for-like (mark to mark), not fold
  // the spread into the drift. Falls back to the mark only when no ask is quoted
  // — in which case the risk ceiling below fails the entry closed anyway.
  const entryCostBasis = askPrice ?? freshPremium;
  return {
    input: {
      settings: rt.settings,
      tradeDate: rt.date,
      expiryDate: pick.option?.expiryDate ?? null,
      liveEnvEnabled: state.liveEnvEnabled,
      marketOpen: state.marketOpen,
      sessionVerified,
      riskLatchReasons: latch.blocked ? latch.reasons.map((r) => `${r.key} (${r.detail})`) : [],
      minuteIST: minuteOfDayIST(),
      entryCutoffMin,
      entriesToday: state.entriesToday,
      openLots: state.openLots,
      deployedRupees: state.deployedRupees,
      dailyRealizedPnl: state.dailyRealizedPnlRupees,
      openStopRiskRupees: openStopRiskRupees(await getOpenTrades()),
      symbolTradedToday: tradedToday,
      lots: 1,
      perLotCost: entryCostBasis != null && lotSize > 0 ? Math.round(entryCostBasis * lotSize * 100) / 100 : null,
      lotSize: lotSize > 0 ? lotSize : null,
      // Risk is priced off the ASK — a market BUY lifts the offer, so that is
      // the entry price we actually pay (PR#18 review).
      askPrice,
      askQty: fresh?.askQty ?? null,
      spot: liveSpot,
      slSpot: pick.plan.slSpot,
      strike: pick.option?.strike ?? null,
      optionType: pick.option?.optionType ?? null,
      nowMs: Date.now(),
      slippagePct,
      spreadPct: fresh?.spreadPct ?? null,
      hasSlSpot: pick.plan.slSpot != null,
      brokerFundsAvailable: state.brokerFundsAvailable,
      blockStaleAutoEntry,
      candleLatestBucketTs: freshness.latestBucketTs,
      candleRequiredBucketTs: freshness.requiredBucketTs,
      candleFresh: freshness.fresh,
      fromPrevClosePct: moved?.fromPrevClosePct ?? null,
      // The PROVEN kind (the same check that decides what is stored on the trade) — only a proven
      // order-block entry is exempt from the already-moved rule.
      entryKind: optType != null ? entryProvenanceForPick(pick, optType).entryKind : null,
    },
    freshPremium,
  };
}

/** Pick's sector rank by OI-spurt activity among this scan's sectors (SHADOW,
 *  proposal-time). Stored in the insert so it costs no extra round-trip before
 *  placement. Returns nulls when the scan carried no sector flow. */
function sectorRankForPick(rt: ToolRuntime, pick: TradeSuggestion): { rank: number | null; count: number | null } {
  const flow = rt.scan?.sectorFlow;
  if (!flow || flow.length === 0) return { rank: null, count: null };
  const ranked = rankSectorsByActivity(flow).get(pick.sector);
  return { rank: ranked?.rank ?? null, count: ranked?.total ?? flow.length };
}

/** Run one tool by name. Returns the data plus an audit trace entry. */
export async function executeAutoTradeTool(
  rt: ToolRuntime,
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  try {
    if (name === 'get_scan_picks') {
      const result = buildScanContext(rt.scan);
      const picks = tfSelectedSuggestions(rt.scan).length;
      return {
        result,
        trace: {
          name,
          args,
          ok: true,
          summary: rt.scan ? `${picks} pick(s) from ${rt.scan.scanned} scanned` : 'no scan this cycle',
        },
      };
    }

    if (name === 'get_tf_race') {
      // Read TradeFinder's board straight from the store rather than reusing
      // rt.scan.tfContext: on a management-only pass there may be no scan at
      // all, and an exit decision should still be able to see their board.
      // Fails SOFT — no TF data must never break a decision pass.
      let snapshot: TfSnapshot | null = null;
      let race: TfRaceResult | null = null;
      try {
        snapshot = await getTfSnapshot(rt.date);
        race = await getTfRaceForWindow(rt.date);
      } catch (error) {
        console.warn(`[auto-trade] TradeFinder board unavailable: ${(error as Error).message}`);
      }
      const result = {
        available: snapshot?.available ?? false,
        capturedAt: snapshot?.capturedAt ?? null,
        ageMinutes: snapshot?.ageMinutes ?? null,
        total: snapshot?.total ?? 0,
        note:
          snapshot?.available !== true
            ? 'No TradeFinder capture today — this is MISSING evidence, not a rejection of any pick.'
            : race?.hasRace !== true
              ? 'Board available, but fewer than two captures landed inside 09:45–11:00, so no climb trajectory can be computed.'
              : null,
        board: snapshot?.available
          ? [...snapshot.bySymbol.entries()]
              .sort((a, b) => a[1].rank - b[1].rank)
              .slice(0, 20)
              .map(([symbol, row]) => ({ symbol, rank: row.rank, rFactor: row.rFactor, pctChange: row.pctChange }))
          : [],
        hasRace: race?.hasRace ?? false,
        climbers:
          race?.runners.map((runner) => ({
            symbol: runner.symbol,
            rankNow: runner.rankNow,
            climbedSpots: runner.deltaSinceWindowStart,
            rFactorNow: runner.rFactorNow,
          })) ?? [],
        newEntrants:
          race?.newEntrants.map((runner) => ({
            symbol: runner.symbol,
            rankNow: runner.rankNow,
            rFactorNow: runner.rFactorNow,
          })) ?? [],
      };
      return {
        result,
        trace: {
          name,
          args,
          ok: true,
          summary: result.available
            ? `TF board ${result.total} names, ${result.ageMinutes ?? '?'} min old · ${result.hasRace ? `${result.climbers.length} climbing` : 'no race yet'}`
            : 'no TradeFinder data today',
        },
      };
    }

    if (name === 'check_market_sideways') {
      // Read-only and AI-chosen (operator 2026-10-29): the AI decides when to look; nothing blocks on it.
      const regime = await loadMarketSideways(rt.date, minuteOfDayIST());
      return {
        result: regime,
        trace: { name, args, ok: true, summary: regime.reason },
      };
    }

    if (name === 'get_account_state') {
      const state = await buildAccountState(rt);
      return {
        result: state,
        trace: {
          name,
          args,
          ok: true,
          summary: `mode ${state.mode} · entries ${state.entriesToday}/${state.maxTradesPerDay} · lots ${state.openLots}/${state.maxOpenLots} · deployed ₹${state.deployedRupees}`,
        },
      };
    }

    if (name === 'get_quote') {
      const symbol = String(args.symbol ?? '').toUpperCase();
      const pick = findPick(rt, symbol);
      const open = (await getOpenTrades()).find((t) => t.symbol === symbol);
      const optSecurityId = open?.optSecurityId ?? pick?.option?.optSecurityId ?? null;
      const premium = optSecurityId ? await fetchOptionQuote(optSecurityId) : null;
      const spot = await latestSpot(symbol, rt.date);
      const result = {
        symbol,
        premium,
        spot,
        contract: open
          ? `${open.strike}${open.optionType}`
          : pick?.option
            ? `${pick.option.strike}${pick.option.optionType}`
            : null,
      };
      return {
        result,
        trace: {
          name,
          args,
          ok: premium != null || spot != null,
          summary: `${symbol}: premium ${premium?.ltp ?? '—'}, spot ${spot ?? '—'}`,
        },
      };
    }

    if (name === 'check_order') {
      const symbol = String(args.symbol ?? '').toUpperCase();
      const pick = findPick(rt, symbol);
      if (!pick) {
        const result = {
          allow: false,
          reasons: [`${symbol} is not in this cycle's scanner picks — only scanner picks are tradeable`],
        };
        return {
          result,
          trace: {
            name,
            args,
            ok: false,
            summary: `${symbol}: not a scanner pick`,
          },
        };
      }
      const { input } = await buildGateInput(rt, pick);
      const verdict = checkEntryGates(input);
      // AT-006: an ALLOW arms placement for THIS symbol for a short window —
      // place_entry_order refuses without it (and re-runs every gate anyway).
      if (verdict.allow) rt.pass.checkedAllowAt.set(symbol, Date.now());
      return {
        result: verdict,
        trace: {
          name,
          args,
          ok: verdict.allow,
          summary: `${symbol}: ${verdict.allow ? 'ALLOW' : `REJECT (${verdict.reasons.length} gate(s))`}`,
        },
      };
    }

    if (name === 'place_entry_order') {
      const requestedSymbol = String(args.symbol ?? '').toUpperCase();
      // AT-006 (code-enforced pass policy, was prompt-only):
      //   1. ONE place_entry_order call per engine pass — a second call is
      //      refused before any DB/broker work, whatever the account caps say.
      //   2. Placement requires a check_order ALLOW for the SAME symbol within
      //      CHECK_ORDER_TTL_MS. This is workflow enforcement; the gates below
      //      re-validate everything regardless (that is the actual safety).
      if (rt.pass.entryAttempted) {
        return {
          result: { placed: false, reasons: ['one entry attempt is allowed per engine pass — already used this pass'] },
          trace: { name, args, ok: false, summary: `${requestedSymbol}: second entry call in one pass refused` },
        };
      }
      const allowedAt = rt.pass.checkedAllowAt.get(requestedSymbol);
      if (allowedAt == null || Date.now() - allowedAt > CHECK_ORDER_TTL_MS) {
        return {
          result: {
            placed: false,
            reasons: [
              `a check_order ALLOW for ${requestedSymbol} within the last ${Math.round(CHECK_ORDER_TTL_MS / 60_000)} minute(s) is required immediately before placement — call check_order first`,
            ],
          },
          trace: { name, args, ok: false, summary: `${requestedSymbol}: no recent check_order ALLOW` },
        };
      }
      rt.pass.entryAttempted = true;
      // The pass captured settings at its start — an operator flipping the kill
      // switch (or turning the mode off) while the AI is mid-loop must stop THIS
      // order, not just the next pass. Re-read the live settings and let the
      // gates (which check killSwitch + mode) see the fresh truth.
      try {
        rt.settings = await getAutoTradeSettings();
      } catch {
        // settings unreadable → keep the pass snapshot (gates still enforce it)
      }
      if (rt.settings.killSwitch || rt.settings.mode === 'off') {
        const why = rt.settings.killSwitch ? 'kill switch is ON' : 'auto-trade mode is OFF';
        return {
          result: { placed: false, reasons: [`${why} — order refused`] },
          trace: { name, args, ok: false, summary: `entry refused: ${why} (re-checked mid-pass)` },
        };
      }
      const symbol = String(args.symbol ?? '').toUpperCase();
      // Structured self-check (2026-12-22): malformed entry decisions are
      // rejected in code. Confidence/invalidation/why-not-chase are appended
      // to the stored reason for calibration (predicted vs outcome).
      const selfCheck = validatePickSelfCheck(args);
      if (!selfCheck.ok) {
        return {
          result: { placed: false, reasons: selfCheck.reasons },
          trace: { name, args, ok: false, summary: `${symbol}: self-check rejected (${selfCheck.reasons[0]})` },
        };
      }
      const reason = `${String(args.reason ?? '').slice(0, 300)} [conf ${selfCheck.check.confidence}% | invalid: ${selfCheck.check.invalidation.slice(0, 120)} | not-chase: ${selfCheck.check.whyNotChase.slice(0, 120)}]`.slice(0, 500);
      const pick = findPick(rt, symbol);
      if (!pick) {
        const result = {
          placed: false,
          reasons: [`${symbol} is not in this cycle's scanner picks`],
        };
        return {
          result,
          trace: {
            name,
            args,
            ok: false,
            summary: `${symbol}: not a scanner pick`,
          },
        };
      }
      if (!pick.option?.premium || pick.plan.slSpot == null) {
        const result = {
          placed: false,
          reasons: [`${symbol} is not eligible (missing contract, premium, or stop)`],
        };
        return {
          result,
          trace: {
            name,
            args,
            ok: false,
            summary: `${symbol}: ineligible pick`,
          },
        };
      }
      const { input, freshPremium } = await buildGateInput(rt, pick);
      const verdict = checkEntryGates(input);
      if (!verdict.allow) {
        return {
          result: { placed: false, reasons: verdict.reasons },
          trace: {
            name,
            args,
            ok: false,
            summary: `${symbol}: gates rejected (${verdict.reasons[0]})`,
          },
        };
      }
      const entryPremium = freshPremium ?? pick.option.premium.ltp;
      const lots = 1;
      // The premium stop is a BACKSTOP behind the chart stop: never tighter than
      // the operator's optionStopPct, otherwise 1.5× the drop modelled at the
      // chart stop, so it does not fire before the chart stop does. The gate
      // allowed only with a modelled risk, so chartStopRisk is present here.
      const backstopPct = backstopStopPct(rt.settings.optionStopPct, verdict.chartStopRisk?.dropPct ?? 0);
      const configuredBackstops = backstopsFromFill(
        entryPremium,
        pick.option.lotSize,
        lots,
        targetRupeesForPosition(rt.settings, lots),
        backstopPct
      );
      const status = rt.settings.mode === 'approval' ? 'pending_approval' : 'placing';
      // Proposal-time SHADOW context (in-memory only): the pick's sector rank.
      // The fill-time metrics (spot/progress/re-anchor/MFE-MAE) are captured
      // later at fill confirmation (execution.ts applyEntryFill), off the
      // pre-submission path.
      const { rank: entrySectorRank, count: entrySectorCount } = sectorRankForPick(rt, pick);
      // Recorded at entry (lib/tf-live/stretch.ts) so option P&L can be read by how
      // stretched the stock was. The GATE is the selector's check ⑥; this
      // measurement never blocks — a failure here stores nulls.
      const stretch = await measureEntryStretch(pick.symbol, rt.date, pick.plan.entrySpot, pick.option.optionType);
      // How the pick qualified (breakout / retest / order-block) + its zone, so position management can judge
      // the trade by the right thesis. Stored only when the pick proves it; otherwise NULL (unknown), never a
      // guess — and never a reason to refuse the order.
      const provenance = entryProvenanceForPick(pick, pick.option.optionType);
      if (provenance.problem) console.warn(`[AutoTrade] ${pick.symbol}: entry kind not recorded — ${provenance.problem}`);
      const tradeId = await insertTrade({
        date: rt.date,
        symbol: pick.symbol,
        direction: pick.direction,
        optionType: pick.option.optionType,
        strike: pick.option.strike,
        expiryDate: pick.option.expiryDate,
        lotSize: pick.option.lotSize,
        lots,
        optSecurityId: pick.option.optSecurityId,
        nearestListedExpiry: pick.optionResolution?.nearestListedExpiry ?? null,
        expiryRolled: pick.optionResolution?.rolled ?? null,
        expiryRollReason: pick.optionResolution?.rollReason ?? null,
        expiryCalendarDte: pick.optionResolution?.calendarDte ?? null,
        masterSyncDate: pick.optionResolution?.masterSyncDate ?? null,
        mode: rt.settings.mode,
        broker: rt.settings.mode === 'paper' ? 'paper' : rt.settings.broker,
        status,
        entrySpot: pick.plan.entrySpot,
        slSpot: pick.plan.slSpot,
        // Winners uncapped (audit 2026-12-22): with profit target off, the 2R
        // spot target must not cap either — trailing stop governs exits.
        targetSpot: rt.settings.profitTargetMode === 'off' ? null : pick.plan.targetSpot,
        entryPremium,
        slPremium: configuredBackstops.slPremium,
        targetPremium: configuredBackstops.targetPremium,
        // Snapshot the risk policy the gate just enforced, so the post-fill
        // breach check and the exposure reservation measure against what actually
        // approved THIS order — the per-lot ceiling and the executable ask — not
        // a since-changed setting or the cheaper ltp/mid mark (PR#18 review).
        approvedMaxRiskPerLotRupees: rt.settings.maxRiskPerLotRupees ?? MAX_RISK_PER_LOT_FALLBACK,
        approvedEntryAskPremium: input.askPrice ?? null,
        approvedStopValuePremium: verdict.chartStopRisk?.premiumAtStop ?? null,
        // Enforce the capital cap ATOMICALLY at insert (not only in the gate
        // pre-check): the row is created only if this ask-based reservation still
        // fits alongside every other risk-bearing row — race-proof against a
        // concurrent human approval (PR#18 re-review).
        maxCapitalRupees: rt.settings.maxCapitalRupees,
        aiReasonEntry: reason,
        entrySectorRank,
        entrySectorCount,
        entryRangeUsedAdr: stretch?.rangeUsed ?? null,
        entryFirstCandleAdr: stretch?.firstCandle ?? null,
        entryFromPrevClosePct: stretch?.fromPrevClosePct ?? null,
        entryFromPrevCloseAdr: stretch?.fromPrevCloseAdr ?? null,
        entryKind: provenance.entryKind,
        entryZone: provenance.entryZone,
      });
      if (tradeId == null) {
        const result = {
          placed: false,
          reasons: [
            `${symbol} was not opened: it was already claimed/attempted today, or opening it now would exceed the ₹${rt.settings.maxCapitalRupees.toLocaleString('en-IN')} capital cap once concurrent reservations are counted`,
          ],
        };
        return {
          result,
          trace: {
            name,
            args,
            ok: false,
            summary: `${symbol}: concurrent or prior trade claim blocked`,
          },
        };
      }
      if (rt.settings.mode === 'approval') {
        // Push approval alert with Approve/Reject buttons to Telegram
        alerts.approvalRequested(
          tradeId,
          pick.symbol,
          pick.option.optionType,
          pick.option.strike,
          entryPremium,
          reason
        );
        const result = {
          placed: false,
          queued: true,
          tradeId,
          message: `queued for human approval (expires in ${rt.settings.approvalTtlMin} min) — do not place again`,
        };
        return {
          result,
          trace: {
            name,
            args,
            ok: true,
            summary: `${symbol}: queued for approval (trade ${tradeId})`,
          },
        };
      }
      const trade = await getTrade(tradeId);
      if (!trade) throw new Error(`trade ${tradeId} vanished after insert`);
      let outcome: ExecOutcome;
      try {
        outcome = await placeEntryOrder(trade, rt.settings, rt.settings.mode);
      } catch (err) {
        const message = (err as Error).message;
        // The broker may already have accepted the order. Never turn an
        // unexpected post-submit exception into a retryable local failure.
        outcome = {
          ok: true,
          state: 'unknown',
          message: `entry state uncertain after internal error; reconciliation required: ${message}`,
        };
      }
      const result = {
        placed: outcome.state === 'filled',
        pending: outcome.state === 'pending' || outcome.state === 'unknown',
        tradeId,
        message: outcome.message,
      };
      return {
        result,
        trace: {
          name,
          args,
          ok: outcome.ok,
          summary: `${symbol}: ${outcome.message}`,
        },
      };
    }

    if (name === 'get_open_positions') {
      const positions = await buildOpenPositionsContext(rt);
      return {
        result: { positions },
        trace: {
          name,
          args,
          ok: true,
          summary: `${positions.length} open position(s)`,
        },
      };
    }

    if (name === 'modify_stop') {
      const tradeId = Number(args.tradeId);
      const newSlSpot = Number(args.newSlSpot);
      const trade = await getTrade(tradeId);
      if (!trade || trade.status !== 'open') {
        const result = {
          moved: false,
          reasons: [`trade ${tradeId} is not an open position`],
        };
        return {
          result,
          trace: {
            name,
            args,
            ok: false,
            summary: `trade ${tradeId}: not open`,
          },
        };
      }
      // The noise floor is measured against the LIVE spot, so a stop can never
      // be tightened to within 0.35% of where price actually is. Fails closed
      // when the spot is unavailable — the existing (wider) stop simply stands.
      const stopMoveSpot = await latestSpot(trade.symbol, rt.date);
      const verdict = checkStopMove(trade.direction, trade.slSpot, newSlSpot, stopMoveSpot);
      if (!verdict.allow) {
        return {
          result: { moved: false, reasons: verdict.reasons },
          trace: { name, args, ok: false, summary: verdict.reasons[0] },
        };
      }
      await updateTrade(tradeId, { slSpot: newSlSpot });
      const result = {
        moved: true,
        message: `${trade.symbol} stop → ${newSlSpot}`,
      };
      return {
        result,
        trace: {
          name,
          args,
          ok: true,
          summary: `${trade.symbol} stop → ${newSlSpot}`,
        },
      };
    }

    if (name === 'exit_position') {
      const tradeId = Number(args.tradeId);
      const reason = String(args.reason ?? '').slice(0, 500);
      const trade = await getTrade(tradeId);
      if (!trade) {
        return {
          result: { exited: false, reasons: [`no trade ${tradeId}`] },
          trace: { name, args, ok: false, summary: `no trade ${tradeId}` },
        };
      }
      const outcome = await exitTrade(trade, `AI exit: ${reason}`, reason);
      return {
        result: {
          exited: outcome.state === 'filled',
          pending: outcome.state === 'pending' || outcome.state === 'unknown',
          message: outcome.message,
        },
        trace: {
          name,
          args,
          ok: outcome.ok,
          summary: `${trade.symbol}: ${outcome.message}`,
        },
      };
    }

    return {
      result: { error: `Unknown tool: ${name}` },
      trace: { name, args, ok: false, summary: `Unknown tool: ${name}` },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      result: { error: msg },
      trace: { name, args, ok: false, summary: `Error: ${msg}` },
    };
  }
}
