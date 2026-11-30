/**
 * Climbed Stocks for one day — every stock that entered TF Climbers (climbing inside TF's Intraday Boost
 * top TF_RACE_MAX_RANK), ONCE each, with its runs. ONE definition shared by /api/tf/race (the /live
 * Climbed Stocks card) and the poller's end-of-day candle backfill, so the list the operator sees is
 * exactly the list that gets full-day candles. Moved here unchanged from app/api/tf/race/route.ts.
 */
import { getTfEligibleSectors } from '@/lib/trade-suggest/candidates';
import { TF_RACE_MAX_RANK } from '@/lib/trade-suggest/config';
import { climbedStocks, climberIntervals, type ClimbedStock } from './board-view';
import { getTfBoardsForDate, RACE_WINDOW_START_MIN } from './race';
import { LIVE_TF_SELECTOR_CONFIG } from './selector';

/** Exit confirmed only after this long out; shorter dips merge into one run. */
export const CLIMB_GRACE_MIN = 10;
/** A closed run shorter than this is a blip and is not shown. */
export const CLIMB_MIN_STAY_MIN = 5;

/** Every stock that entered TF Climbers on a day, ONCE each, with its runs —
 *  the same "in" test as the cockpit's WATCH/TAKE tiers, steadied for display
 *  (climbedStocks). 2026-10-08: 61 raw entries → 24 stocks. */
export function dayClimbers(
  boards: Awaited<ReturnType<typeof getTfBoardsForDate>>,
  asOfMin: number,
  eligible: ReadonlySet<string>
): ClimbedStock[] {
  const raw = climberIntervals(boards, {
    fromMin: RACE_WINDOW_START_MIN,
    asOfMin,
    topN: TF_RACE_MAX_RANK,
    minDeltaR: LIVE_TF_SELECTOR_CONFIG.minDeltaR,
  }).filter((c) => eligible.has(c.symbol));
  return climbedStocks(raw, { asOfMin, graceMin: CLIMB_GRACE_MIN, minStayMin: CLIMB_MIN_STAY_MIN });
}

/** A whole stored day's Climbed Stocks, as of its last board. Empty when the day has no captures. */
export async function loadDayClimbers(date: string): Promise<{ lastBoardMinute: number | null; climbed: ClimbedStock[] }> {
  const boards = await getTfBoardsForDate(date);
  // Today's eligibility list — the lot bands rarely change, and 'avoid' names
  // never appear on /live (operator rule).
  const eligible = new Set((await getTfEligibleSectors()).keys());
  const lastBoardMinute = boards.at(-1)?.minuteIST ?? null;
  return { lastBoardMinute, climbed: lastBoardMinute == null ? [] : dayClimbers(boards, lastBoardMinute, eligible) };
}
