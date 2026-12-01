/**
 * `auto_trade_today` reshaped so the day's BOOK fits AI v2's read cap (data.ts MAX_RESPONSE_CHARS = 8,000).
 *
 * Measured on production 2026-12-01: GET /api/auto-trade put `trades` at char ~5,280 — after `settings` and
 * 4,459 chars of `settingDefs` — so v2 saw at most part of the first trade (27 Nov: three trades, 7,510 chars,
 * cut after the first), and could not read an open trade's `entryKind` / `entryZone` at all. Same data, the
 * book first: date, trades, pending, today; then the rest; the long `decisions` log (12–25k) last.
 * `settingDefs` (each setting's static label, range and help — nothing about the day) is dropped.
 *
 * Pure (no imports), so a CI bench can pin it without a DB.
 */
export function bookFirst(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const { settingDefs, date, nowIST, trades, pending, today, decisions, ...rest } = data as Record<string, unknown>;
  void settingDefs;
  return { date, nowIST, trades, pending, today, ...rest, decisions };
}
