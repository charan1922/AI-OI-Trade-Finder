/**
 * TF Running Race — who TradeFinder itself ranks as gaining fastest in the
 * 09:45–11:00 IST entry window, mirroring lib/signals/rank-tracker.ts's
 * "running race" pattern but sourced from TradeFinder's own R-Factor
 * (captured periodically on /tf) instead of NSE's live pulse feeds.
 *
 * Same discipline as the existing rank-tracker: this is PARTICIPATION
 * evidence — who is climbing TF's own leaderboard — NOT an entry signal on
 * its own. It never selects, approves, or sizes a trade; the existing
 * scanner gates in lib/trade-suggest/ do that. Never fabricated: if fewer
 * than two captures exist inside the window, there is no race to show, and
 * this says so rather than inventing a rank from a single data point.
 */
import { TF_INDEX_ENDPOINTS, TF_RACE_ENDPOINTS } from '@/lib/tf-live/endpoints';
import { getNewestTfSuccess, getTfSuccessesForDate } from '@/lib/tf-live/store';
import { parseTfBoard as parseBoardCapture, parseTfIndices } from '@/lib/tf-live/parse';

/**
 * 09:35 IST, moved back from 09:45 (operator, 2026-08-11) so accumulation that
 * starts right after the open is visible instead of being cut off. 09:30 was
 * considered and rejected on the real captures: TradeFinder's R-Factor is still
 * bunched that early — on 2026-08-10 only 13 of 210 symbols were above R=1 at
 * 09:30 versus 22 by 09:45 — so ranking there is dominated by hundredths and
 * produces large, meaningless rank swings. See MIN_SPREAD_SYMBOLS.
 */
const WINDOW_START_MIN = 9 * 60 + 35; // 09:35 IST
/** When the race starts measuring — NOT when entries open (09:45, auto-trade config). */
export const RACE_WINDOW_START_MIN = WINDOW_START_MIN;

/** 09:15 IST — TF restarts its R-Factor counter each morning. */
const SESSION_OPEN_MIN = 9 * 60 + 15;

/**
 * Drop boards captured before the session opened. A pre-open board (e.g. a manual
 * off-hours capture at 02:02) still carries the PREVIOUS day's R-Factors; left in,
 * the 30-min rate compares today's numbers against yesterday's (2026-10-08: PNB
 * showed −1.90 "stopped climbing" at 09:55).
 */
export function dropPreOpen(boards: TfBoardAt[]): TfBoardAt[] {
  return boards.filter((b) => b.minuteIST >= SESSION_OPEN_MIN);
}

/**
 * A day with TF Intraday Boost captures races on those alone (operator,
 * 2026-10-08: "Intraday Boost list is good"); older days fall back to the full
 * boards. Never mixes sources inside one day — the per-minute collapse keeps the
 * first capture of a minute, so mixing would let the source flip minute to minute.
 * The ranking is the same either way (Intraday Boost = the board's top 80, 80/80).
 */
export function raceCaptures<T extends { endpoint: string; payloadJson: string | null }>(captures: T[]): T[] {
  const boost = captures.filter((c) => c.endpoint === 'market_pulse' && c.payloadJson?.includes('"intraday_boost"'));
  return boost.length > 0 ? boost : captures.filter((c) => c.endpoint !== 'market_pulse');
}
const WINDOW_END_MIN = 11 * 60; // 11:00 IST

/**
 * A capture may only serve as the RACE BASELINE if at least this many symbols
 * have separated above R=1. Without this guard an early degenerate board
 * silently becomes the yardstick and every climb measured off it is fiction —
 * not hypothetical: the 09:16 capture on 2026-08-10 had ALL 210 R-Factors at
 * exactly 0 (TradeFinder resetting for the new day), which would have ranked
 * symbols in arbitrary object order and reported the entire board as "climbing".
 */
const MIN_SPREAD_SYMBOLS = 8;

export interface TfRaceRunner {
  symbol: string;
  rankNow: number;
  rankAtWindowStart: number | null;
  deltaSinceWindowStart: number | null;
  rFactorNow: number | null;
  isNew: boolean;
  track: (number | null)[];
}

export interface TfClimbInterval {
  symbol: string;
  enteredAt: number;
  exitedAt: number | null;
  entryRank: number;
  exitRank: number | null;
}

export interface TfRaceResult {
  date: string;
  /** True once at least 2 usable captures exist inside 09:35–11:00 IST today. */
  hasRace: boolean;
  /** Epoch-ms of every capture used, oldest → newest (the sparkline x-axis). */
  captureTimes: number[];
  /** Epoch-ms of the capture the race is measured FROM. Surfaced so the card can
   *  state the real baseline time instead of implying it is always 09:35 — when
   *  early boards fail MIN_SPREAD_SYMBOLS the true baseline is later. */
  baselineAt: number | null;
  /** True when one or more captures at the front of the window were skipped for
   *  failing MIN_SPREAD_SYMBOLS, so the UI can say the baseline slipped. */
  baselineDelayed: boolean;
  runners: TfRaceRunner[];
  newEntrants: TfRaceRunner[];
  /** Every interval in which a name qualified as climbing into the top slice. */
  climbHistory: TfClimbInterval[];
}

/**
 * One ranked TradeFinder board, at one capture time — the unit the point-in-time
 * form below is built from.
 */
export interface TfBoardAt {
  /** Minutes past midnight IST of the capture this board came from. */
  minuteIST: number;
  capturedAt: string;
  /** symbol → 1-based rank by TF R-Factor (1 = highest). */
  rank: Map<string, number>;
  /** symbol → TF R-Factor. */
  rFactor: Map<string, number>;
  /** symbol → TF's own % change on the day (the ONLY direction TF gives us). */
  pctChange: Map<string, number | null>;
  /** How many symbols separated above R = 1 — the MIN_SPREAD_SYMBOLS measure. */
  spread: number;
}

/** A race runner as of a specific minute, carrying the accumulation RATE. */
export interface TfRunnerAt {
  symbol: string;
  rankNow: number;
  rankAtBaseline: number;
  /** Places gained since the baseline board. Always > 0 for a runner. */
  climb: number;
  rFactorNow: number;
  /** TF R-Factor `LOOKBACK_MIN` earlier, or null when no earlier board exists. */
  rFactorAgo: number | null;
  /**
   * Accumulation RATE: rFactorNow − rFactorAgo over the trailing window.
   * Null (not 0) when there is no earlier board — "unknown" and "flat" must not
   * collapse, because the selector REJECTS flat and must also reject unknown.
   */
  deltaR: number | null;
  /** Actual minutes spanned by deltaR (now − ago board); null when unknown. */
  deltaRSpanMin?: number | null;
  pctChange: number | null;
}

export interface TfRaceAt {
  /** False when no usable baseline board exists yet — treat as no evidence. */
  available: boolean;
  boardMinuteIST: number | null;
  capturedAt: string | null;
  baselineMinuteIST: number | null;
  /** Ranked by TF R-Factor desc, as the /tf page ranks them. */
  runners: TfRunnerAt[];
}

/** Trailing window for the accumulation rate (minutes). 30 min was measured as
 *  the span over which a frozen board separates from a still-building one — see
 *  the design note in docs/superpowers/specs/2026-08-13-tf-rfactor-selector-design.md. */
export const DELTA_R_LOOKBACK_MIN = 30;

/** Max extra minutes the deltaR baseline may lag the lookback point. After a
 *  capture stall the "30-min" rate silently spanned 60–90 min (audit
 *  2026-12-22); beyond this the rate is UNKNOWN (null), never stretched. */
export const DELTA_R_MAX_LAG_MIN = 15;

function agoBoard(boards: TfBoardAt[], asOfMinuteIST: number, lookbackMin: number): TfBoardAt | null {
  const target = asOfMinuteIST - lookbackMin;
  const ago = [...boards].reverse().find((b) => b.minuteIST <= target) ?? null;
  return ago && ago.minuteIST >= target - DELTA_R_MAX_LAG_MIN ? ago : null;
}

/** Dedupe a scored board by symbol, keeping the highest R (input sorted
 *  desc). Duplicate TF rows used to eat rank slots — rank #8 missing,
 *  duplicate #3 on /live (audit 2026-12-22). */
export function dedupeScored<T extends { symbol: string }>(scored: T[]): T[] {
  const seen = new Set<string>();
  return scored.filter((r) => (seen.has(r.symbol) ? false : (seen.add(r.symbol), true)));
}

const EMPTY_RACE_AT: TfRaceAt = {
  available: false,
  boardMinuteIST: null,
  capturedAt: null,
  baselineMinuteIST: null,
  runners: [],
};

/** Minutes past midnight IST, right now. */
export function istMinutesNow(): number {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  return (
    Number(parts.find((p) => p.type === 'hour')?.value ?? 0) * 60 +
    Number(parts.find((p) => p.type === 'minute')?.value ?? 0)
  );
}

function minutesIST(iso: string): number {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return hour * 60 + minute;
}


/**
 * Every successful board capture (TF_BOARD_ENDPOINTS) for `date`, parsed and ranked, oldest
 * first. One board per CLOCK MINUTE — the collector can write several captures
 * inside one minute and they carry identical values, which would otherwise let
 * a "30 minutes ago" lookup land 30 *captures* back instead.
 *
 * Shared by the display race below and by the point-in-time selector form, so
 * both see byte-identical boards.
 */
export async function getTfBoardsForDate(date: string): Promise<TfBoardAt[]> {
  const captures = await getTfSuccessesForDate(TF_RACE_ENDPOINTS, date);

  const boards: TfBoardAt[] = [];
  for (const capture of raceCaptures(captures)) {
    if (!capture.payloadJson) continue;
    let scored: { symbol: string; rFactor: number; pctChange: number | null }[] = [];
    try {
      scored = parseBoardCapture(capture.endpoint, JSON.parse(capture.payloadJson))
        .filter((r): r is typeof r & { rFactor: number } => r.rFactor != null && Number.isFinite(r.rFactor))
        .map((r) => ({ symbol: r.symbol.toUpperCase(), rFactor: r.rFactor, pctChange: r.pctChange }))
        .sort((a, b) => b.rFactor - a.rFactor);
      scored = dedupeScored(scored);
    } catch {
      continue; // a malformed capture contributes nothing, never a crash
    }
    if (scored.length === 0) continue;
    const minuteIST = minutesIST(capture.capturedAt);
    // Collapse same-minute duplicates: keep the FIRST, which is the one whose
    // timestamp the rest of the pipeline reports.
    if (boards.length > 0 && boards[boards.length - 1].minuteIST === minuteIST) continue;
    boards.push({
      minuteIST,
      capturedAt: capture.capturedAt,
      rank: new Map(scored.map((s, i) => [s.symbol, i + 1])),
      rFactor: new Map(scored.map((s) => [s.symbol, s.rFactor])),
      pctChange: new Map(scored.map((s) => [s.symbol, s.pctChange])),
      spread: scored.filter((s) => s.rFactor > 1).length,
    });
  }
  return dropPreOpen(boards);
}

/**
 * The race AS OF one minute of the session — the form the trade selector needs.
 *
 * Differs from `getTfRaceForWindow` in exactly one way that matters: it uses
 * only boards captured at or before `asOfMinuteIST`, so a replay at 10:15
 * cannot see 10:20's board. That is what makes the backtest and the live path
 * comparable; the display function deliberately always reports the latest.
 *
 * Returns `available: false` — never an empty runner list — when no board has
 * yet cleared MIN_SPREAD_SYMBOLS, because "TF has nothing usable" and "TF says
 * nobody is running" are different facts and the caller must not conflate them.
 */
export function raceAtMinute(
  boards: TfBoardAt[],
  asOfMinuteIST: number,
  maxRank = 20,
  lookbackMin = DELTA_R_LOOKBACK_MIN
): TfRaceAt {
  const upTo = boards.filter((b) => b.minuteIST <= asOfMinuteIST);
  if (upTo.length === 0) return EMPTY_RACE_AT;

  // The baseline is the first board in the window with real spread. The guard
  // exists because TradeFinder zeroes the whole board while resetting for the
  // day (2026-08-10 09:16: all 210 R-Factors exactly 0), and anchoring there
  // ranks symbols in arbitrary order and calls the entire board "climbing".
  const baseline = upTo.find((b) => b.minuteIST >= WINDOW_START_MIN && b.spread >= MIN_SPREAD_SYMBOLS);
  if (!baseline) return EMPTY_RACE_AT;

  // Need two DISTINCT points for a trajectory. Compared on minuteIST, not
  // capturedAt: the minute is what identifies a board here (same-minute captures
  // were already collapsed upstream), and a string compare would also make this
  // depend on timestamp formatting rather than on time.
  const now = upTo[upTo.length - 1];
  if (now.minuteIST === baseline.minuteIST) return EMPTY_RACE_AT;

  const ago = agoBoard(upTo, asOfMinuteIST, lookbackMin);

  const runners: TfRunnerAt[] = [];
  for (const [symbol, rankNow] of now.rank) {
    if (rankNow > maxRank) continue;
    const rankAtBaseline = baseline.rank.get(symbol);
    if (rankAtBaseline == null) continue; // no baseline rank = no measurable climb
    const climb = rankAtBaseline - rankNow;
    if (climb <= 0) continue;
    const rFactorNow = now.rFactor.get(symbol)!;
    const rFactorAgo = ago?.rFactor.get(symbol) ?? null;
    runners.push({
      symbol,
      rankNow,
      rankAtBaseline,
      climb,
      rFactorNow,
      rFactorAgo,
      deltaR: rFactorAgo == null ? null : rFactorNow - rFactorAgo,
      deltaRSpanMin: ago ? now.minuteIST - ago.minuteIST : null,
      pctChange: now.pctChange.get(symbol) ?? null,
    });
  }
  // Strongest R first — same order the /tf board uses (operator, 2026-08-11):
  // a name that climbed 190 places into R 1.5 is a smaller fish than one that
  // climbed 30 into R 2.5. Ties fall back to the larger climb, then better rank.
  runners.sort(
    (a, b) => b.rFactorNow - a.rFactorNow || b.climb - a.climb || a.rankNow - b.rankNow
  );

  return {
    available: true,
    boardMinuteIST: now.minuteIST,
    capturedAt: now.capturedAt,
    baselineMinuteIST: baseline.minuteIST,
    runners,
  };
}

/**
 * THE trade selector's candidates (operator, 2026-10-08): TF's top N by R-Factor
 * that are tradeable (`eligible` — not the 'avoid' lot band, live future), with
 * NO rank-climb filter. Climb was the old gate and it hid TF's strongest names
 * (BANKBARODA #2 and PNB #3 never "climbed" — they started there), while the card
 * showed them: the two disagreed. Momentum is judged by the 30-min R-Factor rise
 * in the selector instead. Still refuses to rank until a usable baseline board
 * exists (MIN_SPREAD_SYMBOLS), exactly as raceAtMinute does.
 */
export function tfCandidatesAtMinute(
  boards: TfBoardAt[],
  asOfMinuteIST: number,
  topN: number,
  eligible: ReadonlySet<string>,
  lookbackMin = DELTA_R_LOOKBACK_MIN
): TfRaceAt {
  const guard = raceAtMinute(boards, asOfMinuteIST, topN, lookbackMin);
  if (!guard.available) return guard;
  // Deliberate (operator rule): TF top-N first, eligibility filter second —
  // the card and engine judge the same top-10 set. Do not reorder.
  const board = boardAtMinute(boards, asOfMinuteIST, topN, lookbackMin);
  return { ...board, baselineMinuteIST: guard.baselineMinuteIST, runners: board.runners.filter((r) => eligible.has(r.symbol)) };
}

/**
 * TF's top-N board as of one minute, WITHOUT the climbed-since-baseline filter.
 *
 * Why this exists alongside `raceAtMinute`: rank-climb is a poor proxy for
 * "accumulating". Rank is relative and has a ceiling, so a name that was
 * already strong at the 09:35 baseline cannot climb much and disappears from a
 * climb-filtered list no matter how much money keeps arriving. Measured on the
 * real boards, that filter hid 6 of TF's top 20 on 2026-08-11 and 8 on
 * 2026-08-12 — including **PNB at TF R 4.33, the second-strongest name on the
 * entire board**, whose only crime was starting high.
 *
 * It fails the other way too: a name that climbed early and then froze stays on
 * a climb-filtered list forever. Frozen R measured −0.286R (n=1160) against
 * +0.474R for genuinely surging names, so the climb filter promotes the losers
 * and hides the winners.
 *
 * `deltaR` is therefore the signal this returns and `climb` is demoted to
 * context. `raceAtMinute` is deliberately left UNCHANGED — the trade selector
 * calls it, and altering what the auto-trader sees is a trade-logic decision
 * that needs its own measurement, not a display change.
 */
export function boardAtMinute(
  boards: TfBoardAt[],
  asOfMinuteIST: number,
  topN = 20,
  lookbackMin = DELTA_R_LOOKBACK_MIN
): TfRaceAt {
  const upTo = boards.filter((b) => b.minuteIST <= asOfMinuteIST);
  if (upTo.length === 0) return EMPTY_RACE_AT;

  const baseline = upTo.find((b) => b.minuteIST >= WINDOW_START_MIN && b.spread >= MIN_SPREAD_SYMBOLS);
  const now = upTo[upTo.length - 1];
  const ago = agoBoard(upTo, asOfMinuteIST, lookbackMin);

  const runners: TfRunnerAt[] = [];
  for (const [symbol, rankNow] of now.rank) {
    if (rankNow > topN) continue;
    const rFactorNow = now.rFactor.get(symbol)!;
    const rFactorAgo = ago?.rFactor.get(symbol) ?? null;
    // A name absent from the baseline board has no measurable climb — reported
    // as its current rank with climb 0, never as a fabricated jump.
    const rankAtBaseline = baseline?.rank.get(symbol) ?? rankNow;
    runners.push({
      symbol,
      rankNow,
      rankAtBaseline,
      climb: rankAtBaseline - rankNow,
      rFactorNow,
      rFactorAgo,
      deltaR: rFactorAgo == null ? null : rFactorNow - rFactorAgo,
      deltaRSpanMin: ago ? now.minuteIST - ago.minuteIST : null,
      pctChange: now.pctChange.get(symbol) ?? null,
    });
  }
  runners.sort((a, b) => b.rFactorNow - a.rFactorNow || a.rankNow - b.rankNow);

  return {
    available: runners.length > 0,
    boardMinuteIST: now.minuteIST,
    capturedAt: now.capturedAt,
    baselineMinuteIST: baseline?.minuteIST ?? null,
    runners,
  };
}

/**
 * Ranks every symbol by TF's own R-Factor at each successful board
 * capture (TF_BOARD_ENDPOINTS) inside today's 09:45–11:00 IST window, then reports who climbed
 * from the FIRST capture in that window to the LATEST. `maxRank` keeps the
 * race to names actually near the front (mirrors rank-tracker's `maxRank=20`).
 */
export async function getTfRaceForWindow(date: string, maxRank = 20, limit = 20): Promise<TfRaceResult> {
  const empty: TfRaceResult = {
    date,
    hasRace: false,
    captureTimes: [],
    baselineAt: null,
    baselineDelayed: false,
    runners: [],
    newEntrants: [],
    climbHistory: [],
  };

  const captures = await getTfSuccessesForDate(TF_RACE_ENDPOINTS, date);

  const rawWindow = raceCaptures(captures).filter((c) => {
    const min = minutesIST(c.capturedAt);
    return min >= WINDOW_START_MIN && min <= WINDOW_END_MIN;
  });
  if (rawWindow.length < 2) return empty;

  // Score every in-window capture ONCE, keeping the ranked board and how many
  // symbols actually separated above R=1 (the spread measure the guard uses).
  const scoredCaptures = rawWindow.map((capture) => {
    let scored: { symbol: string; rFactor: number }[] = [];
    if (capture.payloadJson) {
      try {
        scored = parseBoardCapture(capture.endpoint, JSON.parse(capture.payloadJson))
          .filter((r): r is typeof r & { rFactor: number } => r.rFactor != null)
          .map((r) => ({ symbol: r.symbol.toUpperCase(), rFactor: r.rFactor }))
          .sort((a, b) => b.rFactor - a.rFactor);
        scored = dedupeScored(scored);
      } catch {
        /* a malformed capture just contributes an empty board, not a crash */
      }
    }
    const board = new Map<string, number>();
    scored.forEach((s, i) => board.set(s.symbol, i + 1));
    return {
      capturedAt: capture.capturedAt,
      board,
      scored,
      spread: scored.filter((s) => s.rFactor > 1).length,
    };
  });

  // THE GUARD. Drop degenerate boards from the FRONT only — they are unusable
  // as a baseline but perfectly fine to have happened. Once a capture with real
  // spread appears, everything from there on is kept, including any later thin
  // board, because by then we are measuring against a sound yardstick.
  const firstUsable = scoredCaptures.findIndex((c) => c.spread >= MIN_SPREAD_SYMBOLS);
  if (firstUsable === -1) return empty;
  const inWindow = scoredCaptures.slice(firstUsable);
  if (inWindow.length < 2) return empty;

  const rankBoards = inWindow.map((c) => c.board);
  const rFactorNowBySymbol = new Map<string, number>();
  for (const s of inWindow[inWindow.length - 1].scored) rFactorNowBySymbol.set(s.symbol, s.rFactor);

  const allSymbols = new Set<string>();
  for (const board of rankBoards) for (const symbol of board.keys()) allSymbols.add(symbol);

  const lastIdx = rankBoards.length - 1;
  const runners: TfRaceRunner[] = [];
  const newEntrants: TfRaceRunner[] = [];
  const climbHistory: TfClimbInterval[] = [];
  for (const symbol of allSymbols) {
    const track = rankBoards.map((board) => board.get(symbol) ?? null);
    const rankAtWindowStart = track[0];
    let active: TfClimbInterval | null = null;
    for (let i = 1; i < rankBoards.length; i++) {
      const currentRank = rankBoards[i].get(symbol) ?? null;
      const qualifies =
        currentRank != null &&
        currentRank <= maxRank &&
        (rankAtWindowStart == null || rankAtWindowStart - currentRank > 0);
      if (qualifies && active == null) {
        active = {
          symbol,
          enteredAt: new Date(inWindow[i].capturedAt).getTime(),
          exitedAt: null,
          entryRank: currentRank,
          exitRank: null,
        };
      } else if (!qualifies && active != null) {
        active.exitedAt = new Date(inWindow[i].capturedAt).getTime();
        active.exitRank = currentRank;
        climbHistory.push(active);
        active = null;
      }
    }
    if (active != null) climbHistory.push(active);

    const rankNow = rankBoards[lastIdx].get(symbol);
    if (rankNow == null || rankNow > maxRank) continue;
    const rFactorNow = rFactorNowBySymbol.get(symbol) ?? null;
    if (rankAtWindowStart == null) {
      newEntrants.push({ symbol, rankNow, rankAtWindowStart: null, deltaSinceWindowStart: null, rFactorNow, isNew: true, track });
    } else {
      const delta = rankAtWindowStart - rankNow; // positive = climbed toward #1
      if (delta > 0) {
        runners.push({ symbol, rankNow, rankAtWindowStart, deltaSinceWindowStart: delta, rFactorNow, isNew: false, track });
      }
    }
  }
  // Ordered by TF's own R-Factor, strongest first (operator, 2026-08-11). WHO is
  // climbing is still the entry criterion — a name only appears here if it
  // gained ground since the baseline — but among those, the board should read
  // strongest-first, so the biggest R sits at the top rather than whoever
  // happened to travel the most rank places. A name that climbed 190 places into
  // R 1.5 is a smaller fish than one that climbed 30 into R 2.5.
  // Ties fall back to the larger climb, then the better current rank.
  const byRFactor = (a: TfRaceRunner, b: TfRaceRunner): number =>
    (b.rFactorNow ?? Number.NEGATIVE_INFINITY) - (a.rFactorNow ?? Number.NEGATIVE_INFINITY) ||
    (b.deltaSinceWindowStart ?? 0) - (a.deltaSinceWindowStart ?? 0) ||
    a.rankNow - b.rankNow;
  runners.sort(byRFactor);
  newEntrants.sort(byRFactor);
  climbHistory.sort((a, b) => Number(b.exitedAt == null) - Number(a.exitedAt == null) || b.enteredAt - a.enteredAt);

  return {
    date,
    hasRace: true,
    captureTimes: inWindow.map((c) => new Date(c.capturedAt).getTime()),
    baselineAt: new Date(inWindow[0].capturedAt).getTime(),
    baselineDelayed: firstUsable > 0,
    runners: runners.slice(0, limit),
    newEntrants: newEntrants.slice(0, limit),
    climbHistory,
  };
}

/** TradeFinder's own per-INDEX R-Factor — the /sector-scope numbers. */
export interface TfSectorRow {
  name: string;
  rFactor: number | null;
}

/**
 * TF's sector board for `date`, strongest first, from the latest successful
 * sector-values capture (TF_INDEX_ENDPOINTS — sector_scope embeds the old
 * `daily-index` list).
 *
 * EVIDENCE ONLY, and deliberately so. It is attached to the scan context so the
 * operator and the AI can SEE which sectors TradeFinder rates strongest, but
 * nothing gates, ranks or sizes on it: there is no measurement that sector
 * R-Factor improves outcomes, and this codebase's standing rule is that an
 * unmeasured signal does not get to touch the money path. Promoting it needs a
 * replay showing it separates winners from losers — see the design note in
 * docs/superpowers/specs/2026-08-13-tf-selector-ranking-and-board-design.md.
 *
 * NOTE FOR ANY FUTURE NARRATION: these are R-FACTORS, not percentages. Handing
 * the raw number to a model invites "BANK is up 3.35%", which is false and
 * exactly the class of fabrication `describeOptionChain` exists to prevent.
 * Convert to finished English before it reaches a prompt, and re-run
 * scripts/dry-run-commentary.ts when you do.
 */
export async function getTfSectorBoard(date: string): Promise<{ capturedAt: string | null; rows: TfSectorRow[] }> {
  try {
    const row = await getNewestTfSuccess(TF_INDEX_ENDPOINTS, { date });
    if (!row?.payloadJson) return { capturedAt: null, rows: [] };
    const parsed = parseTfIndices(row.endpoint, JSON.parse(row.payloadJson))
      .filter((r) => r.value != null)
      .map((r) => ({ name: r.name, rFactor: r.value }))
      .sort((a, b) => (b.rFactor ?? 0) - (a.rFactor ?? 0));
    return { capturedAt: row.capturedAt, rows: parsed };
  } catch {
    // Missing sector evidence is never an error worth failing a scan over.
    return { capturedAt: null, rows: [] };
  }
}
