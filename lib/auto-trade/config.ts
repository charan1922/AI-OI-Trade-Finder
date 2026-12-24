/**
 * Auto-trade constants — the compile-time defaults and code-enforced limits.
 *
 * Runtime-selectable values (mode, broker, AI provider, caps, and — since
 * 2026-07-15, at the user's request — the entry window + square-off times)
 * live in settings.ts and are seeded from the DEFAULT_SETTINGS below. Every
 * runtime value is CLAMPED by the settings registry and enforced in code
 * (gates/guard), never by the AI. The remaining constants (slippage, spread,
 * fill polling) stay compile-time safety rails, changed only with a code
 * review.
 */

import { MAX_RISK_PER_LOT_RUPEES, OPTION_STOP_PCT } from '@/lib/trade-suggest/config';
import { nowIST, minuteOfDayIST, nowISTClock } from '@/lib/ist';
import type { AutoTradeSettings } from './types';

/** Premium stop distance (% of the option's entry price) used when no runtime
 * setting is available — pure callers (backstops.ts) and CI fixtures. The
 * effective value is settings.optionStopPct. */
export const OPTION_STOP_PCT_FALLBACK = OPTION_STOP_PCT;

/** ₹ ceiling on the risk carried by ONE lot. Enforced by refusing an over-sized
 * contract at the gate, never by tightening the stop — see MAX_RISK_PER_LOT_RUPEES.
 * The effective value is settings.maxRiskPerLotRupees. */
export const MAX_RISK_PER_LOT_FALLBACK = MAX_RISK_PER_LOT_RUPEES;

/** An entry is 2 lots when 2 lots together cost this much or less at the ask, else 1 (operator
 *  2026-12-18). The other conditions are in sizing.ts. */
export const TWO_LOT_MAX_COST_RUPEES = 55_000;

/** Seed values for the runtime settings store (settings.ts). Mode starts OFF —
 *  the operator must explicitly select paper/approval/live on /auto-trade. */
export const DEFAULT_SETTINGS: AutoTradeSettings = {
  mode: 'off',
  broker: 'fyers',
  aiProvider: 'azure',
  mimoModel: 'mimo-v2.6-pro',
  mimoModelConfigurationError: null,
  killSwitch: false,
  maxTradesPerDay: 2, // user rule: max 2 real trades a day
  maxOpenLots: 2, // user rule: max 2 lots at once
  maxCapitalRupees: 60_000, // user rule: ₹50–60k account — ₹-cap on deployed premium
  optionStopPct: OPTION_STOP_PCT, // premium stop width, sized to the OPTION's own noise
  maxRiskPerLotRupees: MAX_RISK_PER_LOT_RUPEES, // ₹ ceiling per lot — refuses over-sized contracts
  // ONE full stop ends the day (= maxRiskPerLotRupees, not 2× it).
  //
  // Changed 5_000 → 2_500 on 2026-08-13. This DELIBERATELY inverts the older
  // "keep the halt above the per-lot risk" note: that rule assumed a fixed-target
  // system in which a second trade could recover the first. With winners now
  // uncapped (TRAIL_R in lib/trade-suggest/config.ts), one good trade is worth
  // several R and a revenge trade after a stop is the worst use of the day's
  // remaining risk. The operator's benchmark — Sensibull-verified, 23 sessions —
  // never lost more than 1R in a day (worst: −₹2,460) while winning days ran to
  // 5–9R; that asymmetry IS the strategy, not a by-product.
  dailyLossHaltRupees: 2_500,
  profitTargetMode: 'per_trade', // fixed cash profit for the whole position; 'off' (uncapped) is selectable in /auto-trade — the operator's call, not a default
  profitTargetRupees: 1_100, // requested default; editable without a redeploy
  maxSpreadPct: 3, // option bid-ask ceiling — see ORDER_ENTRY_MAX_SPREAD_PCT below for the evidence
  approvalTtlMin: 15, // a pending approval is stale after 3 poller cycles
  telegramAlerts: true, // send auto-trade alerts + commentary to Telegram
  entryStartMin: 9 * 60 + 45, // user rule: entries 09:45–11:00 IST
  entryEndMin: 11 * 60,
  squareOffMin: 15 * 60 + 12, // forced square-off 15:12, ahead of broker cutoffs
};

/** Entry window (IST minutes from midnight): 09:45–11:00 per the user's rule.
 *  place_entry_order is REJECTED outside this window; exits are allowed any
 *  time the market is open. (Scanner window is 09:40–11:00 — entries start 5
 *  minutes later so the first picks have one settled cycle behind them.)
 *  These are the DEFAULTS — the effective bounds come from settings
 *  (entryStartMin/entryEndMin, clamped in settings.ts) via the callers. */
export const ENTRY_START_MIN = DEFAULT_SETTINGS.entryStartMin;
export const ENTRY_END_MIN = DEFAULT_SETTINGS.entryEndMin;
export const ENTRY_WINDOW_LABEL = {
  opensAt: '09:45 IST',
  closesAt: '11:00 IST',
};

/** "HH:MM IST" for an IST minute-of-day — window labels in gate messages. */
export function istMinuteLabel(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')} IST`;
}

/** Code-enforced end of day: the position guard attempts to exit every open
 *  position at/after this IST minute regardless of the AI. The fast guard and
 *  later poller cycles retry explicit failures; unresolved submissions remain
 *  blocked for broker reconciliation. The effective value is
 *  settings.squareOffMin (clamped ≤ 15:20). */
export const SQUARE_OFF_MIN = DEFAULT_SETTINGS.squareOffMin;

/** Reject an entry when the fresh premium quote has moved more than this %
 *  from the scanner's quote this cycle (the AI decided on stale numbers). */
export const MAX_ENTRY_SLIPPAGE_PCT = 4;

/** Reject an entry when the option's bid-ask spread exceeds this % (DEFAULT —
 *  the effective value is settings.maxSpreadPct, tunable on /auto-trade).
 *  The spread is instant market-order slippage: half is paid at each fill, so
 *  an 8% ceiling allowed up to ~₹1,600 round-trip bleed on a ₹20k lot — a large
 *  fraction of the ₹2,500 planned per-lot risk budget. Evidence for 3 (decision
 *  traces, 2026-07-16):
 *  SIEMENS 3750CE surfaced at 5.5% and 3.0% spread and only the AI's judgment
 *  refused it — the old 8% code gate would have passed both, violating "the
 *  AI proposes, code disposes". Every actual entry (HYUNDAI/MANKIND/
 *  PATANJALI/SRF) fired no liquidity warning (≤2%), so 3 blocks the junk
 *  without touching a single real trade. Scanner warns at 2 (OPTION_WARN_SPREAD_PCT)
 *  → gate blocks above 3: warn first, then enforce.
 *
 *  This is the OPTION's spread and it REFUSES the order. The scanner's
 *  SUGGESTION_MAX_SPREAD_PCT (0.3) is a different instrument entirely — the
 *  underlying equity — and the numbers are not comparable. Both were called
 *  MAX_SPREAD_PCT until the naming was split; a reader seeing 0.3 next to 3
 *  reasonably assumed one of them was wrong. */
export const ORDER_ENTRY_MAX_SPREAD_PCT = DEFAULT_SETTINGS.maxSpreadPct;

/** How long to poll a live broker order for a fill before leaving it to the
 *  next cycle's reconcile step (MARKET orders on liquid near-ATM strikes fill
 *  in seconds; anything slower is investigated, not assumed). */
export const FILL_POLL_ATTEMPTS = 3;
export const FILL_POLL_DELAY_MS = 2_000;

/** Per-pass ceiling on AI tool steps (mirrors lib/ai-assistant's cap). */
export const MAX_TOOL_STEPS = 10;

/**
 * Fast guard loop cadence (lib/auto-trade/guard-loop.ts). Between the poller's
 * 5-min passes, OPEN positions get their premium stop/target re-checked every
 * this-many ms (all open contracts are batched into at most one live Dhan
 * quote request per active tick, through the shared serial quote gate).
 * 5 seconds (was 60; tightened after the 2026-07-22 live-loss review): a one-minute window on
 * an intraday option stop was a material chunk of the risk budget. This is a
 * TARGET cadence, not an exit-latency guarantee — the guard heartbeat reports
 * actual scheduling and quote latency. Deterministic code only — no AI here.
 *
 * 15 seconds since 2026-11-17: Fyers' Standard plan allows 5,000 data calls a
 * day (lib/market-data/provider.ts). At 5s one trade held 10:00–15:12 cost
 * ~3,700 quotes on its own — the day's budget ran out by midday and the guard
 * would then have had NO price at all. 15s costs ~1,300 and keeps the guard fed
 * all session; 15s is still 4× tighter than the original 60s.
 */
export const FAST_GUARD_TICK_MS = 15_000;

/**
 * Trend-flip exit (operator 2026-12-06: "Ok u can build"). The position guard exits an open trade once a
 * 5-min candle CLOSES through the most recent swing against it — a CE on a close below the last swing low,
 * a PE on a close above the last swing high (the chart's BOS/CHoCH, lib/order-blocks/structure.ts) — after
 * entry. Measured on the 13 closed trades 2026-11-26..12-04 (exit at the option's open on the next bar):
 * only 3 change, all losers made smaller (ADANIGREEN −₹4,800 → −₹2,760, KALYANKJIL −₹6,413 → −₹4,050,
 * UNOMINDA −₹5,225 → −₹2,612); n=13 is small. false = the guard never checks it.
 */
export const EXIT_ON_STRUCTURE_FLIP = true;

/**
 * No entry once the stock has already moved this far from YESTERDAY'S CLOSE in the trade's direction
 * (operator 2026-12-06: "consider only yesterday … 3.85% and above no entry, no trade"). Yesterday's close is the
 * same base TradeFinder's % change uses (verified 2026-12-01: ADANIGREEN 1209.50 vs 1274.80 = −5.12%, its param_2).
 * Applies to every entry EXCEPT a proven order-block entry (operator: "except for order block" — it buys a
 * pullback, not the run), on the AI path and human approval alike, via risk/gates.ts.
 * Set to 3.85 on 2026-12-06; tightened to 3.6 on 2026-12-07 (operator) after DRREDDY entered at +3.75% and
 * stopped out −₹5,031 — it slipped under 3.85 by 0.10. On the 13 closed trades 2026-11-26..12-04 the 3.85
 * limit blocks 5 (KFINTECH, BDL, ADANIGREEN, MAZDOCK, UNOMINDA: −₹11,129 together) and no winner (HAL 3.2%,
 * FORCEMOT 3.1%, AXISBANK 2.3% pass — all still under 3.6). n=13 is small.
 */
export const MAX_MOVE_FROM_PREV_CLOSE_PCT = 3.6;

/** How often the guard re-reads structure for an open trade (a recorded candle lands ~10s after its close). */
export const STRUCTURE_FLIP_READ_MS = 30_000;

/**
 * ONE description of the guard's automatic exits for every AI prompt — the auto-trader
 * (decision/system-prompt.ts), AI Analysis v2 (lib/ai-analysis-v2/prompt.ts) and the v1 chat
 * (app/api/trade-commentary/chat/route.ts) — so they can never disagree with the code or with each other.
 * It follows EXIT_ON_STRUCTURE_FLIP: switch the exit off and every prompt stops claiming it.
 */
export const GUARD_EXITS_FOR_AI =
  "The trader's code guard exits an open trade by itself at the premium stop, the spot stop, the target and the forced square-off" +
  (EXIT_ON_STRUCTURE_FLIP
    ? ', and on a trend flip: a completed 5-min close through the last swing against the trade after entry (a Call below the last swing low, a Put above the last swing high — BOS/CHoCH against)'
    : '') +
  ". Nobody needs to propose these exits, and never argue to hold through one. Asked why a trade closed, read its exitReason — never guess.";

/** place_entry_order demands a check_order ALLOW for the SAME symbol within
 *  this window (AT-006: the check-then-place workflow is code-enforced, not
 *  prompt-enforced). Placement still re-runs every gate regardless. */
export const CHECK_ORDER_TTL_MS = 2 * 60_000;

/**
 * Freshness ceiling for the fill-time entry SHADOW metrics (AT-review
 * 2026-07-20). The generic SPOT_FRESH_MAX_AGE_MS (15 min) exists so a stalled
 * recorder can't drive a live stop — it is deliberately loose. Entry
 * calibration (change-from-open, progressR, forwardRR, re-anchor) needs a much
 * tighter window: the recorder ticks every 5 min, so a healthy just-completed
 * candle is 5–10 min old (age = now − bucketStart). 11 minutes accepts that
 * healthy window with a minute of jitter but REJECTS a read that is already a
 * full recorder interval behind (~14 min = one missed candle) — that stale a
 * sample must not masquerade as the entry observation. Measurement only; when a
 * fill's spot is older than this the R/chg metrics are recorded null, never
 * fabricated. */
export const ENTRY_METRIC_MAX_AGE_MS = 11 * 60_000;

export { nowIST, minuteOfDayIST, nowISTClock };

export function isEntryWindow(minute = minuteOfDayIST(), startMin = ENTRY_START_MIN, endMin = ENTRY_END_MIN): boolean {
  return minute >= startMin && minute <= endMin;
}

export function isPastSquareOff(minute = minuteOfDayIST(), squareOffMin = SQUARE_OFF_MIN): boolean {
  return minute >= squareOffMin;
}
