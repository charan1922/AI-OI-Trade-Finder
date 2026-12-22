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

/** Ranks inside top-N not shown (ineligible: avoid lot band / no live future). */
export function missingRanks(shownRanks: number[], rankLimit: number): number[] {
  const shown = new Set(shownRanks);
  return Array.from({ length: rankLimit }, (_, i) => i + 1).filter((r) => !shown.has(r));
}

/** Visible reason an Illiquid row is illiquid — never a bare label/blanks. */
export function illiquidReason(spreadPct: number | null, hasDepth: boolean): string {
  if (spreadPct == null) return hasDepth ? 'no spread reading' : 'no order book';
  return `spread ${spreadPct.toFixed(2)}% too wide`;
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
