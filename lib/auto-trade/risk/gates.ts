/**
 * Pre-trade hard gates — pure functions, no I/O, unit-testable. The tool
 * executor assembles an EntryGateInput from the DB + live quotes and calls
 * checkEntryGates(); EVERY entry path (AI place_entry_order, human approval)
 * goes through here. The AI's prompt repeats these rules as guidance, but this
 * file is the enforcement — a failed gate is final for the attempt.
 */

import { istEpochMs, spotStopRiskPerLot } from './option-model';
import { checkOptionExpiryForEntry } from '@/lib/options/expiry-policy';
import {
  ENTRY_END_MIN,
  ENTRY_START_MIN,
  istMinuteLabel,
  MAX_ENTRY_SLIPPAGE_PCT,
  MAX_MOVE_FROM_PREV_CLOSE_PCT,
  MAX_RISK_PER_LOT_FALLBACK,
  ORDER_ENTRY_MAX_SPREAD_PCT,
  OPTION_STOP_PCT_FALLBACK,
} from '../config';
import { ENTRY_STOP_RISK_GATE } from '@/lib/trade-suggest/config';
import type { AutoTradeSettings, GateVerdict } from '../types';
import type { EntryKind } from '../entry-kind';

export interface EntryGateInput {
  /** Refuse picks whose modelled loss at the chart stop exceeds the per-lot budget.
   *  Defaults to ENTRY_STOP_RISK_GATE (OFF since 2026-11-19); checks pass it explicitly. */
  enforceStopRisk?: boolean;
  /** Modelled loss if every OPEN position hits its premium stop (₹, >=0).
   *  The daily halt counts realized + this (audit 2026-12-22: realized-only
   *  halt let open risk blow through the ceiling). Omitted = 0 (fixtures). */
  openStopRiskRupees?: number;
  settings: AutoTradeSettings;
  /** Date of this entry attempt and the exact contract expiry (YYYY-MM-DD).
   * Required so a stale proposal cannot bypass the expiry-week roll rule. */
  tradeDate: string;
  expiryDate: string | null;
  /** Second key for live mode: env AUTO_TRADE_LIVE_ENABLED === 'true'. */
  liveEnvEnabled: boolean;
  marketOpen: boolean;
  /** Fail-closed exchange-session verdict (lib/backtest/trading-calendar.ts
   *  isVerifiedTradingDay): weekday+clock alone can never authorize an entry —
   *  the NSE holiday calendar must positively verify the date (AT-007). */
  sessionVerified: boolean;
  /** Active risk-latch reasons (risk/latch.ts). ANY entry is blocked while the
   *  latch holds an incident — orphan position, quantity mismatch, guard
   *  blindness. Exits are never gated on this. */
  riskLatchReasons: string[];
  minuteIST: number;
  /** Code-enforced no-new-entry cutoff shared with commentary. */
  entryCutoffMin?: number;
  /** Entries that already consumed a daily slot (pending + open + closed). */
  entriesToday: number;
  openLots: number;
  /** Premium ₹ reserved across open + pending positions. */
  deployedRupees: number;
  /** Realized P&L booked today (negative = loss). */
  dailyRealizedPnl: number;
  symbolTradedToday: boolean;
  /** The lot being entered. */
  lots: number;
  perLotCost: number | null;
  /** Units in one lot. REQUIRED — the per-lot risk cannot be priced without it,
   *  and a risk gate must never read "cannot calculate" as "allow" (PR#18 review).
   *  A missing or non-positive value FAILS THE ENTRY. */
  lotSize: number | null;
  /** Best ASK on the option — the executable price for a market BUY, and
   *  therefore the honest basis for the per-lot risk. `perLotCost` is derived
   *  from the resolved ltp/mid, which is a mark, not a price we can transact at
   *  (PR#18 review). Null → risk cannot be verified → entry fails closed. */
  askPrice: number | null;
  /** Displayed size at the best ask. A lot larger than the resting ask sweeps up
   *  the book, so the real fill is worse than `askPrice`; without enough
   *  displayed size the risk estimate is not trustworthy. */
  askQty: number | null;
  /** Premium stop width (% of entry) THIS entry will actually carry. On the AI
   *  path it is the runtime setting; on the approval path it MUST be the width
   *  snapshotted in the proposal, because that is what the fill will re-anchor
   *  to — gating on a since-changed setting would evaluate one policy and ship
   *  another (PR#18 review). Null → fall back to the runtime/coded value. */
  stopPctOverride?: number | null;
  /** LIVE underlying price, read at the same moment as the ask. The per-lot risk
   *  is modelled from (ask, spot) to the chart stop; a stale spot would misprice
   *  it, so null → fail closed. */
  spot: number | null;
  /** The plan's spot (chart) stop — where the trade is actually stopped. */
  slSpot: number | null;
  strike: number | null;
  optionType: 'CE' | 'PE' | null;
  /** When the ask and spot were read, epoch ms. */
  nowMs: number;
  /** Scanner's quote this cycle vs the fresh quote at placement time (%). */
  slippagePct: number | null;
  /** Bid-ask spread % on the option contract (null when no depth available). */
  spreadPct: number | null;
  /** Spot stop from the scanner plan — an entry without one is unmanaged. */
  hasSlSpot: boolean;
  /** Broker's reported available balance (null = venue can't say; paper). */
  brokerFundsAvailable: number | null;
  /** BLOCK_STALE_AUTO_ENTRY effective toggle — when true a stale latest completed
   *  5-min candle blocks a NEW entry (exits/guards are never gated on this). */
  blockStaleAutoEntry: boolean;
  /** The symbol's latest stored completed 5-min EQ bucket (epoch s) at gate time. */
  candleLatestBucketTs: number | null;
  /** The latest FULLY COMPLETED 5-min bucket required at gate time (epoch s). */
  candleRequiredBucketTs: number;
  /** Derived: candleLatestBucketTs >= candleRequiredBucketTs (fail-closed false when missing). */
  candleFresh: boolean;
  /** How far the stock has ALREADY moved from yesterday's official close in the trade's direction, %, at
   *  the live spot (lib/tf-live/stretch.ts measureStretch: up for a CE, down for a PE; negative = moved
   *  against). REQUIRED so no entry path can forget it; null = cannot verify → the entry fails closed. */
  fromPrevClosePct: number | null;
  /** How this entry gets in, as PROVEN by the pick (entry-kind.ts entryProvenanceForPick) or stored on the
   *  approved trade. 'order-block' is exempt from the already-moved rule (operator 2026-12-06: "except for
   *  order block"); anything else — including null/unproven — is not. REQUIRED so no path can forget it. */
  entryKind: EntryKind | null;
}

export function checkEntryGates(x: EntryGateInput): GateVerdict {
  const reasons: string[] = [];
  const s = x.settings;

  // Corrupt numbers must fail CLOSED: every JS comparison against NaN is
  // false, so a NaN minuteIST would silently pass the time window and a NaN
  // pnl would pass the loss halt. Reject the attempt outright.
  const numerics: [string, number][] = [
    ['minuteIST', x.minuteIST],
    ['entriesToday', x.entriesToday],
    ['openLots', x.openLots],
    ['deployedRupees', x.deployedRupees],
    ['dailyRealizedPnl', x.dailyRealizedPnl],
    ['openStopRiskRupees', x.openStopRiskRupees ?? 0],
    ['lots', x.lots],
    ['settings.maxTradesPerDay', s.maxTradesPerDay],
    ['settings.maxOpenLots', s.maxOpenLots],
    ['settings.maxCapitalRupees', s.maxCapitalRupees],
    ['settings.dailyLossHaltRupees', s.dailyLossHaltRupees],
    ['settings.squareOffMin', s.squareOffMin],
    ['settings.entryStartMin', s.entryStartMin ?? ENTRY_START_MIN],
    ['settings.entryEndMin', s.entryEndMin ?? ENTRY_END_MIN],
    ['settings.maxSpreadPct', s.maxSpreadPct ?? ORDER_ENTRY_MAX_SPREAD_PCT],
    ['settings.optionStopPct', s.optionStopPct ?? OPTION_STOP_PCT_FALLBACK],
    ['settings.maxRiskPerLotRupees', s.maxRiskPerLotRupees ?? MAX_RISK_PER_LOT_FALLBACK],
  ];
  const corrupt = numerics.filter(([, value]) => !Number.isFinite(value)).map(([name]) => name);
  if (x.entryCutoffMin != null && Number.isNaN(x.entryCutoffMin)) corrupt.push('entryCutoffMin');
  if (corrupt.length > 0) {
    return { allow: false, reasons: [`corrupt numeric input(s): ${corrupt.join(', ')} — failing closed`] };
  }

  if (s.mode === 'off') reasons.push('auto-trade mode is OFF');
  if (s.killSwitch) reasons.push('kill switch is ON — no new orders');
  if (s.mode === 'live' && !x.liveEnvEnabled) {
    reasons.push('live mode selected but AUTO_TRADE_LIVE_ENABLED is not set in env (two-key rule)');
  }
  if (!x.marketOpen) reasons.push('market is closed');
  if (!x.sessionVerified) {
    reasons.push('exchange session not verified as a trading day (holiday calendar) — failing closed');
  }
  if (x.riskLatchReasons.length > 0) {
    reasons.push(`risk latch active: ${x.riskLatchReasons.join('; ')} — clear it on /auto-trade after resolving`);
  }
  const expiryVerdict = checkOptionExpiryForEntry(x.tradeDate, x.expiryDate);
  if (!expiryVerdict.allow && expiryVerdict.reason) reasons.push(expiryVerdict.reason);
  // Window bounds come from settings (clamped in settings.ts); ?? keeps older
  // test fixtures without the fields on the long-standing defaults.
  const entryStart = s.entryStartMin ?? ENTRY_START_MIN;
  const entryEnd = s.entryEndMin ?? ENTRY_END_MIN;
  // Callers pass /config's COMMENTARY_ENTRY_CUTOFF_MIN here. The name is a
  // historical accident — it is a HARD cutoff on new entry ORDERS, not a
  // commentary preference, and it can close the window EARLIER than
  // settings.entryEndMin. No mode branch guards it, so it stops PAPER entries
  // too. Nothing to do with the stale-candle freshness gate further down.
  // Omitted (older fixtures) means "no extra cutoff", never "block".
  const cutoff = x.entryCutoffMin ?? Number.POSITIVE_INFINITY;
  const hardEnd = Math.min(entryEnd, cutoff - 1, s.squareOffMin - 1);
  if (x.minuteIST < entryStart || x.minuteIST > hardEnd) {
    reasons.push(`outside the effective entry window ${istMinuteLabel(entryStart)}–${istMinuteLabel(hardEnd)}`);
  }
  if (x.minuteIST >= cutoff) reasons.push(`past the hard new-entry cutoff ${istMinuteLabel(cutoff)}`);
  if (x.minuteIST >= s.squareOffMin) reasons.push(`at/after forced square-off ${istMinuteLabel(s.squareOffMin)}`);
  if (x.entriesToday >= s.maxTradesPerDay) {
    reasons.push(`daily trade cap reached (${x.entriesToday}/${s.maxTradesPerDay})`);
  }
  if (x.openLots + x.lots > s.maxOpenLots) {
    reasons.push(`open-lot cap: ${x.openLots} open + ${x.lots} new > max ${s.maxOpenLots}`);
  }
  if (x.symbolTradedToday) reasons.push('symbol already traded today (no re-entry rule)');
  // Daily halt semantics (operator review 2026-12-22): the halt is a
  // worst-case BUDGET, not a one-trade serializer. It blocks a NEW entry
  // only when realized − open stop-risk − THIS candidate's stop-risk would
  // breach it (candidate risk is added below once modelled; see
  // haltBudgetCheck). With halt = per-lot ceiling = ₹2,500 and maxOpenLots
  // 2, the previous realized−open ≤ −halt form blocked every second trade
  // whenever the first was near the ceiling. Concurrent trades whose
  // combined worst case fits the budget remain allowed; a first trade that
  // alone consumes the budget still blocks a second — that IS the budget.
  const openRisk = Math.max(0, x.openStopRiskRupees ?? 0);
  if (x.dailyRealizedPnl <= -s.dailyLossHaltRupees) {
    reasons.push(`daily loss halt: realized ₹${x.dailyRealizedPnl} ≤ -₹${s.dailyLossHaltRupees}`);
  }
  // Real orders (approval/live) must verify the balance; a funds-API failure
  // fails CLOSED. Paper never trips this — the executor computes its funds as
  // budget-minus-deployed, so paper always arrives with a number.
  const funds =
    x.brokerFundsAvailable != null && Number.isFinite(x.brokerFundsAvailable) ? x.brokerFundsAvailable : null;
  if (s.mode !== 'paper' && funds == null) {
    reasons.push('broker funds unavailable — cannot verify balance for a real order');
  }
  if (x.perLotCost == null || x.perLotCost <= 0) {
    reasons.push('no live option premium — cannot size the position');
  } else {
    const cost = x.perLotCost * x.lots;
    if (x.deployedRupees + cost > s.maxCapitalRupees) {
      reasons.push(
        `capital cap: ₹${Math.round(x.deployedRupees + cost).toLocaleString('en-IN')} would exceed ₹${s.maxCapitalRupees.toLocaleString('en-IN')}`
      );
    }
    if (funds != null && funds < cost) {
      reasons.push(
        `broker funds: ₹${Math.round(funds).toLocaleString('en-IN')} available < ₹${Math.round(cost).toLocaleString('en-IN')} needed`
      );
    }
  }

  // ── Per-lot risk ceiling — measured at the CHART stop ─────────────────────
  // The trade is stopped where the spot plan says (last candle / range, floored
  // at MIN_RISK_PCT), so that is where the budget is measured: the option is
  // priced with the stock AT the stop (Black-Scholes, IV solved from the ask we
  // would pay — risk/option-model.ts). Until 2026-10-09 it was measured at a flat
  // premium-stop %, which both refused normal trades whose chart stop was close
  // and UNDER-measured ones whose chart stop was far (ADANIENT 2026-10-08: ₹5,302
  // "at 20%" vs ₹12,842 at its real 4%-away stop).
  //
  // The budget is enforced by REFUSING the contract — never by tightening a stop
  // until the arithmetic fits — and fails closed on every missing input.
  //
  // Priced off the ASK, not the ltp/mid: the entry is a market BUY.
  const stopPct = x.stopPctOverride ?? s.optionStopPct ?? OPTION_STOP_PCT_FALLBACK;
  const maxRiskPerLot = s.maxRiskPerLotRupees ?? MAX_RISK_PER_LOT_FALLBACK;
  const lotSize = x.lotSize;
  const qtyUnits = lotSize != null ? lotSize * x.lots : null;
  let chartStopRisk: GateVerdict['chartStopRisk'];
  if (lotSize == null || !Number.isFinite(lotSize) || lotSize <= 0) {
    reasons.push('lot size unavailable — per-lot risk cannot be computed, failing closed');
  } else if (x.askPrice == null || !Number.isFinite(x.askPrice) || x.askPrice <= 0) {
    reasons.push('no live ask on the option — the executable entry price is unknown, so risk cannot be verified');
  } else if (!Number.isFinite(stopPct) || stopPct <= 0 || stopPct >= 100) {
    reasons.push(`invalid premium stop width (${stopPct}) — failing closed`);
  } else {
    const modelled =
      x.spot != null && x.slSpot != null && x.strike != null && x.optionType != null && x.expiryDate != null
        ? spotStopRiskPerLot({
            optionType: x.optionType,
            ask: x.askPrice,
            spot: x.spot,
            slSpot: x.slSpot,
            strike: x.strike,
            expiryDate: x.expiryDate,
            lotSize,
            nowMs: x.nowMs,
            evalAtMs: istEpochMs(x.tradeDate, s.squareOffMin),
          })
        : { ok: false as const, reason: 'live spot, chart stop or contract details missing' };
    // ENTRY_STOP_RISK_GATE off (operator 2026-11-19): the modelled risk is still
    // computed and recorded on the verdict, but neither an over-budget figure nor
    // an unmodellable one refuses the entry. Liquidity checks below still apply.
    // Audit 2026-12-22: the operator's 2026-11-19 OFF decision was for PAPER.
    // Real-money modes (approval/live) always enforce the per-lot ceiling.
    const enforceStopRisk =
      x.enforceStopRisk ?? (ENTRY_STOP_RISK_GATE || s.mode === 'approval' || s.mode === 'live');
    if (!modelled.ok) {
      if (enforceStopRisk) reasons.push(`risk at the chart stop cannot be computed (${modelled.reason}) — failing closed`);
    } else {
      chartStopRisk = {
        riskPerLot: modelled.riskPerLot,
        premiumAtStop: modelled.premiumAtStop,
        dropPct: modelled.dropPct,
        iv: modelled.iv,
      };
      const candidateRisk = modelled.riskPerLot * x.lots;
      if (x.dailyRealizedPnl - openRisk - candidateRisk < -s.dailyLossHaltRupees) {
        reasons.push(
          `daily loss halt budget: realized ₹${x.dailyRealizedPnl} − open stop-risk ₹${Math.round(openRisk)} − this trade's stop-risk ₹${Math.round(candidateRisk)} would breach -₹${s.dailyLossHaltRupees}`
        );
      }
      if (enforceStopRisk && modelled.riskPerLot > maxRiskPerLot) {
        reasons.push(
          `lot risks ₹${modelled.riskPerLot.toLocaleString('en-IN')} if the stock reaches its ₹${x.slSpot} chart stop ` +
            `(option modelled at ₹${modelled.premiumAtStop} there vs the ₹${x.askPrice} ask, spot ₹${x.spot}) ` +
            `> max ₹${maxRiskPerLot.toLocaleString('en-IN')} per lot — refused (the stop is not tightened to fit)`
        );
      }
    }
    // A lot larger than the resting ask sweeps up the book, so the real fill is
    // worse than `askPrice` and the risk above is an under-estimate. Refuse
    // rather than quietly rely on a number we know is optimistic.
    if (qtyUnits != null && (x.askQty == null || !Number.isFinite(x.askQty) || x.askQty < qtyUnits)) {
      reasons.push(
        `only ${x.askQty ?? 'unknown'} of ${qtyUnits} units are offered at the ₹${x.askPrice} ask — ` +
          `a market buy would sweep above it, so the per-lot risk estimate cannot be trusted`
      );
    }
  }
  if (x.slippagePct == null || !Number.isFinite(x.slippagePct)) {
    // No scan-quote comparison available (scanner premium missing) — the AI
    // would be entering on numbers nobody verified. Fail closed.
    reasons.push('premium slippage vs the scan quote cannot be verified — failing closed');
  } else if (Math.abs(x.slippagePct) > MAX_ENTRY_SLIPPAGE_PCT) {
    reasons.push(
      `premium moved ${x.slippagePct.toFixed(1)}% since the scan quote (> ${MAX_ENTRY_SLIPPAGE_PCT}% slippage guard)`
    );
  }
  const maxSpread = s.maxSpreadPct ?? ORDER_ENTRY_MAX_SPREAD_PCT;
  if (x.spreadPct == null || !Number.isFinite(x.spreadPct) || x.spreadPct < 0) {
    reasons.push('option spread unavailable — liquidity cannot be verified');
  } else if (x.spreadPct > maxSpread) {
    reasons.push(`option spread ${x.spreadPct.toFixed(1)}% exceeds max ${maxSpread}% — too illiquid`);
  }
  if (!x.hasSlSpot) reasons.push('scanner plan has no spot stop-loss — unmanaged entries are not allowed');
  // Already moved too far (operator 2026-12-06): from YESTERDAY'S close, in the trade's direction.
  // An order-block entry is exempt — it buys a pullback, not the run (operator: "except for order block").
  if (x.entryKind === 'order-block') {
    // exempt
  } else if (x.fromPrevClosePct == null || !Number.isFinite(x.fromPrevClosePct)) {
    reasons.push("move from yesterday's close cannot be measured (no official previous close or live spot) — failing closed");
  } else if (x.fromPrevClosePct >= MAX_MOVE_FROM_PREV_CLOSE_PCT) {
    reasons.push(
      `already moved ${x.fromPrevClosePct.toFixed(2)}% from yesterday's close the trade's way (limit ${MAX_MOVE_FROM_PREV_CLOSE_PCT}%) — no entry`
    );
  }
  // Stale-candle entry block (plan §25). The scanner's setup/stop/target are
  // built from the latest completed 5-min EQ candle; entering on an outdated one
  // means acting on a stale picture. NEW ENTRIES ONLY — exits, guards, stop
  // moves and square-off never see this gate. Enforced in code, not the prompt.
  if (x.blockStaleAutoEntry && !x.candleFresh) {
    reasons.push(
      `latest completed 5-min candle is stale (required bucket ${x.candleRequiredBucketTs}, latest ${x.candleLatestBucketTs ?? 'missing'}) — new entry blocked; exits/guards unaffected`
    );
  }

  return { allow: reasons.length === 0, reasons, chartStopRisk };
}

/**
 * Minimum breathing room a MOVED stop must leave, as % of the current spot.
 *
 * Mirrors MIN_RISK_PCT in lib/trade-suggest/config.ts, which already floors the
 * stop at PLACEMENT for exactly this reason ("a stop inside normal 5-min noise
 * is a guaranteed stop-out, not a plan"). That floor was never enforced on stop
 * MOVES, so the AI could — and did — drag a correctly-placed stop to breakeven
 * and hand the position zero room.
 *
 * Evidence (2026-08-06 review of every trade since 2026-07-22):
 *  - 12 trades had their stop moved to EXACTLY the entry price; 11 of those were
 *    then killed by that stop, for −₹7,535. Kills were absurdly tight: MANKIND
 *    stopped 0.3 points away, APLAPOLLO 0.6, LICHSGFIN 1.1.
 *  - The AI's own stated reason was "spot moved 2 points above entry; tightening
 *    stop to entry level to reduce risk" — protecting ~0.1R by guaranteeing an exit.
 *  - The repo's own profit-protect shadow report (183 resolved picks) had ALREADY
 *    measured breakeven stops as NEGATIVE: breakeven@1R ΔR −0.07 (saved 16, hurt
 *    18), trail@1R-lock0.5 ΔR −0.07 (saved 16, hurt 40). The AI was doing it at
 *    ~0.1R — far more aggressive than the version already shown not to work.
 *
 * The AI may still tighten a genuine trend; it may not tighten into noise.
 */
export const MIN_STOP_MOVE_DISTANCE_PCT = 0.35;

/** Stop moves may only TIGHTEN (reduce risk): for a bullish (CE) position the
 *  spot SL may only move UP toward price; for a bearish (PE) one only DOWN.
 *  A moved stop must also stay at least MIN_STOP_MOVE_DISTANCE_PCT away from the
 *  current spot. FAILS CLOSED: an unknown/unusable spot REFUSES the move, which
 *  simply leaves the existing (wider, correctly-floored) stop in place — the safe
 *  direction. A risk gate must never read "cannot calculate" as "allow". */
export function checkStopMove(
  direction: 'bullish' | 'bearish',
  currentSlSpot: number | null,
  newSlSpot: number,
  currentSpot?: number | null
): GateVerdict {
  if (!Number.isFinite(newSlSpot) || newSlSpot <= 0) {
    return { allow: false, reasons: ['newSlSpot must be a positive number'] };
  }
  if (currentSlSpot != null) {
    if (direction === 'bullish' && newSlSpot <= currentSlSpot) {
      return {
        allow: false,
        reasons: [`bullish stop may only move UP (current ${currentSlSpot}, got ${newSlSpot})`],
      };
    }
    if (direction === 'bearish' && newSlSpot >= currentSlSpot) {
      return {
        allow: false,
        reasons: [`bearish stop may only move DOWN (current ${currentSlSpot}, got ${newSlSpot})`],
      };
    }
  }

  // Noise floor. Fails closed on a missing/garbage spot.
  if (currentSpot == null || !Number.isFinite(currentSpot) || currentSpot <= 0) {
    return {
      allow: false,
      reasons: ['cannot verify stop distance without a live spot — refusing the move (existing stop stands)'],
    };
  }
  const minDistance = (currentSpot * MIN_STOP_MOVE_DISTANCE_PCT) / 100;
  const distance = Math.abs(currentSpot - newSlSpot);
  if (distance < minDistance) {
    return {
      allow: false,
      reasons: [
        `stop ${newSlSpot} is ${distance.toFixed(2)} from spot ${currentSpot} — inside the ${MIN_STOP_MOVE_DISTANCE_PCT}% noise floor (needs ${minDistance.toFixed(2)}). Breakeven/near-spot stops measured NEGATIVE on this book; not tightening into noise.`,
      ],
    };
  }
  // A stop on the WRONG side of spot is already breached — that is an exit
  // decision, not a stop move.
  if (direction === 'bullish' && newSlSpot >= currentSpot) {
    return { allow: false, reasons: [`stop ${newSlSpot} is at/above spot ${currentSpot} — that is an exit, not a stop move`] };
  }
  if (direction === 'bearish' && newSlSpot <= currentSpot) {
    return { allow: false, reasons: [`stop ${newSlSpot} is at/below spot ${currentSpot} — that is an exit, not a stop move`] };
  }

  return { allow: true, reasons: [] };
}


/** Σ modelled loss at each open position's premium stop. Pure; callers pass
 *  open trades (entry fill, stop premium, lot size, lots). */
export function openStopRiskRupees(
  trades: readonly { entryFillPremium: number | null; entryPremium?: number; slPremium: number; lotSize: number; lots: number }[]
): number {
  let total = 0;
  for (const t of trades) {
    const entry = t.entryFillPremium ?? t.entryPremium ?? 0;
    if (!(entry > 0) || !(t.lotSize > 0) || !(t.lots > 0)) continue;
    total += Math.max(0, entry - Math.max(0, t.slPremium)) * t.lotSize * t.lots;
  }
  return Math.round(total * 100) / 100;
}
