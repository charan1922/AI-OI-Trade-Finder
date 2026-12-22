import { NextResponse } from 'next/server';
import type { LiveUrgencyRow } from '@/app/live/_lib/types';
import { prisma } from '@/lib/db';
import { isMarketHours, todayIST } from '@/lib/market-data';
import { approximateTfRFactor, computeRFactor } from '@/lib/r-factor';
import { getNseOiLatestForSymbols } from '@/lib/fyers/candle-store';
import { freshestEqQuote, getLatestQuoteSnapshots, type QuoteSnapshot } from '@/lib/fyers/quote-snapshots';
import { bookSpreadPctRounded } from '@/lib/market-data/book-spread';
import { getNseOiRowMap, LIVE_PATH_NSE_WAIT_MS } from '@/lib/nse/combined-oi';
import type { OiStock } from '@/lib/nse/pulse';
import { addToUniverse } from '@/lib/fyers/symbols';
import {
  changeSinceEntryWindow,
  computeOiUrgency,
  getIntradaySeriesForSymbols,
  recordIntradayOi,
} from '@/lib/signals/oi-intraday';
import { evaluateBreakout } from '@/lib/breakout';
import { ensureBreakoutContext, getBreakoutContext } from '../_lib/breakout-context';
import { buildClosingSnapshot } from '../_lib/closing-snapshot';
import { classifyFno, excludeReasonLabel, loadFnoUniverse } from '../_lib/fno-universe';
import { ensureMorningContext, getMorningContext } from '../_lib/morning-candles';
import { cachedQuoteResponse } from '../_lib/quote-response-cache';
import { buildLiveRFactorInput, MIN_SESSION_FRACTION, sessionFractionElapsed } from '../_lib/rfactor-inputs';
import { loadRFactorBaselines } from '../_lib/rfactor-baselines';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/live/quote
 * Body: { symbols?: string[], fresh?: boolean }
 *
 * Returns real-time bid/ask spread, order-book imbalance, live futures OI level
 * and turnover for a watchlist — the live "urgency" signal. Off-hours it returns
 * { marketOpen: false } and NO rows (the order book only exists when the market
 * is open — never synthesized).
 *
 * Identical concurrent/near-simultaneous requests (multiple windows or users on
 * /live) share ONE computation through quote-response-cache.ts — a single
 * window's 7s polls always outlive the 6.5s TTL and recompute exactly as
 * before. `fresh: true` (the page's "Refresh all" button) bypasses the cache.
 */
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(
      () => ({}) as { symbols?: unknown; fresh?: unknown; scope?: unknown },
    );
    // A section's whole symbol list is quoted in ONE batched Dhan request (built
    // below), so list size never multiplies Dhan calls. The /live page issues one
    // such request per category section, serialized client-side to ≤1 req/sec. This
    // generous guard only stops a pathological input from ballooning a batch
    // (≤200 symbols ≈ ≤400 instruments, well under Dhan's per-request limit).
    // Deduplicated at the boundary. A repeated name buys nothing downstream (the
    // engine keys everything by symbol) but WOULD inflate the V2 universe size,
    // letting a list of 200 copies of one symbol claim the minute over a genuine
    // 166-name scanner universe (PR#15 re-review).
    const includeAllFno = body.scope === 'sector-scope';
    // TradeFinder's Sector Scope has 210 unique members (including OTHERS).
    // Keep its batch intact; other live watchlists retain their 200-name guard.
    const symbolLimit = includeAllFno ? 220 : 200;
    const symbols: string[] = Array.isArray(body.symbols)
      ? [
          ...new Set(
            (body.symbols as unknown[])
              .slice(0, symbolLimit)
              .map((s) => String(s).trim().toUpperCase())
              .filter(Boolean),
          ),
        ]
      : [];
    const fresh = body.fresh === true;

    // No hardcoded fallback basket — an empty watchlist returns empty rows (each
    // /live section builds its own list via /api/live/nse-watchlist).
    if (symbols.length === 0) {
      return NextResponse.json({
        success: true,
        marketOpen: isMarketHours(),
        rows: [],
        symbols,
      });
    }

    // Sort for cache-key normalization — two windows passing the same symbols
    // in different order must share the same cache entry.
    const sortedSymbols = [...symbols].sort();
    const cacheKey = `${includeAllFno ? 'sector-scope:' : ''}${sortedSymbols.join(',')}`;
    const payload = await cachedQuoteResponse(cacheKey, fresh, () => computeQuotePayload(symbols, includeAllFno));
    return NextResponse.json(payload);
  } catch (error) {
    return NextResponse.json({ success: false, error: (error as Error).message }, { status: 500 });
  }
}

/** The full (uncached) quote computation — exactly the former handler body. */
async function computeQuotePayload(symbols: string[], includeAllFno = false): Promise<object> {
  if (!isMarketHours()) {
    // Post-market: serve the last RECORDED state of the most recent session
    // (oi_intraday + Fyers bars) so the page keeps showing that day's numbers
    // until the next open. Falls back to the old empty response when nothing
    // was recorded (e.g. fresh install).
    const snap = await buildClosingSnapshot(symbols, { includeAvoid: includeAllFno });
    if (snap) return snap;
    return { success: true, marketOpen: false, rows: [], symbols };
  }

  // Live Urgency is F&O-only and never shows the 'avoid' lot-size band. Drop
  // anything that isn't a tradeable F&O name (covers manual entries too) and
  // report what was removed, so the watchlist shrinks visibly, never silently.
  const fno = await loadFnoUniverse(symbols);
  const excluded: { symbol: string; reason: string }[] = [];
  const allowed: string[] = [];
  for (const s of symbols) {
    const cls = classifyFno(fno.get(s));
    if (cls.ok || (includeAllFno && fno.has(s) && cls.reason === 'avoid')) allowed.push(s);
    else
      excluded.push({
        symbol: s,
        reason: excludeReasonLabel(cls.reason ?? 'not-fno'),
      });
  }
  if (allowed.length === 0) {
    return {
      success: true,
      marketOpen: true,
      rows: [],
      symbols: allowed,
      excluded,
    };
  }

  // Resolve equity + near-month futures security IDs DIRECTLY from
  // master_contracts. We deliberately do NOT use batchResolveFutures here:
  // its ensureSynced() gate throws unless the master was synced *today*, but
  // this simulator ships pre-loaded contracts with an older syncDate and has
  // no Master Contracts sync page. Equity IDs are stable, so a slightly stale
  // master still resolves them — and spread/imbalance come from equity depth.
  const today = todayIST();
  const placeholders = allowed.map(() => '?').join(',');
  const snapshots = await prisma.$queryRawUnsafe<{
    symbol: string; instrument: 'EQ' | 'FUT'; bucketTs: number; open: number; high: number; low: number;
    close: number; volume: number; oi: number; atp: number | null; dayVolume: number | null;
    buyQty: number | null; sellQty: number | null; futLtp: number | null;
    futBid: number | null; futAsk: number | null;
  }[]>(
    `SELECT c.symbol, c.instrument, c.bucketTs, c.open, c.high, c.low, c.close, c.volume,
            c.oi, c.atp, c.dayVolume, c.buyQty, c.sellQty, c.futLtp, c.futBid, c.futAsk
       FROM fyers_candles c
       JOIN (SELECT symbol, instrument, MAX(bucketTs) AS bucketTs
               FROM fyers_candles WHERE date = ? AND symbol IN (${placeholders})
              GROUP BY symbol, instrument) latest
         ON latest.symbol = c.symbol AND latest.instrument = c.instrument AND latest.bucketTs = c.bucketTs
      WHERE c.date = ?`,
    today, ...allowed, today,
  );
  const eqMap = new Map(snapshots.filter((row) => row.instrument === 'EQ').map((row) => [row.symbol, row]));
  // Day open per symbol (audit 2026-12-22: Chg% used the latest 5-min
  // candle's open, showing the last bar's move instead of the day's).
  const dayOpenRows = await prisma.$queryRawUnsafe<{ symbol: string; open: number }[]>(
    `SELECT c.symbol, c.open FROM fyers_candles c
       JOIN (SELECT symbol, MIN(bucketTs) AS bucketTs FROM fyers_candles
              WHERE date = ? AND instrument = 'EQ' AND symbol IN (${placeholders}) GROUP BY symbol) first
         ON first.symbol = c.symbol AND first.bucketTs = c.bucketTs
      WHERE c.date = ? AND c.instrument = 'EQ'`,
    today, ...allowed, today,
  ).catch(() => [] as { symbol: string; open: number }[]);
  const dayOpenBySymbol = new Map(dayOpenRows.map((r) => [r.symbol, r.open]));
  const futMap = new Map(snapshots.filter((row) => row.instrument === 'FUT').map((row) => [row.symbol, row]));
  // Canonical market-data observation time: capture it immediately after the
  // Dhan snapshot returns, before baseline/SQLite/context work adds latency.
  const quoteObservedAtMs = Date.now();
  const quoteObservedAt = new Date(quoteObservedAtMs);

  // Per-symbol bhavcopy baselines (20d OI/turnover averages, prev-day OI,
  // prior-day high/low/close) — the fixed EOD anchors the live R-Factor scores
  // against. One query for the whole watchlist.
  const baselines = await loadRFactorBaselines(allowed);

  const now = quoteObservedAt;
  // NSE's combined (fut+opt) OI % per symbol — recorded per 5-min FUT bar by the
  // Fyers poller from the oi-spurts feed. DB-only, one batched query; names not
  // in that feed are simply absent (shown as "—", never faked).
  const nseOi = await getNseOiLatestForSymbols(allowed, today).catch(() => new Map<string, never>());
  const quoteSnaps = await getLatestQuoteSnapshots(allowed, today).catch(() => new Map<string, QuoteSnapshot>());
  // Rich oi-spurts row per symbol (options premium, fut/opt value split, options
  // share, absolute combined OI) — live-feed snapshot through the shared 30s NSE
  // cache. Display columns for the F&O OI Build-up view; missing → "—", never faked.
  //
  // Bounded by LIVE_PATH_NSE_WAIT_MS: an NSE miss from a datacentre IP can stall
  // for tens of seconds (cookie warm-up + API timeout + one retry), and this
  // route must answer well inside the client's 8s abort. Past the cap we take
  // the last captured rows and the fetch finishes in the background — these are
  // display-only columns, so a couple of seconds of age beats a dead request.
  const nseOiRows = await getNseOiRowMap({ maxWaitMs: LIVE_PATH_NSE_WAIT_MS }).catch(
    () => new Map<string, OiStock>(),
  );
  // Fraction of the session elapsed — the Turn-Lvl divisor (same math the
  // R-Factor turnover factor uses, surfaced as its own column).
  const sessionFrac = sessionFractionElapsed(now);
  const rows: LiveUrgencyRow[] = allowed.map((s) => {
    // Names outside the Fyers priority set have no fresh candles (Standard-plan
    // budget, 2026-11-17) — only a batched snapshot each cycle. Use it when it
    // is newer than the last candle's close. A snapshot's open/high/low are the
    // DAY's so far, never a 5-min bar; missing values stay null, never 0.
    // freshestEqQuote is the ONE rule — the /live TF Climbers card's door-2 read prices names with it too.
    const eqQ = freshestEqQuote(eqMap.get(s), quoteSnaps.get(s));
    const futQ = futMap.get(s);
    const ltp = eqQ?.close ?? null;
    const open = quoteSnaps.get(s)?.open ?? dayOpenBySymbol.get(s) ?? 0; // DAY open, never the latest bar's
    const changePctOpen = ltp != null && open > 0 ? ((ltp - open) / open) * 100 : null;

    const base = baselines.get(s);
    const previousClose = base?.priorDayClose ?? null;
    const changePctPrevClose =
      ltp != null && previousClose != null && previousClose > 0
        ? ((ltp - previousClose) / previousClose) * 100
        : changePctOpen;
    const futOi = futQ && futQ.oi > 0 ? futQ.oi : null;
    const avg = base?.futOi20dAvg ?? 0;
    const oiLevel = futOi != null && futOi > 0 && avg > 0 ? futOi / avg : null;
    const turnover =
      futQ?.atp != null && futQ?.dayVolume != null && futQ.atp > 0
        ? futQ.atp * futQ.dayVolume
        : null;
    // Turnover pace: cumulative turnover ÷ (20d full-day avg × session fraction).
    // Decays through the day if the flow dies — unlike raw cumulative turnover.
    const turnoverLvl =
      turnover != null &&
      base?.futTurnover20dAvg != null &&
      base.futTurnover20dAvg > 0 &&
      sessionFrac > MIN_SESSION_FRACTION
        ? turnover / (base.futTurnover20dAvg * sessionFrac)
        : null;
    const oiFeed = nseOi.get(s);
    const oiRow = nseOiRows.get(s);

    // R-Factor: score the live snapshot against the baselines + whatever morning
    // context is already cached (opening-range breakout). Candles are warmed only
    // for the top-N by R-Factor below — NOT per displayed stock — so candle load
    // stays bounded regardless of universe size.
    const rf = buildLiveRFactorInput(
      {
        symbol: s,
        ltp,
        changePctOpen,
        bid: null,
        ask: null,
        futOi,
        turnover,
        dayHigh: eqQ?.high ?? null,
        dayLow: eqQ?.low ?? null,
      },
      base,
      getMorningContext(s),
      now
    );
    const r = rf ? computeRFactor(rf) : null;

    // TradeFinder breakout: FAST half — live LTP + live R-Factor against the
    // 5-min-cached morning-test + level ladder. Null until the symbol's
    // candles are recorded (never fabricated). Context warms below.
    // Breakout keeps the engine's internal 1-10 strength threshold. The App
    // R-Factor shown below is separately calibrated to TF's board and remains
    // display-only, so it cannot alter this evidence grade or order decisions.
    const breakout = evaluateBreakout(getBreakoutContext(s), ltp, r?.rFactor ?? null, changePctOpen);

    const snapQ = quoteSnaps.get(s);
    const snapSpreadPct = bookSpreadPctRounded(snapQ?.bid, snapQ?.ask);
    return {
      symbol: s,
      ltp,
      previousClose,
      changePctPrevClose,
      changePctOpen,
      bid: null,
      ask: null,
      spreadPct: null,
      // Display-only liquidity read from the FUTURES book (see LiveUrgencyRow.futSpreadPct).
      futSpreadPct: bookSpreadPctRounded(futQ?.futBid, futQ?.futAsk),
      // Display-only: the STOCK's own bid/ask from the batched quotes snapshot
      // (names outside the priority set). Never put into spreadPct — the
      // scanner makes its own fresh depth call only when spreadPct is null.
      snapSpreadPct,
      snapSpreadAtMs: snapSpreadPct != null ? (snapQ?.tsMs ?? null) : null,
      imbalance:
        futQ && (futQ.buyQty ?? 0) + (futQ.sellQty ?? 0) > 0
          ? (futQ.buyQty ?? 0) / ((futQ.buyQty ?? 0) + (futQ.sellQty ?? 0))
          : null,
      futOi,
      oiLevel,
      turnover,
      dayHigh: eqQ?.high ?? null,
      dayLow: eqQ?.low ?? null,
      hasDepth: false,
      sinceEntryPct: null, // filled from the recorded intraday series below
      turnoverLvl,
      nseOiPct: oiFeed?.nseOiPct ?? null,
      nseOiSlope30m: oiFeed?.slope30m ?? null,
      // NSE-native columns — straight from the LIVE oi-spurts feed so they match
      // NSE's site exactly (the DB-recorded nseOiPct above lags by up to one poll).
      nseChgOiPct: oiRow?.changeInOiPct ?? null,
      nseChangeInOi: oiRow?.changeInOi ?? null,
      nseVolume: oiRow?.volume ?? null,
      nseUnderlyingValue: oiRow?.underlyingValue ?? null,
      nsePremValueCr: oiRow?.premValueCr ?? null,
      nseFutValueCr: oiRow?.futValueCr ?? null,
      nseOptValueCr: oiRow?.optValueCr ?? null,
      nseTotalValueCr: oiRow?.totalValueCr ?? null,
      nseOptShare: oiRow?.optShare ?? null,
      nseLatestOi: oiRow?.latestOi ?? null,
      nsePrevOi: oiRow?.prevOi ?? null,
      sessionOiChangePct: null,
      oiVelocity: null,
      oiAccel: null,
      oiUrgency: null,
      rFactor: r ? approximateTfRFactor(r.factors) : null,
      rFactorBias: r?.bias ?? null,
      rFactorConfidence: r?.confidence ?? null,
      rFactorAfterEntry: r?.afterEntryWindow ?? null,
      rFactors:
        r?.factors.map((f) => ({
          label: f.label,
          score: f.score,
          vote: f.vote,
          available: f.available,
          detail: f.detail,
        })) ?? null,
      breakout,
    };
  });

  // Enroll the whole watchlist in the Fyers download universe (fire-and-forget):
  // fyers_candles is the candle source now, and the next 5-min Fyers cycle
  // backfills any newly-seen symbol's full-day series.
  void addToUniverse(allowed, today);

  // Warm the morning-candle context (opening-range breakout reference) for ONLY
  // the top-N names by R-Factor — a fixed cost regardless of how many stocks are
  // displayed. The rest keep using prior-day high/low. Fire-and-forget; the
  // opening range populates once the Fyers poller has recorded the symbol
  // (R-Factor never blocks on candles). ensureMorningContext de-dupes across
  // sections (shared per-day cache) and no-ops when fresh/in-flight.
  const WARM_TOP_N = 12;
  [...rows]
    .filter((r) => r.rFactor != null)
    .sort((a, b) => (b.rFactor ?? 0) - (a.rFactor ?? 0))
    .slice(0, WARM_TOP_N)
    .forEach((r) => ensureMorningContext(r.symbol));

  // Warm the TF breakout context for EVERY displayed symbol (fire-and-forget,
  // local SQLite only, per-symbol 5-min refresh cap — see breakout-context.ts
  // for why this warm is wider than the morning-context one).
  for (const s of allowed) ensureBreakoutContext(s, baselines.get(s));

  // Persist this poll into the per-day OI series, then derive intraday urgency
  // (rate of OI build) from the trailing points. Best-effort: a storage hiccup
  // must never break the live quote response.
  try {
    await recordIntradayOi(
      today,
      rows.map((r) => ({
        symbol: r.symbol,
        ltp: r.ltp,
        futOi: r.futOi,
        futOiAvg20d: baselines.get(r.symbol)?.futOi20dAvg ?? null,
        oiLevel: r.oiLevel,
        futTurnover: r.turnover,
        changePctOpen: r.changePctOpen,
        spreadPct: r.spreadPct,
        imbalance: r.imbalance,
        optShare: r.nseOptShare ?? null,
        premValueCr: r.nsePremValueCr ?? null,
      }))
    );
    const seriesMap = await getIntradaySeriesForSymbols(today, allowed);
    for (const r of rows) {
      const series = seriesMap.get(r.symbol) ?? [];
      const u = computeOiUrgency(series);
      if (u.ok) {
        r.sessionOiChangePct = u.sessionOiChangePct;
        r.oiVelocity = u.oiVelocity;
        r.oiAccel = u.oiAccel;
        r.oiUrgency = u.urgencyScore;
      }
      // Move freshness: price change since the entry window opened (09:45 IST).
      r.sinceEntryPct = changeSinceEntryWindow(series, r.ltp);
    }
  } catch (e) {
    console.warn('[live/quote] intraday OI capture failed:', (e as Error).message);
  }

  // OPTION-CHAIN EVIDENCE COLLECTION IS RETIRED (operator decision, 2026-09-15).
  //
  // The shadow used to be scheduled here, and it was the ONLY thing that called
  // Dhan's /v2/optionchain. It gated nothing: measured over 91 pairs across 13
  // sessions it agreed with the scanner 89% of the time, and vetoing the
  // contradictions would have earned +0.017R per trade off n=6 — a fraction of
  // its own error bar (scripts/measure-option-evidence.ts).
  //
  // What it DID cost was the money path. /v2/optionchain is a Quote-API call, so
  // every snapshot drew on the same 1-req/sec per-account budget the live quotes
  // need, through the same process-wide gate. On 2026-09-15 the logs showed the
  // result plainly: "shadow optionchain timed out after 2500ms" firing every
  // minute or two, "marketfeed/quote HTTP 429 — cooling off" alongside it, and
  // the position guard reporting "no usable quote for held contract(s)" against
  // a REAL open position. Research traffic must never compete with pricing an
  // open trade.
  //
  // The collected history is deliberately NOT deleted — Dhan's /v2/optionchain
  // is live-only with no historical endpoint, so those rows cannot be recreated
  // and the measurement script can still read them. lib/option-chain/ and its
  // retention sweep stay; nothing schedules new reads.

  return {
    success: true,
    marketOpen: true,
    asOf: quoteObservedAt.toISOString(),
    date: today,
    rows,
    symbols: allowed,
    excluded,
  };
}
