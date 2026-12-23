import { NextResponse } from 'next/server';
import { todayIST } from '@/lib/market-data';
import { getFyersCandles, getPrevSessionLevels, type StoredFyersBar } from '@/lib/fyers/candle-store';
import { getSuggestions } from '@/lib/trade-suggest/store';
import { addToUniverse } from '@/lib/fyers/symbols';
import { deriveSessionContext } from '@/lib/signals/session-context';
import { loadRFactorBaselines } from '../_lib/rfactor-baselines';
import { choosePrevLevels } from '@/app/live/_lib/chart-math';
import { loadOfficialHolidayDates } from '@/lib/backtest/trading-calendar';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/live/candles?symbol=RELIANCE[&instrument=EQ|FUT]
 *
 * Returns a stock's 5-min intraday candle series for TODAY — the low-latency,
 * any-time access point for the R-Factor, a chart, or an AI agent / loop engine.
 *
 * Served from the `fyers_candles` store, which the autonomous Fyers poller
 * fills full-day every 5 minutes. The API intentionally returns only today's
 * session even though the store retains the newest 20 recorded sessions for
 * replay. FUT rows carry live open interest per bucket. A symbol not yet
 * tracked is enrolled into the download universe here and its full-day series
 * appears within one 5-min cycle. Never fabricates bars — an empty series
 * means we genuinely have none (yet).
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const symbol = (url.searchParams.get('symbol') ?? '').trim().toUpperCase();
    if (!symbol) {
      return NextResponse.json({ success: false, error: 'symbol is required' }, { status: 400 });
    }
    const instParam = (url.searchParams.get('instrument') ?? 'EQ').trim().toUpperCase();
    if (instParam !== 'EQ' && instParam !== 'FUT') {
      return NextResponse.json({ success: false, error: "instrument must be 'EQ' or 'FUT'" }, { status: 400 });
    }

    const date = todayIST();
    const candles: StoredFyersBar[] = await getFyersCandles(symbol, date, instParam);

    // Cold symbol → enroll it; the next Fyers cycle backfills its full day.
    if (candles.length === 0) await addToUniverse([symbol], date);

    return NextResponse.json({
      success: true,
      symbol,
      instrument: instParam,
      date,
      count: candles.length,
      candles,
      sessionContext: deriveSessionContext(candles),
      ...(await (async () => { const lv = await getPrevSessionLevels(symbol, date, instParam).catch(() => ({ high: null, low: null, close: null, date: null }));
        // EQ prev levels: bhavcopy first (same basis as the /live board %),
        // recorded bars only as a fallback; either only if it is the previous session — see choosePrevLevels.
        const base = instParam === 'EQ' ? (await loadRFactorBaselines([symbol], date).catch(() => new Map())).get(symbol) : undefined;
        const prev = choosePrevLevels(
          base ? { close: base.priorDayClose, high: base.priorDayHigh, low: base.priorDayLow, date: base.priorDayDate } : null,
          lv,
          { today: date, holidays: await loadOfficialHolidayDates() },
        );
        const sug = instParam === 'EQ' ? (await getSuggestions(date).catch(() => [])).filter((x) => x.symbol === symbol).at(-1) : undefined;
        return { previousClose: prev.previousClose, previousHigh: prev.previousHigh, previousLow: prev.previousLow,
          previousSessionDate: prev.date, previousLevelsSource: prev.source,
          suggestion: sug ? { optionType: sug.optionType, entry: sug.spotAtSuggest, stop: sug.slSpot, target: sug.targetSpot, suggestedAt: sug.suggestedAt } : null }; })()),
      ...(candles.length === 0 && {
        note: 'No bars yet — symbol enrolled in the Fyers download universe; series backfills within one 5-min cycle.',
      }),
    });
  } catch (error) {
    return NextResponse.json({ success: false, error: (error as Error).message }, { status: 500 });
  }
}
