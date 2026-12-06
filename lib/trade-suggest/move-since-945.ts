import { dayMoveFromBars, sinceEntryFromBars } from '@/lib/tf-live/context';
import { tfMoveFreshness } from '@/lib/tf-live/selector';
import type { MoveFreshness } from './move-freshness';

/**
 * "Moved since 09:45" + its freshness profile, from the 09:45 CANDLE — exactly the selector's own check ⑧
 * (sinceEntryFromBars + dayMoveFromBars → tfMoveFreshness). Every note the AI reads uses this, never the
 * recorded quote's 09:45 price, which lags: KALYANKJIL 2026-12-03 read −0.29% "quiet" off ~₹689 (a price
 * the 09:45 candle, 690.20–695.80, never traded) while the gate correctly saw −1.15% from ₹695.10, so the
 * AI was told "skip, it's quiet" at 10:00 and bought it at 10:05. `sinceEntryPct` stays price-signed
 * (up = positive), as the field always was; the profile is judged the trade's way.
 */
export function moveSince945(
  bars: { bucketTs: number; open: number }[],
  price: number | null,
  side: 'CE' | 'PE'
): { sinceEntryPct: number | null; moveFreshness: MoveFreshness } {
  const since = sinceEntryFromBars(bars, price, side);
  return {
    sinceEntryPct: since == null ? null : side === 'CE' ? since : -since,
    moveFreshness: tfMoveFreshness({ sinceEntryPct: since, dayMovePct: dayMoveFromBars(bars, price, side) }),
  };
}
