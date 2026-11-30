/**
 * Cross-check OUR order-block detector (lib/order-blocks/engine.ts, ob-v1.0-single-candle) against a
 * TypeScript port of the most-used open-source reference: `smartmoneyconcepts` (Python, MIT licence,
 * github.com/joshyattridge/smart-money-concepts, smartmoneyconcepts/smc.py — swing_highs_lows() and the
 * detection half of ob(), read at commit 1b62fd6, 2026-04-03). No dependency: the reference is re-written
 * below, line for line. Measurement only — nothing in the app reads this.
 *
 *   npx tsx scripts/compare-order-blocks.ts                     # latest recorded date, every symbol
 *   npx tsx scripts/compare-order-blocks.ts --date=2026-11-09 --symbols=TCS,RELIANCE --swing=3 --verbose
 *   npx tsx scripts/compare-order-blocks.ts --self-test          # the port vs hand-worked smc.py cases, no DB
 *
 * --swing is the reference's swing_length (its default, 50, is sized for daily charts). 3 gives it the
 * same 3-bar right side as our 3/3 pivots (its left side is L-1 = 2 bars).
 *
 * The two rule sets differ ON PURPOSE (docs/superpowers/specs/2026-11-30-order-blocks-research.md §3, §6),
 * so "different" is not "wrong". Every break of structure (BOS) is paired by the SWING it broke — each
 * engine breaks a swing at most once (ours: pivot.used; reference: crossed[]) — and every difference is
 * explained from recorded state, never guessed:
 *   - ours: the engine is stepped bar by bar and the swing it was watching BEFORE each bar is snapshotted,
 *     so "why didn't ours break here" reads the engine's own candidate, ATR and candle;
 *   - reference: its own swing array and "latest swing before this bar" rule.
 * Anything no documented rule explains is printed as CHECK — that is where a real bug would show.
 *
 * Reference facts this port keeps (they are the reference's behaviour, not ours):
 *   - swings use LOOKAHEAD: bar i is a swing high if high[i] equals the max of bars i-L+1 .. i+L
 *     (ties allowed), consecutive same-type swings are thinned, then bar 0 and the last bar are FORCED to
 *     be swings. A BOS on a swing not yet confirmed at that bar is flagged "used future bars";
 *   - BOS = the first close above the MOST RECENT swing high (below the most recent swing low), no
 *     strength test; zone = the candle with the lowest low (highest high) between the swing and the BOS
 *     bar, any colour, ties → the later one; if the BOS bar directly follows the swing, the zone is the
 *     previous candle — for a BULLISH break with top/bottom swapped (reference quirk, kept; the
 *     bearish default is not swapped).
 * Not compared: zone lifecycle (reference "mitigates" on a wick by default, ours invalidates on a close —
 * a documented rule difference), and the reference's volume/strength percentage (display only there).
 */
process.loadEnvFile('.env.local');

import { prisma } from '@/lib/db';
import {
  createObEngine,
  istSessionDate,
  OB_DEFAULT_CONFIG,
  processClosedBar,
  type ObBar,
  type ObPivot,
  type ObSide,
} from '@/lib/order-blocks/engine';
import { loadObBars, OB_SOURCE } from '@/lib/order-blocks/read';

const REFERENCE = 'smartmoneyconcepts smc.py @1b62fd6 (2026-04-03)';

// ── CLI ────────────────────────────────────────────────────────────────────
function arg(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}
const VERBOSE = process.argv.includes('--verbose');
const SWING = Number(arg('swing') ?? '3');
if (!Number.isInteger(SWING) || SWING < 1) throw new Error('--swing must be a positive integer');

// ── Reference port ─────────────────────────────────────────────────────────
type RefSwing = 1 | -1 | null;

/** smc.swing_highs_lows(ohlc, swing_length) — literal port, lookahead included. */
export function refSwingHighsLows(bars: readonly ObBar[], swingLength: number): RefSwing[] {
  const n = bars.length;
  const L = swingLength; // python doubles it to a window of 2L and shifts by L
  const hl: RefSwing[] = new Array<RefSwing>(n).fill(null);
  // high.shift(-L).rolling(2L).max() at i covers bars i-L+1 .. i+L and is NaN unless all 2L exist:
  // i >= 2L-1 (rolling needs 2L shifted values) and i+L <= n-1 (shifted values past the end are NaN).
  for (let i = 2 * L - 1; i + L <= n - 1; i++) {
    let mx = Number.NEGATIVE_INFINITY;
    let mn = Number.POSITIVE_INFINITY;
    for (let k = i - L + 1; k <= i + L; k++) {
      mx = Math.max(mx, bars[k].high);
      mn = Math.min(mn, bars[k].low);
    }
    if (bars[i].high === mx) hl[i] = 1;
    else if (bars[i].low === mn) hl[i] = -1;
  }
  // Thin consecutive same-type swings (keep the higher high / lower low), all pairs judged on one snapshot.
  for (;;) {
    const pos = hl.flatMap((v, i) => (v === null ? [] : [i]));
    if (pos.length < 2) break;
    const remove = new Array<boolean>(pos.length).fill(false);
    for (let k = 0; k < pos.length - 1; k++) {
      const a = pos[k];
      const b = pos[k + 1];
      if (hl[a] === 1 && hl[b] === 1) {
        if (bars[a].high < bars[b].high) remove[k] = true;
        else remove[k + 1] = true;
      }
      if (hl[a] === -1 && hl[b] === -1) {
        if (bars[a].low > bars[b].low) remove[k] = true;
        else remove[k + 1] = true;
      }
    }
    if (!remove.some(Boolean)) break;
    remove.forEach((r, k) => {
      if (r) hl[pos[k]] = null;
    });
  }
  // Force bar 0 and the last bar to be the opposite of the first / last real swing.
  const pos = hl.flatMap((v, i) => (v === null ? [] : [i]));
  if (pos.length > 0) {
    const first = hl[pos[0]];
    const last = hl[pos[pos.length - 1]];
    hl[0] = first === 1 ? -1 : 1;
    hl[n - 1] = last === -1 ? 1 : -1;
  }
  return hl;
}

interface RefBos {
  side: ObSide;
  swingIndex: number;
  bosIndex: number;
  originIndex: number;
  zoneLow: number;
  zoneHigh: number;
}

/** Largest index in a sorted list that is strictly below `i` (python searchsorted side='left', pos-1). */
function lastBelow(sorted: readonly number[], i: number): number | null {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < i) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? sorted[lo - 1] : null;
}

/** Detection half of smc.ob(): every BOS the reference creates, before its mitigation/removal pass. */
export function refBreaks(bars: readonly ObBar[], hl: readonly RefSwing[]): RefBos[] {
  const out: RefBos[] = [];
  const highs = hl.flatMap((v, i) => (v === 1 ? [i] : []));
  const lows = hl.flatMap((v, i) => (v === -1 ? [i] : []));
  const crossed = new Array<boolean>(bars.length).fill(false);
  for (const side of ['bullish', 'bearish'] as const) {
    const swings = side === 'bullish' ? highs : lows;
    for (let i = 0; i < bars.length; i++) {
      const p = lastBelow(swings, i);
      if (p === null || crossed[p]) continue;
      const through = side === 'bullish' ? bars[i].close > bars[p].high : bars[i].close < bars[p].low;
      if (!through) continue;
      crossed[p] = true;
      // Default = previous candle; the BULLISH default has top/bottom SWAPPED in the reference
      // (obBtm = high, obTop = low), the bearish one does not. Reachable only when i === p + 1.
      let originIndex = i - 1;
      let zoneLow = side === 'bullish' ? bars[i - 1].high : bars[i - 1].low;
      let zoneHigh = side === 'bullish' ? bars[i - 1].low : bars[i - 1].high;
      if (i - p > 1) {
        let best = p + 1;
        for (let k = p + 1; k < i; k++) {
          // ties → the LAST occurrence
          if (side === 'bullish' ? bars[k].low <= bars[best].low : bars[k].high >= bars[best].high) best = k;
        }
        originIndex = best;
        zoneLow = bars[best].low;
        zoneHigh = bars[best].high;
      }
      out.push({ side, swingIndex: p, bosIndex: i, originIndex, zoneLow, zoneHigh });
    }
  }
  return out;
}

// ── Our engine, stepped bar by bar ─────────────────────────────────────────
interface OurBos {
  side: ObSide;
  swingIndex: number;
  bosIndex: number;
  /** null = BOS with no opposite candle in range (engine event bos_no_origin) — no zone. */
  originIndex: number | null;
  zoneLow: number | null;
  zoneHigh: number | null;
}
interface OurSnapshot {
  /** Latest unused swing high / low known by the close of the previous bar — what the engine tests at this bar. */
  up: number | null;
  down: number | null;
  priorAtr: number | null;
}

function runOurs(symbol: string, bars: readonly ObBar[]) {
  const s = createObEngine(symbol, OB_SOURCE, OB_DEFAULT_CONFIG);
  const latestUnused = (list: ObPivot[]) => {
    for (let k = list.length - 1; k >= 0; k--) if (!list[k].used) return list[k];
    return null;
  };
  const snaps: OurSnapshot[] = [];
  const breaks: OurBos[] = [];
  for (let i = 0; i < bars.length; i++) {
    const up = latestUnused(s.highs);
    const down = latestUnused(s.lows);
    snaps.push({ up: up?.barIndex ?? null, down: down?.barIndex ?? null, priorAtr: i > 0 ? (s.atr[i - 1] ?? null) : null });
    const before = s.blocks.length;
    processClosedBar(s, bars[i]);
    // The engine consumes exactly the snapshotted pivot when it breaks structure on this bar.
    for (const [pivot, side] of [
      [up, 'bullish'],
      [down, 'bearish'],
    ] as const) {
      if (!pivot?.used) continue;
      const block = s.blocks.slice(before).find((b) => b.side === side);
      breaks.push({
        side,
        swingIndex: pivot.barIndex,
        bosIndex: i,
        originIndex: block ? block.originBarIndex : null,
        zoneLow: block ? block.zoneLow : null,
        zoneHigh: block ? block.zoneHigh : null,
      });
    }
  }
  const pivotKnownAt = new Map<string, number>(); // `${side}:${barIndex}` → bar index at whose close it was confirmed
  for (const p of s.highs) pivotKnownAt.set(`bullish:${p.barIndex}`, p.barIndex + s.config.right);
  for (const p of s.lows) pivotKnownAt.set(`bearish:${p.barIndex}`, p.barIndex + s.config.right);
  return { breaks, snaps, pivotKnownAt, config: s.config };
}

// ── Explaining differences ─────────────────────────────────────────────────
type Reason =
  | 'MATCH'
  | 'ORIGIN_RULE'
  | 'OURS_NO_ORIGIN'
  | 'SWING_DEFINITION'
  | 'REF_LOOKAHEAD'
  | 'OURS_STRICT_TIMING'
  | 'OURS_NEWER_SWING'
  | 'NOT_STRONG'
  | 'NOT_FRESH_CROSS'
  | 'REF_NEWER_SWING'
  | 'CHECK';

const REASON_TEXT: Record<Reason, string> = {
  MATCH: 'same swing, same BOS bar, same zone candle',
  ORIGIN_RULE: 'same break, different zone candle — ours: last opposite-colour candle (≤ 8 bars, same session); reference: lowest-low / highest-high candle in the leg, any colour',
  OURS_NO_ORIGIN: 'same break; ours found no opposite-colour candle within 8 bars of the same session, so it draws no zone',
  SWING_DEFINITION: 'the swing exists in only one engine — ours: strictly beyond 3 bars each side, known 3 bars later; reference: ties allowed, thinned, bar 0 forced',
  // The next two must stay 0: a reference swing's own window caps the next L bars, so neither engine can
  // break a swing before it is confirmed. A non-zero count would itself expose a porting bug.
  REF_LOOKAHEAD: 'reference broke a swing that is only confirmed by LATER bars (should never happen — port bug?)',
  OURS_STRICT_TIMING: 'the swing was confirmed at the close of the breaking bar itself (should never happen — port bug?)',
  OURS_NEWER_SWING: 'ours was testing a newer unused swing at that bar (it only tests its latest unused swing)',
  NOT_STRONG: 'ours needs a strong same-direction candle (body ≥ 60% of range and ≥ 1.5× ATR) to break structure; the reference needs any close through',
  NOT_FRESH_CROSS: 'ours needs the close to cross the level ON this bar (previous close on the other side); here it had already closed beyond it',
  REF_NEWER_SWING: 'the reference only tests its most recent swing, which at that bar was a different one',
  CHECK: 'NOT explained by any documented rule difference — look at this one',
};

const tick = (p: number) => Math.round(p / OB_DEFAULT_CONFIG.tickSize);

/** Why OURS did not break `swing` (side) at bar i, read from the engine's own snapshot at i. */
function whyOursNot(
  side: ObSide,
  swing: number,
  i: number,
  bars: readonly ObBar[],
  snap: OurSnapshot,
  pivotKnownAt: Map<string, number>
): Reason {
  const known = pivotKnownAt.get(`${side}:${swing}`);
  if (known === undefined) return 'SWING_DEFINITION';
  if (swing + SWING > i) return 'REF_LOOKAHEAD';
  if (known > i - 1) return 'OURS_STRICT_TIMING';
  const candidate = side === 'bullish' ? snap.up : snap.down;
  if (candidate !== swing) return 'OURS_NEWER_SWING';
  const b = bars[i];
  const level = tick(side === 'bullish' ? bars[swing].high : bars[swing].low);
  const prevCl = tick(bars[i - 1].close);
  const cl = tick(b.close);
  // The reference broke here, so the close IS beyond the level; anything else is an anomaly worth a look.
  if (side === 'bullish' ? cl <= level : cl >= level) return 'CHECK';
  const fresh = side === 'bullish' ? prevCl <= level : prevCl >= level;
  if (!fresh) return 'NOT_FRESH_CROSS';
  const body = Math.abs(b.close - b.open);
  const range = b.high - b.low;
  const dirOk = side === 'bullish' ? cl > tick(b.open) : cl < tick(b.open);
  const atr = snap.priorAtr;
  const strong =
    dirOk && atr !== null && atr > 0 && range > 0 && body / range >= OB_DEFAULT_CONFIG.minBodyRatio && body / atr >= OB_DEFAULT_CONFIG.minBodyAtr;
  return strong ? 'CHECK' : 'NOT_STRONG';
}

/** Why the REFERENCE did not break `swing` (side) at bar i; `newer` = the swing it tested instead. */
function whyRefNot(side: ObSide, swing: number, i: number, hl: readonly RefSwing[]): { reason: Reason; newer: number | null } {
  const want = side === 'bullish' ? 1 : -1;
  if (hl[swing] !== want) return { reason: 'SWING_DEFINITION', newer: null };
  const swings = hl.flatMap((v, k) => (v === want ? [k] : []));
  const tested = lastBelow(swings, i);
  return tested === swing ? { reason: 'CHECK', newer: null } : { reason: 'REF_NEWER_SWING', newer: tested };
}

interface Row {
  symbol: string;
  side: ObSide;
  swing: number;
  reason: Reason;
  detail: string;
}

const istHm = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(11, 16);
const rs = (n: number | null) => (n === null ? '—' : n.toFixed(2));

function compareSymbol(symbol: string, bars: readonly ObBar[], dayStart: number, date: string): Row[] {
  const ours = runOurs(symbol, bars);
  const hl = refSwingHighsLows(bars, SWING);
  const ref = refBreaks(bars, hl);
  // Bars from the warm-up session carry their date, so a swing from yesterday is never read as today's.
  const at = (i: number) => {
    const d = istSessionDate(bars[i].startMs);
    return d === date ? istHm(bars[i].startMs) : `${d.slice(5)} ${istHm(bars[i].startMs)}`;
  };
  const zoneOf = (o: OurBos) => (o.originIndex === null ? 'no zone' : `${at(o.originIndex)} ${rs(o.zoneLow)}–${rs(o.zoneHigh)}`);
  // Zone shown low–high even for the reference's swapped bullish default.
  const refZone = (r: RefBos) => `${at(r.originIndex)} ${rs(Math.min(r.zoneLow, r.zoneHigh))}–${rs(Math.max(r.zoneLow, r.zoneHigh))}`;
  // The reference's real lookahead: the "most recent swing" it tests at bar i may only be confirmed by later bars.
  const refNot = (side: ObSide, swing: number, i: number): { reason: Reason; note: string } => {
    const { reason, newer } = whyRefNot(side, swing, i, hl);
    const note =
      newer === null
        ? ''
        : ` · ref was testing swing ${at(newer)}${newer + SWING > i ? ', which only later bars confirm (lookahead)' : ''}`;
    return { reason, note };
  };

  const key = (side: ObSide, swing: number) => `${side}:${swing}`;
  const oursBy = new Map(ours.breaks.map((b) => [key(b.side, b.swingIndex), b]));
  const refBy = new Map(ref.map((b) => [key(b.side, b.swingIndex), b]));
  const rows: Row[] = [];
  const keys = new Set([...oursBy.keys(), ...refBy.keys()]);
  for (const k of keys) {
    const o = oursBy.get(k);
    const r = refBy.get(k);
    const any = o ?? r;
    if (!any) continue;
    // Only breaks that happened on the target date (both engines saw the previous session as warm-up).
    if (Math.max(o?.bosIndex ?? -1, r?.bosIndex ?? -1) < dayStart) continue;
    const { side, swingIndex: swing } = any;
    const head = `${side} swing ${at(swing)} @${rs(side === 'bullish' ? bars[swing].high : bars[swing].low)}`;
    let reason: Reason;
    let detail: string;
    if (o && r) {
      if (o.bosIndex === r.bosIndex) {
        reason = o.originIndex === null ? 'OURS_NO_ORIGIN' : o.originIndex === r.originIndex ? 'MATCH' : 'ORIGIN_RULE';
        detail = `${head}: BOS ${at(o.bosIndex)} · ours ${zoneOf(o)} · ref ${refZone(r)}`;
      } else if (r.bosIndex < o.bosIndex) {
        reason = whyOursNot(side, swing, r.bosIndex, bars, ours.snaps[r.bosIndex], ours.pivotKnownAt);
        detail = `${head}: ref broke at ${at(r.bosIndex)}, ours later at ${at(o.bosIndex)} · ours ${zoneOf(o)} · ref ${refZone(r)}`;
      } else {
        const why = refNot(side, swing, o.bosIndex);
        reason = why.reason;
        detail = `${head}: ours broke at ${at(o.bosIndex)}, ref later at ${at(r.bosIndex)} · ours ${zoneOf(o)} · ref ${refZone(r)}${why.note}`;
      }
    } else if (r) {
      reason = whyOursNot(side, swing, r.bosIndex, bars, ours.snaps[r.bosIndex], ours.pivotKnownAt);
      detail = `${head}: only ref broke it, at ${at(r.bosIndex)} · ref ${refZone(r)}`;
    } else if (o) {
      const why = refNot(side, swing, o.bosIndex);
      reason = why.reason;
      detail = `${head}: only ours broke it, at ${at(o.bosIndex)} · ours ${zoneOf(o)}${why.note}`;
    } else {
      continue;
    }
    rows.push({ symbol, side, swing, reason, detail });
  }
  return rows.sort((a, b) => a.swing - b.swing);
}

// ── Self-test of the port (no DB): expected outputs worked out by hand from smc.py ─────────────
function selfTest(): void {
  const mk = (rows: [number, number, number, number][]): ObBar[] =>
    rows.map(([open, high, low, close], i) => ({ startMs: i * 300_000, endMs: (i + 1) * 300_000, open, high, low, close, volume: 1 }));
  const eq = (name: string, got: unknown, want: unknown) => {
    const g = JSON.stringify(got);
    const w = JSON.stringify(want);
    if (g !== w) throw new Error(`self-test "${name}" FAILED\n  got  ${g}\n  want ${w}`);
    console.log(`  ok  ${name}`);
  };

  // A — L=2: valid i ∈ [3, 7], window i-1..i+2 → high at 3, low at 6; bar 0 / last forced opposite.
  //     Bullish: first close above high[3]=9 is bar 8 → zone = lowest low in bars 4..7 (bar 6).
  const a = mk([
    [4.2, 5, 4, 4.5],
    [5.2, 6, 5, 5.5],
    [6.2, 7, 6, 6.5],
    [8.2, 9, 8, 8.5],
    [7.8, 8, 7, 7.5],
    [6.8, 7, 6, 6.5],
    [5.8, 6, 5, 5.5],
    [7.2, 8, 7, 7.5],
    [9.2, 10, 9, 9.5],
    [8.8, 9, 8, 8.5],
  ]);
  const hlA = refSwingHighsLows(a, 2);
  eq('A swings (L=2, boundary forcing)', hlA, [-1, null, null, 1, null, null, -1, null, null, 1]);
  eq('A breaks', refBreaks(a, hlA), [{ side: 'bullish', swingIndex: 3, bosIndex: 8, originIndex: 6, zoneLow: 5, zoneHigh: 6 }]);

  // B — L=1: lows at 1 and 2 are consecutive → thinning drops 2; first real swing is a LOW so bar 0 is
  //     FORCED to a high; bar 1 closes above it → i === p+1 → bullish default with top/bottom swapped.
  const b = mk([
    [1.6, 2, 1.5, 1.8],
    [1.2, 2.2, 1, 2.1],
    [2.6, 3, 2.5, 2.8],
    [3.2, 3.5, 3, 3.4],
  ]);
  const hlB = refSwingHighsLows(b, 1);
  eq('B swings (thinning + forced bar 0)', hlB, [1, -1, null, 1]);
  eq('B breaks (swapped bullish default)', refBreaks(b, hlB), [
    { side: 'bullish', swingIndex: 0, bosIndex: 1, originIndex: 0, zoneLow: 2, zoneHigh: 1.5 },
  ]);

  // C — L=1: equal highs at 2 and 3 are both swings (ties allowed), thinning keeps the FIRST (2), then
  //     drops 4. Bearish break of low[1]=3 at bar 5 → zone = highest high in 2..4, tie → LAST (bar 3).
  const c = mk([
    [4.2, 5, 4, 4.5],
    [3.8, 4, 3, 3.5],
    [5.2, 6, 5, 5.5],
    [5.2, 6, 5, 5.5],
    [4.8, 5, 4, 4.5],
    [2.8, 3, 1.5, 2],
  ]);
  const hlC = refSwingHighsLows(c, 1);
  eq('C swings (ties + thinning)', hlC, [1, -1, 1, null, null, -1]);
  eq('C breaks (bullish then bearish, tie → last)', refBreaks(c, hlC), [
    { side: 'bullish', swingIndex: 0, bosIndex: 2, originIndex: 1, zoneLow: 3, zoneHigh: 4 },
    { side: 'bearish', swingIndex: 1, bosIndex: 5, originIndex: 3, zoneLow: 5, zoneHigh: 6 },
  ]);
  console.log('self-test passed');
}

// ── Main ───────────────────────────────────────────────────────────────────
async function main() {
  const date =
    arg('date') ??
    String(
      (
        await prisma.$queryRawUnsafe<{ d: string }[]>(`SELECT MAX(date) AS d FROM fyers_candles WHERE instrument = 'EQ'`)
      )[0]?.d ?? ''
    );
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`no recorded EQ candles (date=${date || 'none'})`);
  const symbols =
    arg('symbols')
      ?.split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean) ??
    (
      await prisma.$queryRawUnsafe<{ symbol: string }[]>(
        `SELECT DISTINCT symbol FROM fyers_candles WHERE instrument = 'EQ' AND date = ? ORDER BY symbol`,
        date
      )
    ).map((r) => r.symbol);

  const endOfDayMs = Date.parse(`${date}T23:59:59+05:30`);
  const all: Row[] = [];
  let skippedSymbols = 0;
  for (const symbol of symbols) {
    const { bars } = await loadObBars(symbol, date, endOfDayMs);
    const dayStart = bars.findIndex((b) => b.date === date);
    if (dayStart < 0) {
      skippedSymbols++;
      continue;
    }
    all.push(...compareSymbol(symbol, bars, dayStart, date));
  }

  const counts = new Map<Reason, number>();
  for (const r of all) counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
  const order: Reason[] = [
    'MATCH',
    'ORIGIN_RULE',
    'OURS_NO_ORIGIN',
    'NOT_STRONG',
    'NOT_FRESH_CROSS',
    'SWING_DEFINITION',
    'REF_LOOKAHEAD',
    'OURS_STRICT_TIMING',
    'OURS_NEWER_SWING',
    'REF_NEWER_SWING',
    'CHECK',
  ];
  console.log(`Order-block cross-check · ${date} · ${symbols.length - skippedSymbols} symbols${skippedSymbols ? ` (${skippedSymbols} had no candles)` : ''}`);
  console.log(`ours: ob-v1.0-single-candle (3/3 swings) · reference: ${REFERENCE}, swing_length=${SWING}`);
  console.log(`${all.length} swings broken by at least one engine on ${date}:\n`);
  for (const r of order) {
    const n = counts.get(r) ?? 0;
    if (n === 0 && r !== 'CHECK') continue;
    console.log(`  ${String(n).padStart(5)}  ${r.padEnd(17)} ${REASON_TEXT[r]}`);
  }
  const checks = all.filter((r) => r.reason === 'CHECK');
  if (checks.length > 0) {
    console.log(`\nCHECK — not explained by a documented rule difference (${checks.length}):`);
    for (const r of checks) console.log(`  ${r.symbol.padEnd(12)} ${r.detail}`);
  }
  if (VERBOSE) {
    console.log('\nAll rows:');
    for (const r of all) console.log(`  ${r.symbol.padEnd(12)} ${r.reason.padEnd(17)} ${r.detail}`);
  }
  process.exitCode = checks.length > 0 ? 1 : 0;
}

if (process.argv.includes('--self-test')) {
  try {
    selfTest();
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
} else {
  main()
    .catch((err: Error) => {
      console.error(err.message);
      process.exitCode = 2;
    })
    .finally(() => prisma.$disconnect());
}
