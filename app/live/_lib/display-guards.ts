/**
 * Pure display guards for /live (2026-12-22 evidence pass). No fabricated
 * numbers: unavailable renders as unavailable, expired verdicts expire, and
 * missing ranks are explained instead of silently gapped.
 */

/** TAKE/WATCH verdicts are present-tense claims; they expire at entry-window
 *  end or market close (15:30 IST), whichever is first. */
export function verdictExpiry(nowMin: number, windowEndMin: number): string | null {
  const closeMin = 15 * 60 + 30;
  if (nowMin >= closeMin) return 'Market closed — verdicts expired at 15:30 IST. Board shown for review only.';
  if (nowMin > windowEndMin)
    return `Entry window closed at ${hhmm(windowEndMin)} IST — verdicts expired. Board shown for review only.`;
  return null;
}

export const hhmm = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** TF top-N names the card hides because we can't trade them (not in the
 *  eligible set: avoid lot band, no live future, or not in our F&O list).
 *  Built from the ACTUAL filtered names, never inferred from rank gaps — a
 *  board with fewer than N names has gaps that are not ineligibility. */
export function hiddenRunners(
  topN: readonly { symbol: string; rankNow: number }[],
  eligible: ReadonlySet<string>
): { rank: number; symbol: string }[] {
  return topN
    .filter((r) => !eligible.has(r.symbol))
    .map((r) => ({ rank: r.rankNow, symbol: r.symbol }))
    .sort((a, b) => a.rank - b.rank);
}

/** Why a row has no spread. Measured 2026-12-22 on prod: 168 stocks recorded,
 *  only 16 had a futures order-book read — the poller reads the book only for
 *  the names the app may trade (Fyers data budget). So an empty spread means
 *  "we did not look", never "nobody is trading it". */
export const SPREAD_NOT_CHECKED_HELP =
  "Not checked: no bid/ask came back for this stock this cycle. To stay inside the Fyers data limit, the full order book is read only for the stocks the app may trade (open trades and TF candidates); the rest rely on the 5-min price snapshot. Its liquidity is unknown — not bad.";

/** Badge text for a row the setup score marks illiquid. An unread spread is
 *  labelled as unknown, not as illiquid. */
export function illiquidLabel(spreadPct: number | null): string {
  if (spreadPct == null) return 'Spread not checked';
  return `Illiquid · spread ${spreadPct.toFixed(2)}% too wide`;
}

/** ₹ Cr guard: 0/negative/NaN is unavailable, never "₹0 Cr" as a real value. */
export function fmtCrGuard(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '—';
  return n >= 100 ? `₹${Math.round(n)}Cr` : `₹${n.toFixed(1)}Cr`;
}

/** Heatmap EOD staleness: session date is not today (IST) => stale label. */
export function heatmapStaleNote(sessionDate: string | null | undefined, todayIst: string): string | null {
  if (!sessionDate || sessionDate === todayIst) return null;
  return `Stale EOD — showing ${sessionDate}, not today (${todayIst}).`;
}
