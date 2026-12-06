/**
 * Deterministic position guard — the code backstop that monitors every
 * confirmed open position and attempts required exits even if the AI is down.
 * Runs at the start of
 * every engine pass, BEFORE any model call, and enforces:
 *
 *   1. EOD square-off at/after the configured IST time — no position survives into the
 *      broker's forced-square-off penalty window.
 *   2. Premium stop  (slPremium: OPTION_STOP_PCT of the option's own price,
 *      re-anchored to the actual fill) and the trade's snapshotted cash-profit
 *      target. The per-lot rupee budget is NOT enforced here — an over-sized
 *      contract is refused at the entry gate instead, so this stop is free to
 *      sit outside the contract's own noise.
 *   3. Spot stop / spot target from the scanner plan (latest 5-min close in
 *      fyers_candles) — the level the AI manages; it may only ever TIGHTEN.
 *   4. Trend flip (EXIT_ON_STRUCTURE_FLIP): a completed 5-min close through the last
 *      swing against the trade after entry — the chart's BOS/CHoCH (structure-flip.ts).
 *
 * The AI can exit EARLIER than any of these (thesis broken etc.) — the guard
 * only makes sure an exit always exists. Kill switch does NOT stop the guard:
 * exits reduce risk and always stay allowed.
 */

import { alerts } from '../alerts';
import { EXIT_ON_STRUCTURE_FLIP, isPastSquareOff, istMinuteLabel, minuteOfDayIST, STRUCTURE_FLIP_READ_MS } from '../config';
import { pruneStructureFlipState, structureFlipReason } from './structure-flip';
import { exitTrade } from '../execution';
import { blindContractIds, classifyProtectedContracts, isRestTargetExecutable } from '../backstops';
import { fetchOptionQuotesWithHealth, latestSpotRead, type OptionQuote } from '../quotes';
import { getAutoTradeSettings } from '../settings';
import {
  getOpenTrades,
  getOrdersForTrade,
  insertQuoteSnapshots,
  type NewAutoQuoteSnapshot,
  updateShadowExcursion,
  updateTrade,
} from '../store';
import type { AutoOrder, AutoTrade } from '../types';
import { getAdapterById } from '../brokers';
import { EXIT_FAILURE_ESCALATE, exitRetryWaitMs, shouldAlertOnExitFailure } from './exit-backoff';
import { activateRiskLatch, clearRiskLatchReason } from './latch';
import { TRAIL_R } from '@/lib/trade-suggest/config';
import { isTighterStop, trailedSpotStop } from './trailing-stop';
import { getFyersCandles, fyersBucketFor } from '@/lib/fyers/candle-store';
import { barsAfterEntryBucket, excursionR } from '../quant/reanchor';

const TAG = '[PositionGuard]';

// ── Guard health (AT-005): a quote failure while positions are open is guard
// BLINDNESS, never silence. Consecutive failures escalate: warn → critical
// alert → risk latch (blocks new entries; exits are never blocked). The latch
// reason auto-clears the moment quotes return.
const GUARD_BLIND_ALERT_AFTER = 3;
const GUARD_BLIND_LATCH_AFTER = 6;
const GUARD_BLIND_LATCH_KEY = 'guard-blind';

export interface GuardHealth {
  consecutiveQuoteFailures: number;
  lastQuoteOkAt: string | null;
  lastQuoteError: string | null;
  status: 'healthy' | 'degraded' | 'blind';
}

const healthHost = globalThis as unknown as { __positionGuardHealth?: GuardHealth };

function getHealth(): GuardHealth {
  healthHost.__positionGuardHealth ??= {
    consecutiveQuoteFailures: 0,
    lastQuoteOkAt: null,
    lastQuoteError: null,
    status: 'healthy',
  };
  return healthHost.__positionGuardHealth;
}

/** Snapshot for ops/status endpoints. */
export function getGuardHealth(): GuardHealth {
  return { ...getHealth() };
}

async function recordQuoteHealth(sourceOk: boolean, error: string | null, openPositions: number): Promise<string[]> {
  const health = getHealth();
  const notes: string[] = [];
  if (sourceOk) {
    const wasBlind = health.consecutiveQuoteFailures >= GUARD_BLIND_ALERT_AFTER;
    health.consecutiveQuoteFailures = 0;
    health.lastQuoteOkAt = new Date().toISOString();
    health.lastQuoteError = null;
    health.status = 'healthy';
    if (wasBlind) {
      notes.push('option quotes recovered — guard sight restored');
      await clearRiskLatchReason(GUARD_BLIND_LATCH_KEY);
    }
    return notes;
  }
  health.consecutiveQuoteFailures += 1;
  health.lastQuoteError = error;
  health.status = health.consecutiveQuoteFailures >= GUARD_BLIND_ALERT_AFTER ? 'blind' : 'degraded';
  const detail = `option quote request failed ${health.consecutiveQuoteFailures}× in a row with ${openPositions} open position(s): ${error ?? 'unknown error'}`;
  notes.push(detail);
  console.error(`${TAG} ${detail}`);
  if (health.consecutiveQuoteFailures === GUARD_BLIND_ALERT_AFTER) alerts.guardBlind(detail);
  if (health.consecutiveQuoteFailures === GUARD_BLIND_LATCH_AFTER) {
    await activateRiskLatch(GUARD_BLIND_LATCH_KEY, `${detail} — premium stops unprotected; spot checks continue`);
  }
  return notes;
}

function spotExitReason(trade: AutoTrade, spot: number): string | null {
  const bullish = trade.direction === 'bullish';
  if (trade.slSpot != null && (bullish ? spot <= trade.slSpot : spot >= trade.slSpot)) {
    return `spot stop hit (spot ${spot} vs SL ${trade.slSpot})`;
  }
  if (trade.targetSpot != null && (bullish ? spot >= trade.targetSpot : spot <= trade.targetSpot)) {
    return `spot target hit (spot ${spot} vs target ${trade.targetSpot})`;
  }
  return null;
}

/**
 * In-memory exit-attempt tally, per trade id.
 *
 * Covers the exitTrade paths that REFUSE before an order row exists (stale
 * date, unexpected short, excess position at the venue) — those write nothing
 * to auto_orders, so the durable order-derived count cannot see them.
 *
 * HMR-hosted for the same reason guardSampleMinute is: Turbopack re-evaluates
 * modules in dev, and a plain module-level Map would silently reset the breaker
 * for exactly the refusal class this exists to cover.
 *
 * HONEST LIMIT: it does not survive a process restart, so a restart resets
 * those refusals to "retry immediately". That is exactly today's behaviour, so
 * the breaker is never worse than what it replaced; it is simply durable for
 * the reject class and best-effort for the refusal class. Making refusals
 * durable would need a column on auto_trades. Cleared on a successful exit and
 * when the trade leaves the open book.
 */
const exitMemoHost = globalThis as unknown as {
  __autoTradeExitAttemptMemo?: Map<number, { fails: number; lastAt: number }>;
};
exitMemoHost.__autoTradeExitAttemptMemo ??= new Map();
const exitAttemptMemo = exitMemoHost.__autoTradeExitAttemptMemo;

/**
 * Best-effort diagnosis of a repeatedly-refused exit: is another SELL already
 * resting on this contract at the venue?
 *
 * If one is, our SELL is a SECOND claim on the same quantity, so the risk
 * engine prices it as a fresh naked short and refuses it for margin the
 * account will never have. That is the RECLTD 2026-07-27 incident, where the
 * resting order had been placed by hand in the broker's own app.
 *
 * DIAGNOSTIC ONLY. It never cancels anything — an order the operator placed is
 * the operator's to withdraw, and silently pulling it would be a nastier
 * surprise than a loud alert. It only turns "rejected for margin" into a
 * sentence naming the cause. Any failure to read the book returns null: an
 * unreadable order book is never evidence that nothing is resting there.
 */
async function describeRestingExit(trade: AutoTrade, ourSells: AutoOrder[]): Promise<string | null> {
  try {
    // Resolve the venue the TRADE opened on, exactly as exitTrade does — never
    // from current settings. After a mid-day broker switch, settings point at a
    // venue this contract never touched; and a paper trade held while the mode
    // is live would query the REAL broker's book and could name a live resting
    // order that has nothing to do with it. The paper adapter has no
    // listOpenOrders, so it returns null here cleanly.
    const adapter = getAdapterById(trade.broker);
    if (adapter.listOpenOrders == null) return null;
    const open = await adapter.listOpenOrders();
    if (open == null) return null;
    // Match the contract inside the venue's own symbol string. Both venues
    // spell contracts differently, so this stays a substring test — but every
    // test after the underlying runs on the TAIL (the part after the
    // underlying's name), never the whole string. Testing the whole string
    // makes an underlying that happens to contain "CE"/"PE" match the wrong
    // right: holding a PETRONET PE, "NSE:PETRONET25JUL350CE" contains "PE"
    // inside PETRONET itself. Same for the strike — a 25 strike would match
    // the 25 in "25JUL". (PETRONET, PERSISTENT, PEL, CESC all hit this.)
    const upper = (s: string) => s.toUpperCase();
    const sym = upper(trade.symbol);
    // JS never stringifies a trailing ".0", so String(strike) already covers
    // the plain form; the second form is the decimal-stripped spelling some
    // venues use (a 2477.5 strike as "24775").
    const strikeForms = [String(trade.strike), String(trade.strike).replace('.', '')];
    const resting = open.filter((o) => {
      if (o.side !== 'SELL') return false;
      const raw = upper(o.rawSymbol);
      // Bounded underlying match: the character after the symbol must not be
      // another symbol character, so M&M never matches M&MFIN.
      const at = raw.indexOf(sym);
      if (at < 0) return false;
      const tail = raw.slice(at + sym.length);
      if (tail !== '' && /^[A-Z&]/.test(tail)) return false;
      if (!strikeForms.some((f) => tail.includes(f))) return false;
      return tail.includes(trade.optionType);
    });
    if (resting.length === 0) return null;
    // ourSells covers THIS trade only, so an order placed by this module for a
    // DIFFERENT trade is not provably ours — say "not this trade's", which is
    // exactly what we know, rather than claiming it is foreign.
    const ourIds = new Set(ourSells.map((o) => o.brokerOrderId).filter((id): id is string => id != null));
    const unknown = resting.filter((o) => !ourIds.has(o.brokerOrderId));
    const qty = resting.reduce((sum, o) => sum + (o.qtyUnits ?? 0), 0);
    const who =
      unknown.length > 0
        ? `not from this trade's exit attempts (id ${unknown.map((o) => o.brokerOrderId).join(', ')}) — if you placed it by hand, cancel it at the broker to free the quantity`
        : "one of this trade's own earlier exit orders is still resting and holding the quantity";
    return `BLOCKED BY A RESTING SELL on the same contract at ${adapter.id} (${resting.length} order(s)${qty > 0 ? `, ${qty} units` : ''}), ${who}`;
  } catch (err) {
    console.warn(`${TAG} resting-exit diagnosis failed: ${(err as Error).message}`);
    return null;
  }
}

/** Trailing stop: once premium gains this %, move the premium SL to the entry
 * reference. A market exit can still slip below it, so this reduces risk but
 * never guarantees a scratch. */
const TRAIL_STOP_TRIGGER_PCT = 30;

/** SHADOW-only R level at which an R-based rule would protect near breakeven —
 *  the doc's alternative to the +30%-premium rule. Used for MEASUREMENT logging,
 *  it never moves a stop or exits. */
const SHADOW_R_PROTECT_AT = 1;

/**
 * SHADOW measurement (never exits, never moves a stop): track the true spot-R
 * excursion over the hold so R-based profit protection can be calibrated against
 * the live +30%-premium breakeven rule. The doc's finding — a +30% premium move
 * is an inconsistent proxy for spot-R — means a trade can reach a real R-gain
 * and give it back before the premium rule ever arms (COLPAL 2026-07-20: peaked
 * ~+0.8R, premium never near +30%, gave it all back to the cash stop).
 *
 * Correctness (AT-review 2026-07-20, round 2):
 *  - baseline is entryObservedSpot (the underlying WHEN the fill confirmed) and
 *    the denominator is entryObservedRiskPoints (|observed − stop|) — so a
 *    pre-entry run-up is NOT booked as post-entry profit, and a later stop move
 *    can't retroactively inflate a past R. Null observed → nothing recorded
 *    (a stale fill has no honest post-entry baseline);
 *  - MFE/MAE come from candle HIGH/LOW, but the ENTRY 5-min candle is EXCLUDED
 *    (barsAfterEntryBucket): with only 5-min OHLC its extreme may have printed
 *    before the fill, so counting it would fabricate excursion;
 *  - runs after the protective exit checks (never delays a stop) — candles
 *    persist after an exit, so the final excursion is still captured.
 */
async function recordShadowExcursion(trade: AutoTrade, date: string, actions: string[]): Promise<void> {
  try {
    const observedSpot = trade.entryObservedSpot;
    const observedRisk = trade.entryObservedRiskPoints;
    if (observedSpot == null || observedRisk == null || !(observedRisk > 0) || trade.openedAt == null) return;
    const bars = await getFyersCandles(trade.symbol, date, 'EQ');
    const entryBucket = fyersBucketFor(new Date(trade.openedAt).getTime());
    const sinceEntry = barsAfterEntryBucket(bars, entryBucket);
    const { mfeR, maeR } = excursionR(trade.direction, observedSpot, observedRisk, sinceEntry);
    if (mfeR == null && maeR == null) return;
    const prevMfe = trade.shadowMfeR;
    await updateShadowExcursion(trade.id, mfeR, maeR);
    // Transition note: first crossing of the R-protect level while the LIVE
    // premium breakeven (needs +30% premium) has not armed — the giveback window.
    const beArmed = trade.entryFillPremium != null && trade.slPremium >= trade.entryFillPremium;
    if (mfeR != null && mfeR >= SHADOW_R_PROTECT_AT && (prevMfe == null || prevMfe < SHADOW_R_PROTECT_AT) && !beArmed) {
      const line = `${trade.symbol}: [shadow] reached +${mfeR}R (candle high since entry) but premium breakeven not armed (live rule needs +30% premium) — an R-based rule would protect near breakeven here`;
      actions.push(line);
      console.log(`${TAG} ${line}`);
    }
  } catch (err) {
    console.warn(`${TAG} shadow excursion failed for ${trade.symbol}: ${(err as Error).message}`);
  }
}

/**
 * Ratchet the spot stop up behind a winning trade (TRAIL_R), replacing the old
 * fixed 1:2 target as the way a winner is closed.
 *
 * The favourable extreme comes from candle HIGH/LOW EXCLUDING the entry bar —
 * the same `barsAfterEntryBucket` rule the shadow excursion uses, and for the
 * same reason: with 5-min OHLC the entry candle's extreme may have printed
 * before the fill, so counting it would trail against profit that was never
 * available to this trade.
 *
 * Anchored on `entryObservedSpot`/`entryObservedRiskPoints` (the observed fill
 * and its measured risk), NOT the planned levels, so the trail measures what
 * this position actually did.
 *
 * Best-effort: any failure leaves the existing stop untouched. A trailing stop
 * that cannot be computed must never widen or clear the stop already in force.
 */
async function advanceTrailingStop(trade: AutoTrade, date: string, actions: string[]): Promise<void> {
  if (TRAIL_R == null) return;
  try {
    const observedSpot = trade.entryObservedSpot;
    const observedRisk = trade.entryObservedRiskPoints;
    if (observedSpot == null || observedRisk == null || !(observedRisk > 0)) return;
    if (trade.slSpot == null || trade.openedAt == null) return;

    const bars = await getFyersCandles(trade.symbol, date, 'EQ');
    const sinceEntry = barsAfterEntryBucket(bars, fyersBucketFor(new Date(trade.openedAt).getTime()));
    if (sinceEntry.length === 0) return;
    const bullish = trade.direction === 'bullish';
    const extreme = bullish
      ? Math.max(...sinceEntry.map((b) => b.high))
      : Math.min(...sinceEntry.map((b) => b.low));

    const next = trailedSpotStop({
      direction: trade.direction,
      entrySpot: observedSpot,
      currentStop: trade.slSpot,
      riskPoints: observedRisk,
      favourableExtreme: extreme,
      trailR: TRAIL_R,
    });
    if (!isTighterStop(trade.direction, trade.slSpot, next)) return;

    const rounded = Math.round(next * 100) / 100;
    if (!isTighterStop(trade.direction, trade.slSpot, rounded)) return; // rounding erased the move
    await updateTrade(trade.id, { slSpot: rounded });
    const mfeR = Math.round(((bullish ? extreme - observedSpot : observedSpot - extreme) / observedRisk) * 100) / 100;
    const line = `${trade.symbol}: trailing stop ${trade.slSpot} -> ${rounded} (best +${mfeR}R since entry, giving back ${TRAIL_R}R)`;
    trade.slSpot = rounded; // so this pass's exit check reads the level just written
    actions.push(line);
    console.log(`${TAG} ${line}`);
  } catch (err) {
    console.warn(`${TAG} trailing stop failed for ${trade.symbol}: ${(err as Error).message}`);
  }
}

interface PositionGuardCoreResult {
  actions: string[];
  optionQuotes: ReadonlyMap<string, OptionQuote>;
  attemptedOptionIds: ReadonlySet<string>;
  spotBySymbol: ReadonlyMap<string, number | null>;
}

export interface PositionGuardResult extends PositionGuardCoreResult {
  /** True when this caller joined a guard run that another caller started. */
  coalesced: boolean;
}

const guardHost = globalThis as unknown as {
  __positionGuardInFlight?: Promise<PositionGuardCoreResult>;
  /** tradeId → last minute bucket a ROUTINE quote snapshot was stored for. */
  __guardSampleMinute?: Map<number, number>;
};
guardHost.__guardSampleMinute ??= new Map<number, number>();
const guardSampleMinute = guardHost.__guardSampleMinute;

/** Check every open trade against the hard exit rules; exit what must exit.
 *  Returns a human-readable action list for the audit log. */
async function runPositionGuardCore(date: string): Promise<PositionGuardCoreResult> {
  const open = await getOpenTrades();
  if (open.length === 0) {
    return {
      actions: [],
      optionQuotes: new Map(),
      attemptedOptionIds: new Set(),
      spotBySymbol: new Map(),
    };
  }
  const actions: string[] = [];
  // Square-off time from settings (clamped ≤ 15:20; getAutoTradeSettings fails
  // safe to the 15:12 default on a DB hiccup).
  const { squareOffMin } = await getAutoTradeSettings();
  const squareOff = isPastSquareOff(minuteOfDayIST(), squareOffMin);
  const attemptedOptionIds = new Set(
    open
      .filter((trade) => trade.entryFillPremium != null)
      .map((trade) => Number(trade.optSecurityId))
      .filter((id) => Number.isFinite(id) && id > 0)
      .map(String)
  );
  // What this pass is actually responsible for protecting. `unquotable` holds
  // CURRENT filled trades whose security id cannot be quoted at all — they used
  // to vanish from every id set and so were never reported blind, even though
  // their stop and target were skipped just the same.
  const { protectedTrades, quotableIds, unquotable } = classifyProtectedContracts(open, date);
  const protectedOptionIds = new Set(quotableIds);
  let optionQuotes: ReadonlyMap<string, OptionQuote> = new Map<string, OptionQuote>();
  let quoteCapturedAt: string | null = null;
  if (!squareOff && attemptedOptionIds.size > 0) {
    const batch = await fetchOptionQuotesWithHealth([...attemptedOptionIds]);
    optionQuotes = batch.quotes;
    quoteCapturedAt = new Date().toISOString();
    // A failed batch is BLINDNESS, not silence: warn → critical alert → latch.
    //
    // AT-REVIEW 2026-07-23: a SUCCESSFUL request that returns no usable quote
    // for a contract we hold is equally blind. `sourceOk` only reports the HTTP
    // call, so on its own it would reset the guard to "healthy" while that
    // position's premium stop AND target were both silently skipped below
    // (the `if (quote)` branch never runs). The FYERS stream does not cover
    // this: it carries the fast TARGET path only, never the stop. Health is
    // therefore keyed to the contracts we must protect, not to the transport.
    const blindIds = blindContractIds([...protectedOptionIds], new Set(optionQuotes.keys()));
    // Health describes the CURRENT book only. With nothing to protect there is
    // nothing to be blind about: recording a transport failure against a
    // ghost-only book would march the guard toward the `guard-blind` latch and
    // block new entries with no live position at risk (PR#16 re-review).
    if (protectedTrades.length > 0) {
      const label = (trade: AutoTrade) => `${trade.symbol} ${trade.strike}${trade.optionType}`;
      const blindSymbols = [
        ...protectedTrades.filter((trade) => blindIds.includes(String(Number(trade.optSecurityId)))).map(label),
        // Unquotable ids can never appear in blindIds — they never reached the
        // request — so they are named here or nowhere.
        ...unquotable.map((trade) => `${label(trade)} (unusable security id "${trade.optSecurityId}")`),
      ];
      const fullyPriced = batch.sourceOk && blindIds.length === 0 && unquotable.length === 0;
      actions.push(
        ...(await recordQuoteHealth(
          fullyPriced,
          fullyPriced
            ? null
            : (batch.error ??
                `no usable quote for held contract(s): ${blindSymbols.join(', ') || blindIds.join(', ')}`),
          protectedTrades.length
        ))
      );
    }
  } else if (!squareOff && protectedTrades.length > 0) {
    // Every current position has an unusable security id, so no request was
    // even possible. That is total blindness, not a quiet pass.
    actions.push(
      ...(await recordQuoteHealth(
        false,
        `no usable security id for held contract(s): ${unquotable
          .map((trade) => `${trade.symbol} ${trade.strike}${trade.optionType} ("${trade.optSecurityId}")`)
          .join(', ')}`,
        protectedTrades.length
      ))
    );
  }
  const spotBySymbol = new Map<string, number | null>();
  const quoteSnapshots: NewAutoQuoteSnapshot[] = [];
  // Drop throttle state for trades that are no longer open, so this cannot
  // accumulate across sessions in a long-lived process.
  const openIds = new Set(open.map((trade) => trade.id));
  for (const tradeId of [...guardSampleMinute.keys()]) {
    if (!openIds.has(tradeId)) guardSampleMinute.delete(tradeId);
  }
  // Same for the exit-retry tally — a closed trade can never need a backoff.
  for (const tradeId of [...exitAttemptMemo.keys()]) {
    if (!openIds.has(tradeId)) exitAttemptMemo.delete(tradeId);
  }
  pruneStructureFlipState(openIds);

  for (const trade of open) {
    try {
      // A trade is 'open' only briefly before its entry fill is confirmed
      // (reconcile / the entry poll resolves it). NEVER try to exit one with no
      // confirmed fill — there is no real position to sell, and a SELL here would
      // open a naked short at the broker. Leave it for reconcile to settle/fail.
      if (trade.entryFillPremium == null) {
        // Absence of a local fill is not proof that the broker has no position.
        // Reconciliation owns this state; never age it into a retryable failure.
        continue;
      }

      // A row from a previous session is a ghost — INTRADAY positions never
      // survive the broker's own square-off. NEVER exit it (that SELL would
      // open a naked short); reconcileOpenPositions() closes such rows.
      if (trade.date !== date) {
        const line = `${trade.symbol} ${trade.optionType}: stale open row from ${trade.date} — skipped (position reconciliation will close it)`;
        actions.push(line);
        console.warn(`${TAG} ${line}`);
        continue;
      }

      let reason: string | null = null;
      let snapshotCandidate: NewAutoQuoteSnapshot | null = null;

      if (squareOff) {
        reason = `EOD square-off (${istMinuteLabel(squareOffMin)})`;
      } else {
        // Premium backstops — the primary deterministic exit (we HOLD premium).
        const quote = optionQuotes.get(String(Number(trade.optSecurityId))) ?? null;
        if (quote) {
          // Built now (so it records the pre-trailing-stop levels this decision
          // was actually made against) but KEPT later, once `reason` is known —
          // see the retention throttle below.
          snapshotCandidate = {
            tradeId: trade.id,
            date: trade.date,
            capturedAt: quoteCapturedAt ?? new Date().toISOString(),
            source: 'guard',
            optSecurityId: trade.optSecurityId,
            ltp: quote.ltp,
            priceSource: quote.priceSource,
            bid: quote.bid,
            ask: quote.ask,
            bidQty: quote.bidQty,
            askQty: quote.askQty,
            spreadPct: quote.spreadPct,
            slPremium: trade.slPremium,
            targetPremium: trade.targetPremium,
          };
          // Executable exit side (AT-027): a long option EXITS by SELLING, so
          // the tradable price is the BID, not the last print. The stop falls
          // back to the resolved price when the book is empty (capital
          // protection beats waiting for a bid to appear); the target NEVER
          // fires on LTP alone — an unsellable "target" is not a target.
          const exitBid = quote.bid;
          const stopPx = exitBid ?? quote.ltp;
          const stopSrc = exitBid != null ? 'bid' : quote.priceSource;
          // AT-REVIEW 2026-07-23: the target must also be SIZED, not just
          // priced. A ₹120 bid for 5 units is not a ₹120 exit for 500 — the
          // market sell would take the top bid and then sweep whatever sits
          // below it, realising materially less than the configured cash
          // target. The FYERS stream already required full displayed size; the
          // REST guard did not, and it runs every 5s so it usually fired first.
          // Stops are deliberately EXEMPT: capital protection must never wait
          // for depth to appear.
          const qtyUnits = trade.lotSize * trade.lots;
          const targetPriced = exitBid != null && exitBid >= trade.targetPremium;
          const targetSized = isRestTargetExecutable({
            bid: exitBid,
            bidQty: quote.bidQty,
            targetPremium: trade.targetPremium,
            qtyUnits,
          });
          if (stopPx <= trade.slPremium) {
            reason = `premium stop hit (${stopSrc} ₹${stopPx} ≤ ₹${trade.slPremium})`;
          } else if (targetPriced && targetSized) {
            reason = `premium target hit (bid ₹${exitBid} × ${quote.bidQty} units ≥ ₹${trade.targetPremium} for ${qtyUnits} units)`;
          } else if (targetPriced && !targetSized) {
            const line = `${trade.symbol} ${trade.optionType}: bid ₹${exitBid} at/above target ₹${trade.targetPremium} but only ${quote.bidQty ?? 'unknown'} of ${qtyUnits} units are bid — holding until the target is executable in full`;
            actions.push(line);
            console.warn(`${TAG} ${line}`);
          } else if (exitBid == null && quote.ltp >= trade.targetPremium) {
            const line = `${trade.symbol} ${trade.optionType}: LTP ₹${quote.ltp} at/above target ₹${trade.targetPremium} but no live bid — holding until the target is executable`;
            actions.push(line);
            console.warn(`${TAG} ${line}`);
          }

          // Trailing stop: once premium gains TRAIL_STOP_TRIGGER_PCT%, tighten
          // SL to the entry reference. This reduces option-price risk but does
          // not guarantee the market-sell fill. Only tightens — never loosens.
          // Gain is measured on the executable side (bid when available).
          if (!reason && trade.entryFillPremium > 0) {
            const gainPct = ((stopPx - trade.entryFillPremium) / trade.entryFillPremium) * 100;
            if (gainPct >= TRAIL_STOP_TRIGGER_PCT && trade.slPremium < trade.entryFillPremium) {
              await updateTrade(trade.id, { slPremium: trade.entryFillPremium });
              const line = `${trade.symbol} ${trade.optionType}: trailing stop → SL tightened to entry ₹${trade.entryFillPremium} (+${gainPct.toFixed(0)}% gain)`;
              actions.push(line);
              console.log(`${TAG} ${line}`);
            }
          }

        }
        // Spot plan levels (scanner's structure-based stop, AI-tightened). A
        // STALE close must not drive them: a stalled recorder would otherwise
        // freeze the spot at its last value and silently disable (or misfire)
        // the spot stop for the rest of the day (AT-005).
        if (!reason) {
          const spotRead = await latestSpotRead(trade.symbol, date);
          spotBySymbol.set(trade.symbol, spotRead?.price ?? null);
          if (spotRead != null && !spotRead.fresh) {
            const line = `${trade.symbol}: spot close is ${Math.round(spotRead.ageMs / 60_000)} min old (recorder stalled?) — spot stop/target not evaluated on stale data`;
            actions.push(line);
            console.warn(`${TAG} ${line}`);
          } else if (spotRead != null) {
            // Advance the trailing stop BEFORE evaluating exits, so a stop that
            // has ratcheted up this pass is the one the exit check uses. Only
            // ever tightens (trailing-stop.ts clamps), so this cannot widen risk
            // on an open position.
            await advanceTrailingStop(trade, date, actions);
            reason = spotExitReason(trade, spotRead.price);
          }
        }
        // Trend flip (EXIT_ON_STRUCTURE_FLIP): a completed 5-min close through the last swing AGAINST the
        // trade after entry — the chart's BOS/CHoCH. Reads recorded candles only, throttled per trade; a
        // failed or empty read never exits (the stops above still protect).
        if (!reason && EXIT_ON_STRUCTURE_FLIP) {
          try {
            reason = await structureFlipReason(trade, Date.now(), STRUCTURE_FLIP_READ_MS);
          } catch (err) {
            const line = `${trade.symbol} ${trade.optionType}: trend-flip check skipped (${(err as Error).message})`;
            actions.push(line);
            console.warn(`${TAG} ${line}`);
          }
        }
      }

      // Retention throttle. The guard samples every 5 seconds per open position
      // (~4,500 rows per trade per session), which is far more resolution than
      // any target study needs for a quiet minute. Routine samples are kept once
      // per minute; anything that actually DECIDED something — a stop, a target,
      // a square-off, or another deterministic exit — is always kept, because those are the
      // rows an audit is looking for.
      if (snapshotCandidate != null) {
        const minuteKey = Math.floor(Date.parse(snapshotCandidate.capturedAt) / 60_000);
        if (reason != null || guardSampleMinute.get(trade.id) !== minuteKey) {
          quoteSnapshots.push(snapshotCandidate);
          guardSampleMinute.set(trade.id, minuteKey);
        }
      }

      if (reason) {
        // CIRCUIT BREAKER (see EXIT_RETRY_BACKOFF_MS). Read the SELL history
        // BEFORE submitting: past the escalation threshold this trade gets one
        // attempt per backoff window, not one per pass. Deriving the state from
        // stored orders (not memory) keeps the backoff across a restart.
        const priorSells = (await getOrdersForTrade(trade.id)).filter((o) => o.side === 'SELL');
        const orderFails = priorSells.filter((o) => o.status === 'rejected' || (o.status === 'sent' && o.error)).length;
        const orderLastAt = priorSells.reduce((max, o) => Math.max(max, Date.parse(o.createdAt) || 0), 0);
        // exitTrade REFUSES on some paths before any order row exists (stale
        // date, unexpected short, excess position at the venue). Those never
        // touch auto_orders, so an order-derived count alone would stay at 0
        // and hammer forever on a condition just as static as a reject — the
        // operator-interference class behind the RECLTD incident. The in-memory
        // tally covers them; the order-derived count survives a restart. Taking
        // the max means each mechanism covers the other's blind spot.
        const memo = exitAttemptMemo.get(trade.id);
        const priorFails = Math.max(orderFails, memo?.fails ?? 0);
        const lastAt = Math.max(orderLastAt, memo?.lastAt ?? 0);
        const waitMs = exitRetryWaitMs(priorFails);
        if (waitMs > 0) {
          const sinceMs = Date.now() - lastAt;
          if (lastAt > 0 && sinceMs < waitMs) {
            const held =
              `${trade.symbol} ${trade.optionType}: exit HELD OFF — ${priorFails} consecutive failures, ` +
              `next attempt in ${Math.ceil((waitMs - sinceMs) / 1000)}s (${reason})`;
            actions.push(held);
            console.warn(`${TAG} ${held}`);
            await recordShadowExcursion(trade, date, actions);
            continue;
          }
        }
        const outcome = await exitTrade(trade, reason);
        // Record the attempt BEFORE anything else can throw, so a refusal that
        // never reached auto_orders still counts toward the breaker.
        if (outcome.ok) exitAttemptMemo.delete(trade.id);
        else exitAttemptMemo.set(trade.id, { fails: priorFails + 1, lastAt: Date.now() });
        const line = `${trade.symbol} ${trade.optionType}: ${reason} → ${outcome.message}`;
        actions.push(line);
        console.log(`${TAG} ${line}`);

        // Confirmed-fill alerts are centralized in execution.ts. The guard's
        // EOD-specific alert also waits for a fill; accepted/pending is not exit.
        if (outcome.state === 'filled' && squareOff) alerts.eodSquareOff(trade.symbol);

        // Exit failure escalation: if the exit order failed, count consecutive
        // failures for this trade and escalate after EXIT_FAILURE_ESCALATE.
        if (!outcome.ok) {
          const exitOrders = (await getOrdersForTrade(trade.id)).filter((o) => o.side === 'SELL');
          const consecutiveFails = exitOrders.filter(
            (o) => o.status === 'rejected' || (o.status === 'sent' && o.error)
          ).length;
          if (consecutiveFails >= EXIT_FAILURE_ESCALATE) {
            // Name the most likely CAUSE, not just the count. A resting exit
            // order on the same contract makes our SELL look like a fresh
            // naked short to the venue's risk engine, so it is refused for
            // margin the account will never have — the RECLTD 2026-07-27
            // incident, where the blocker was an exit order placed by hand in
            // the broker's own app. Diagnosis runs only on the FAILURE path,
            // never on the hot exit path, and never blocks the retry.
            const blocker = await describeRestingExit(trade, exitOrders);
            const esc =
              `⚠️ ${trade.symbol} ${trade.optionType}: ${consecutiveFails} consecutive exit failures — ` +
              `MANUAL INTERVENTION NEEDED${blocker == null ? '' : ` · ${blocker}`}`;
            actions.push(esc);
            console.error(`[PositionGuard] 🚨 ${esc}`);
            // One alarm per incident, then throttled — the old code alerted on
            // every pass and buried the signal in itself.
            if (shouldAlertOnExitFailure(consecutiveFails)) {
              alerts.exitFailureEscalation(trade.symbol, consecutiveFails);
            }
          }
        }
      }

      // SHADOW excursion — recorded LAST, after every protective check and any
      // exit submission, so a shadow-only candle query + DB write can never add
      // latency to a stop/target/square-off (AT-review 2026-07-20 finding 1).
      // Candles persist after the exit, so the final excursion is still captured
      // on the pass that closes the trade.
      await recordShadowExcursion(trade, date, actions);
    } catch (err) {
      const line = `${trade.symbol} ${trade.optionType}: guard check failed (${(err as Error).message})`;
      actions.push(line);
      console.error(`${TAG} ${line}`);
    }
  }
  // One best-effort batch AFTER all stop/target checks and exit submissions.
  // Quote retention must never delay or break money-protecting actions.
  try {
    await insertQuoteSnapshots(quoteSnapshots);
  } catch (err) {
    console.warn(`${TAG} quote snapshot insert failed: ${(err as Error).message}`);
  }
  return { actions, optionQuotes, attemptedOptionIds, spotBySymbol };
}

/**
 * Process-wide single-flight guard. If the 60s loop and a full engine pass
 * meet at the same instant, the second caller awaits the first caller's exact
 * result instead of quoting or exiting twice.
 */
export async function runPositionGuard(date: string): Promise<PositionGuardResult> {
  const existing = guardHost.__positionGuardInFlight;
  if (existing) return { ...(await existing), coalesced: true };

  const run = runPositionGuardCore(date);
  guardHost.__positionGuardInFlight = run;
  try {
    return { ...(await run), coalesced: false };
  } finally {
    if (guardHost.__positionGuardInFlight === run) delete guardHost.__positionGuardInFlight;
  }
}
