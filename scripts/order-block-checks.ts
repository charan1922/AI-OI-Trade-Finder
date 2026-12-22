/**
 * Pure checks for the order-block detector (lib/order-blocks/engine.ts).
 * Every candle below is SYNTHETIC — hand-built to exercise one rule — EXCEPT the door-2 regression,
 * which replays the real recorded BOSCHLTD 2026-11-30 candles (scripts/fixtures/boschltd-2026-11-30-ob.json).
 * Run in CI via verify-quant-shadow.ts.
 */
import { readFileSync } from 'node:fs';
import {
  createObEngine,
  OB_DEFAULT_CONFIG,
  processClosedBar,
  replayOrderBlocks,
  type ObBar,
  type ObConfig,
  type OrderBlock,
} from '../lib/order-blocks/engine';
import { snapshotOrderBlocks, summarizeOrderBlocks } from '../lib/order-blocks/read';
import { pickRetestZone, retestItem, retestSpotPlan } from '../lib/order-blocks/retest';
import { DEFAULT_TF_SELECTOR_CONFIG, OB_DOOR_TF_SELECTOR_CONFIG, RETEST_TF_SELECTOR_CONFIG } from '../lib/tf-live/selector';
import {
  OB_DOOR_RULES,
  obDoorBoard,
  obDoorEligible,
  obDoorForBars,
  obDoorItem,
  obDoorTakes,
  pickObDoorZone,
  type ObDoorItem,
  type ObDoorStatus,
} from '../lib/order-blocks/ob-door';
import { LIVE_TF_SELECTOR_CONFIG, selectTfCandidates, type TfSymbolContext } from '../lib/tf-live/selector';
import type { TfRunnerAt } from '../lib/tf-live/race';
import { freshestEqQuote } from '../lib/fyers/quote-snapshots';
import { closeBreaks, OB_SWING_RULES, sessionStructure, structureBreaks, type CloseBreak } from '../lib/order-blocks/structure';
import type { ObPivot } from '../lib/order-blocks/engine';
import { TARGET_RR } from '../lib/trade-suggest/config';
import { describeStructureFlip, structureFlipBreak, structureFlipFromBars } from '../lib/auto-trade/risk/structure-flip';
import { EXIT_ON_STRUCTURE_FLIP } from '../lib/auto-trade/config';

export type CheckFn = (name: string, ok: boolean, detail?: string) => void;

const SESSION_START = Date.parse('2026-11-18T09:15:00+05:30');
const NEXT_SESSION_START = Date.parse('2026-11-19T09:15:00+05:30');
const FIVE_MIN = 300_000;

function bar(i: number, o: number, h: number, l: number, c: number, start = SESSION_START): ObBar {
  return { startMs: start + i * FIVE_MIN, endMs: start + (i + 1) * FIVE_MIN, open: o, high: h, low: l, close: c, volume: 1000 };
}

/**
 * SYNTHETIC base fixture (bullish case):
 *  0..15  quiet bullish warm-up candles, equal highs/lows (ties → no pivots), TR 1.0
 *  16     swing high 101.5 (strictly above 3 left / 3 right) — knowable at bar 19's close
 *  17..19 lower highs
 *  20     bearish ORIGIN candle [99.8, 100.7]
 *  21     strong bullish BOS: closes 102.5 > 101.5
 *  22     moves away (no overlap)
 *  23     wicks into the zone → retest
 *  24     wicks below the zone, closes inside → NOT invalidated
 *  25     closes below the zone → invalidated
 */
function baseBars(): ObBar[] {
  const bars: ObBar[] = [];
  for (let i = 0; i <= 15; i++) bars.push(bar(i, 100, 100.6, 99.6, 100.4));
  bars.push(bar(16, 100, 101.5, 99.6, 100.4));
  for (let i = 17; i <= 19; i++) bars.push(bar(i, 100, 100.8, 99.6, 100.4));
  bars.push(bar(20, 100.6, 100.7, 99.8, 100.0));
  bars.push(bar(21, 100.1, 102.6, 100.0, 102.5));
  bars.push(bar(22, 102.5, 103.0, 102.3, 102.8));
  bars.push(bar(23, 102.0, 102.0, 100.5, 101.5));
  bars.push(bar(24, 101.5, 101.6, 99.5, 100.2));
  bars.push(bar(25, 100.2, 100.3, 99.4, 99.5));
  return bars;
}

/** Mirror prices around 200: bullish ↔ bearish, every rule must hold symmetrically. */
function mirror(bars: ObBar[]): ObBar[] {
  const m = (p: number) => Math.round((200 - p) * 100) / 100;
  return bars.map((b) => ({ ...b, open: m(b.open), close: m(b.close), high: m(b.low), low: m(b.high) }));
}

/** Independent Wilder ATR, straight from the spec's formula. */
function referenceAtr(bars: ObBar[], period: number): (number | null)[] {
  const out: (number | null)[] = [null];
  const trs: number[] = [];
  let atr: number | null = null;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].close;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
    if (atr === null) {
      trs.push(tr);
      if (trs.length === period) atr = trs.reduce((a, v) => a + v, 0) / period;
    } else {
      atr = (atr * (period - 1) + tr) / period;
    }
    out.push(atr);
  }
  return out;
}

const close = (a: number | null | undefined, b: number | null | undefined) =>
  a != null && b != null && Math.abs(a - b) < 1e-9;

export function runOrderBlockChecks(check: CheckFn): void {
  const bars = baseBars();
  const cfg: ObConfig = OB_DEFAULT_CONFIG;

  // ── ATR seed + recurrence ──
  const s = replayOrderBlocks('SYN', 'synthetic', bars, cfg);
  const ref = referenceAtr(bars, cfg.atrPeriod);
  check('ob: ATR is null before 14 true ranges exist', s.atr[13] === null);
  check('ob: ATR seed = mean of the first 14 TRs (bar 0 has none)', close(s.atr[14], ref[14]) && close(s.atr[14], 1.0), String(s.atr[14]));
  check('ob: ATR follows the Wilder recurrence', s.atr.every((v, i) => (v === null ? ref[i] === null : close(v, ref[i]))));

  // ── Pivot causality ──
  const upTo18 = replayOrderBlocks('SYN', 'synthetic', bars.slice(0, 19), cfg);
  check('ob: a swing high is not known before its 3 right-side bars close', upTo18.highs.length === 0);
  const upTo19 = replayOrderBlocks('SYN', 'synthetic', bars.slice(0, 20), cfg);
  check(
    'ob: the swing high is known at the close of bar p+3, priced from bar p',
    upTo19.highs.length === 1 && upTo19.highs[0].barIndex === 16 && upTo19.highs[0].price === 101.5 &&
      upTo19.highs[0].knownAtMs === bars[19].endMs
  );
  check(
    'ob: equal highs/lows never form a pivot',
    s.highs.filter((p) => p.barIndex < 20).map((p) => p.barIndex).join() === '16' && s.lows.every((p) => p.barIndex >= 20)
  );

  // ── No signal at the origin; signal at the BOS close ──
  const stream = createObEngine('SYN', 'synthetic', cfg);
  const perBar = bars.map((b) => processClosedBar(stream, b));
  check('ob: nothing is emitted at the origin candle', !perBar[20].some((e) => e.type === 'ob_confirmed'));
  const conf = perBar[21].find((e) => e.type === 'ob_confirmed');
  check('ob: the block is emitted at the BOS candle close', conf !== undefined && conf.atMs === bars[21].endMs);
  const ob = stream.blocks[0];
  check('ob: exactly one bullish block', stream.blocks.length === 1 && ob.side === 'bullish');
  check('ob: zone = origin candle full wick', ob.zoneLow === 99.8 && ob.zoneHigh === 100.7 && ob.originBarIndex === 20);
  check('ob: confirmedAt is the BOS bar end, after the origin', ob.confirmedAtMs === bars[21].endMs && ob.confirmedAtMs > ob.originStartMs);
  check('ob: records the broken pivot and when it was known', ob.brokenPivotPrice === 101.5 && ob.brokenPivotKnownAtMs === bars[19].endMs);
  check('ob: displacement uses ATR of the bar BEFORE the BOS', close(ob.priorAtr, ref[20]) && close(ob.bodyAtrRatio, 2.4 / (ref[20] as number)));

  // ── Lifecycle ──
  check('ob: the BOS bar overlapping its own zone is not a retest', !perBar[21].some((e) => e.type === 'ob_retested'));
  check('ob: first overlap after confirmation is the retest', perBar[23].some((e) => e.type === 'ob_retested') && ob.firstRetestAtMs === bars[23].endMs);
  check('ob: a wick through the far edge does not invalidate', !perBar[24].some((e) => e.type === 'ob_invalidated'));
  check('ob: a close beyond the far edge invalidates', perBar[25].some((e) => e.type === 'ob_invalidated') && ob.state === 'invalidated' && ob.invalidatedAtMs === bars[25].endMs);

  const sameBar = [...bars.slice(0, 22), bar(22, 102.5, 102.6, 99.4, 99.5)];
  const sb = createObEngine('SYN', 'synthetic', cfg);
  const sbEvents = sameBar.map((b) => processClosedBar(sb, b))[22].map((e) => e.type);
  check(
    'ob: one bar that retests AND closes through emits both, final invalidated',
    sbEvents.join(',') === 'ob_retested,ob_invalidated' && sb.blocks[0].state === 'invalidated'
  );

  // ── Bearish symmetry ──
  const mir = replayOrderBlocks('SYN', 'synthetic', mirror(bars), cfg);
  const mob = mir.blocks[0];
  check(
    'ob: mirrored prices give the symmetric bearish block',
    mir.blocks.length === 1 && mob.side === 'bearish' && mob.zoneLow === 99.3 && mob.zoneHigh === 100.2 &&
      mob.confirmedAtMs === bars[21].endMs && mob.state === 'invalidated' && mob.invalidatedAtMs === bars[25].endMs
  );

  // ── BOS rules ──
  const wickOnly = [...bars.slice(0, 21), bar(21, 100.1, 102.6, 100.0, 101.5)];
  const wo = replayOrderBlocks('SYN', 'synthetic', wickOnly, { ...cfg, minBodyAtr: 1.0 });
  check('ob: a wick above the pivot with a close AT it is not a BOS', wo.blocks.length === 0 && !wo.highs[0].used);

  const twice = [...bars.slice(0, 22), bar(22, 102.5, 102.6, 100.9, 101.0), bar(23, 101.0, 103.6, 100.95, 103.5)];
  const tw = replayOrderBlocks('SYN', 'synthetic', twice, cfg);
  check('ob: a pivot breaks once — a second strong close through it adds nothing', tw.blocks.length === 1);

  const noWarm = replayOrderBlocks('SYN', 'synthetic', bars, { ...cfg, atrPeriod: 30 });
  check('ob: a strong bar without ATR warm-up never qualifies', noWarm.blocks.length === 0);

  const allBull = bars.slice(0, 21).map((b, i) => (i === 20 ? bar(20, 100.0, 100.7, 99.8, 100.4) : b));
  allBull.push(bars[21]);
  const nb = replayOrderBlocks('SYN', 'synthetic', allBull, cfg);
  check(
    'ob: no opposing candle in the lookback → no block, pivot still consumed',
    nb.blocks.length === 0 && nb.events.some((e) => e.type === 'bos_no_origin') && nb.highs[0].used
  );

  const tie = bars.map((b, i) => (i === 17 ? bar(17, 100, 101.5, 99.6, 100.4) : b));
  check('ob: an equal-high tie is not a pivot, so no block', replayOrderBlocks('SYN', 'synthetic', tie, cfg).blocks.length === 0);

  // ── Session policy ──
  const nextDay = [...bars.slice(0, 24), bar(0, 101.0, 101.2, 100.9, 101.1, NEXT_SESSION_START)];
  const nd = createObEngine('SYN', 'synthetic', cfg);
  const ndEvents = nextDay.map((b) => processClosedBar(nd, b));
  check(
    'ob: live zones expire at the last close of their session',
    nd.blocks[0].state === 'expired' && nd.blocks[0].expiredAtMs === bars[23].endMs &&
      ndEvents[24].some((e) => e.type === 'ob_expired')
  );

  const gapOpen = [...bars.slice(0, 21), bar(0, 100.1, 102.6, 100.0, 102.5, NEXT_SESSION_START)];
  const go = replayOrderBlocks('SYN', 'synthetic', gapOpen, cfg);
  const goAcross = replayOrderBlocks('SYN', 'synthetic', gapOpen, { ...cfg, originSameSession: false });
  check(
    "ob: a first-bar BOS never takes yesterday's candle as its origin (same-session rule)",
    go.blocks.length === 0 && go.events.some((e) => e.type === 'bos_no_origin') && goAcross.blocks.length === 1
  );

  // ── Idempotency + ordering ──
  const idem = createObEngine('SYN', 'synthetic', cfg);
  for (const b of bars.slice(0, 22)) processClosedBar(idem, b);
  const again = processClosedBar(idem, bars[21]);
  check('ob: re-delivering the same bar is ignored', again.length === 0 && idem.blocks.length === 1 && idem.bars.length === 22);
  let threw = false;
  try {
    processClosedBar(idem, { ...bars[21], close: 102.4 });
  } catch {
    threw = true;
  }
  check('ob: a revised or out-of-order bar is refused, never absorbed', threw);
  let badBar = false;
  try {
    processClosedBar(createObEngine('SYN', 'synthetic', cfg), { ...bars[0], low: 101 });
  } catch {
    badBar = true;
  }
  check('ob: an OHLC-inconsistent bar is refused', badBar);
  let badCfg = false;
  try {
    createObEngine('SYN', 'synthetic', { ...cfg, left: 0 });
  } catch {
    badCfg = true;
  }
  check('ob: an invalid configuration is refused', badCfg);

  // ── The AI's read (summarizeOrderBlocks) ──
  const live = replayOrderBlocks('SYN', 'synthetic', bars.slice(0, 23), cfg).blocks; // zone [99.8,100.7] active
  const ce = summarizeOrderBlocks(live, 'bullish', 102.8, true);
  check(
    'ob read: for a CE, a bullish zone under price is WITH the trade',
    ce.withTrade?.zoneLow === 99.8 && ce.against === null && ce.insideZone === null && /with this trade/.test(ce.read)
  );
  check('ob read: distance is to the nearest edge', ce.withTrade?.distancePct === Math.round(((102.8 - 100.7) / 102.8) * 10000) / 100);
  const pe = summarizeOrderBlocks(live, 'bearish', 102.8, true);
  check(
    "ob read: for a PE, the same bullish zone under price is AGAINST it (in its path)",
    pe.against?.zoneHigh === 100.7 && pe.withTrade === null && /in this trade's path/.test(pe.read)
  );
  check('ob read: price inside a zone is flagged', summarizeOrderBlocks(live, 'bullish', 100.2, true).insideZone === 'with');
  const broken = summarizeOrderBlocks(s.blocks, 'bullish', 99.5, true);
  check(
    'ob read: a with-trade zone broken by a close is reported, with its time',
    broken.brokenWithTrade?.zoneLow === 99.8 && broken.withTrade === null && /broken by a 5-min close/.test(broken.read)
  );
  check('ob read: no ATR yet → says so, claims nothing', summarizeOrderBlocks(live, 'bullish', 102.8, false).withTrade === null);

  // ── Retest watch-list (lib/order-blocks/retest.ts) ──
  const at = (hhmm: string) => Date.parse(`2026-11-18T${hhmm}:00+05:30`);
  const zone = (over: Partial<OrderBlock> = {}): OrderBlock => ({
    ...ob,
    side: 'bullish',
    zoneLow: 100,
    zoneHigh: 101,
    confirmedAtMs: at('10:00'),
    state: 'confirmed_active',
    firstRetestAtMs: null,
    invalidatedAtMs: null,
    expiredAtMs: null,
    ...over,
  });
  const W = { startMin: 9 * 60 + 45, endMin: 11 * 60 }; // a test window — production passes the runtime settings
  const waiting = retestItem('SYN', 'CE', zone(), 101.6, at('10:30'), W);
  check('retest: an untouched zone is WAITING with its exact plan (stop = zone low)', waiting.status === 'waiting' && waiting.stopSpot === 100 && /WAIT/.test(waiting.call) && /before 11:00/.test(waiting.call));
  check('retest: the time limit comes from the window passed in, not a constant', /before 10:30/.test(retestItem('SYN', 'CE', zone(), 101.6, at('10:00'), { ...W, endMin: 10 * 60 + 30 }).call));
  check('retest: untouched by 11:00 → expired', retestItem('SYN', 'CE', zone(), 101.6, at('11:05'), W).status === 'expired');
  const hit = zone({ state: 'retested', firstRetestAtMs: at('10:40') });
  const trig = retestItem('SYN', 'CE', hit, 100.8, at('10:42'), W);
  check('retest: a candle back in the zone, price still there → TRIGGERED', trig.status === 'triggered' && trig.triggeredAt === '10:35');
  const plan = retestSpotPlan(trig, 100.8);
  check('retest: plan stop floored to MIN_RISK_PCT beyond far edge, TARGET_RR target', plan.slSpot === 99.79 && plan.targetSpot === Math.round((100.8 + TARGET_RR * 1.008) * 100) / 100 && plan.slBasis === 'order-block');
  check('retest: only the first scan after the trigger candle may act (one bar later → MISSED)', retestItem('SYN', 'CE', hit, 100.8, at('10:46'), W).status === 'missed' && retestItem('SYN', 'CE', hit, 100.8, at('10:44'), W).status === 'triggered');
  check('retest: price already back OUT of the zone → MISSED (no chasing)', retestItem('SYN', 'CE', hit, 101.05, at('10:42'), W).status === 'missed');
  check('retest: price at/through the stop → BROKEN', retestItem('SYN', 'CE', hit, 100, at('10:42'), W).status === 'broken');
  check('retest: a zone closed through → BROKEN', retestItem('SYN', 'CE', zone({ state: 'invalidated', invalidatedAtMs: at('10:20') }), 100, at('10:30'), W).status === 'broken');
  check('retest: a trigger candle starting at/after 11:00 → expired', retestItem('SYN', 'CE', zone({ state: 'retested', firstRetestAtMs: at('11:05') }), 100.8, at('11:06'), W).status === 'expired');
  const bear = retestItem('SYN', 'PE', zone({ side: 'bearish', state: 'retested', firstRetestAtMs: at('10:40') }), 100.3, at('10:42'), W);
  const bearPlan = retestSpotPlan(bear, 100.3);
  check('retest: bearish mirror — floored stop beyond zone high, target below', bear.status === 'triggered' && bearPlan.slSpot === 101.3 && bearPlan.targetSpot === Math.round((100.3 - TARGET_RR * 1.003) * 100) / 100);
  const zones = [
    zone({ id: 'early', confirmedAtMs: at('09:40') }),
    zone({ id: 'opp', side: 'bearish', confirmedAtMs: at('10:30') }),
    zone({ id: 'a', confirmedAtMs: at('10:05') }),
    zone({ id: 'b', confirmedAtMs: at('10:20') }),
  ];
  check('retest: uses the latest same-side zone confirmed inside the window', pickRetestZone(zones, 'CE', W)?.id === 'b');
  const diff = (Object.keys(DEFAULT_TF_SELECTOR_CONFIG) as (keyof typeof DEFAULT_TF_SELECTOR_CONFIG)[])
    .filter((k) => JSON.stringify(DEFAULT_TF_SELECTOR_CONFIG[k]) !== JSON.stringify(RETEST_TF_SELECTOR_CONFIG[k]))
    .sort()
    .join(',');
  check(
    'retest: eligibility differs from the breakout selector ONLY in the four breakout-only checks',
    diff === 'maxSinceEntryPct,rejectMoveProfiles,requireBreakout,requireTfBeacon',
    diff
  );

  // ── Door 2: order block + confirmation candle (lib/order-blocks/ob-door.ts, 2026-12-01) ──
  // Zone confirmed at 10:00 (the breakout candle closed then); the NEXT candle is 10:00–10:05.
  const dbar = (hhmm: string, o: number, c: number): ObBar => {
    const t = at(hhmm);
    return { startMs: t, endMs: t + 300_000, open: o, high: Math.max(o, c) + 0.1, low: Math.min(o, c) - 0.1, close: c, volume: 1000 };
  };
  const greenNext = [dbar('09:55', 100.5, 101.5), dbar('10:00', 101.5, 102.0)];
  const redNext = [dbar('09:55', 100.5, 101.5), dbar('10:00', 101.5, 101.2)];
  check('door 2: no candle after the breakout yet → WAITING', obDoorItem('SYN', 'CE', '3/3', zone(), [greenNext[0]], 101.6, at('10:02'), W).status === 'waiting');
  const d2 = obDoorItem('SYN', 'CE', '3/2', zone(), greenNext, 102, at('10:05'), W);
  check(
    'door 2: next candle closes green, first scan after it → TRIGGERED, stop = zone low',
    d2.status === 'triggered' && d2.confirmedBy === '10:00' && d2.stopSpot === 100 && d2.rule === '3/2' && /BUY CE/.test(d2.call)
  );
  check('door 2: next candle closes red → NO ENTRY (no confirmation)', obDoorItem('SYN', 'CE', '3/3', zone(), redNext, 101.2, at('10:05'), W).status === 'no-confirmation');
  check(
    'door 2: only the first scan after the confirmation candle may act (one bar later → MISSED)',
    obDoorItem('SYN', 'CE', '3/3', zone(), greenNext, 102, at('10:10'), W).status === 'triggered' &&
      obDoorItem('SYN', 'CE', '3/3', zone(), greenNext, 102, at('10:11'), W).status === 'missed'
  );
  check('door 2: price at/through the stop → BROKEN', obDoorItem('SYN', 'CE', '3/3', zone(), greenNext, 100, at('10:05'), W).status === 'broken');
  check('door 2: no live price → MISSED, never a guess', obDoorItem('SYN', 'CE', '3/3', zone(), greenNext, null, at('10:05'), W).status === 'missed');
  check('door 2: a zone closed through → BROKEN', obDoorItem('SYN', 'CE', '3/3', zone({ state: 'invalidated', invalidatedAtMs: at('10:20') }), greenNext, 102, at('10:05'), W).status === 'broken');
  check(
    'door 2: a confirmation candle starting at/after the window end → EXPIRED',
    obDoorItem('SYN', 'CE', '3/3', zone({ confirmedAtMs: at('11:00') }), [dbar('11:00', 101.5, 102)], 102, at('11:05'), W).status === 'expired'
  );
  const bearNext = [dbar('10:00', 100.8, 100.2)];
  const d2bear = obDoorItem('SYN', 'PE', '3/3', zone({ side: 'bearish' }), bearNext, 100.2, at('10:05'), W);
  check('door 2: bearish mirror — red confirmation, stop at the zone high', d2bear.status === 'triggered' && d2bear.stopSpot === 101);
  check(
    'door 2: a GREEN next candle does not confirm a PUT',
    obDoorItem('SYN', 'PE', '3/3', zone({ side: 'bearish' }), greenNext, 100.2, at('10:05'), W).status === 'no-confirmation'
  );
  check('door 2: uses the latest same-side zone confirmed today inside the window', pickObDoorZone(zones, 'CE', at('09:15'), W)?.id === 'b');
  check(
    'door 2: rules are the engine default (3/3) and the 3/2 variant, nothing else changed',
    OB_DOOR_RULES.length === 2 &&
      OB_DOOR_RULES[0].config === OB_DEFAULT_CONFIG &&
      JSON.stringify({ ...OB_DOOR_RULES[1].config, right: 3 }) === JSON.stringify(OB_DEFAULT_CONFIG) &&
      OB_DOOR_RULES[1].config.right === 2
  );
  const doorDiff = (Object.keys(DEFAULT_TF_SELECTOR_CONFIG) as (keyof typeof DEFAULT_TF_SELECTOR_CONFIG)[])
    .filter((k) => JSON.stringify(DEFAULT_TF_SELECTOR_CONFIG[k]) !== JSON.stringify(OB_DOOR_TF_SELECTOR_CONFIG[k]))
    .sort()
    .join(',');
  check(
    'door 2: eligibility differs from the breakout selector ONLY in the five chart-timing checks',
    doorDiff === 'maxSinceEntryPct,rejectMoveProfiles,requireBreakout,requireNotChasing,requireTfBeacon',
    doorDiff
  );
  check('door 2: the breakout selector still requires "don\'t chase"', DEFAULT_TF_SELECTOR_CONFIG.requireNotChasing === true && RETEST_TF_SELECTOR_CONFIG.requireNotChasing === true);

  // Real-candle regression: BOSCHLTD 2026-11-30 (the trade order-block.com took, door 1 blocked by "don't chase").
  const fx = JSON.parse(readFileSync('scripts/fixtures/boschltd-2026-11-30-ob.json', 'utf8')) as {
    bars: [string, number, number, number, number, number, number][];
  };
  const bosch = fx.bars.map(([date, ts, o, h, l, c, v]) => ({ date, startMs: ts * 1000, endMs: ts * 1000 + 300_000, open: o, high: h, low: l, close: c, volume: v }));
  const scan1030 = Date.parse('2026-11-30T10:30:00+05:30');
  const upTo = bosch.filter((b) => b.endMs <= scan1030);
  const real = obDoorForBars('BOSCHLTD', 'CE', upTo, '2026-11-30', 51375, scan1030, W);
  check(
    'door 2 (real candles): BOSCHLTD 2026-11-30 10:30 → TRIGGERED on the 3/2 zone 50,720–50,870 confirmed by the 10:20 candle',
    real?.status === 'triggered' && real.rule === '3/2' && real.zoneLow === 50720 && real.zoneHigh === 50870 && real.confirmedBy === '10:20',
    JSON.stringify(real)
  );
  const day1130 = upTo.filter((b) => b.date === '2026-11-30');
  const only33 = pickObDoorZone(replayOrderBlocks('BOSCHLTD', 'fixture', upTo, OB_DEFAULT_CONFIG).blocks, 'CE', day1130[0].startMs, W);
  check('door 2 (real candles): the 3/3 rule alone finds NO bullish zone that morning — why 3/2 is in the door', only33 === null);
  check(
    'door 2 (real candles): one bar later the chance has passed (no late entry)',
    obDoorForBars('BOSCHLTD', 'CE', bosch.filter((b) => b.endMs <= scan1030 + 300_000), '2026-11-30', 51625, scan1030 + 300_000 + 60_000, W)?.status === 'missed'
  );

  // ── BOS / CHoCH (lib/order-blocks/structure.ts, 2026-12-01) — LuxAlgo / smartmoneyconcepts definition ──
  // Swing highs: an OLDER one at 103 (bar 1) and the most recent at 102 (bar 2), both known by bar 5's close.
  const barsCB: ObBar[] = [
    bar(0, 100, 100.4, 99.8, 100.1),
    bar(1, 100.1, 103, 100, 100.2),
    bar(2, 100.2, 102, 100, 100.1),
    bar(3, 100.1, 100.4, 99.8, 100.1),
    bar(4, 100.1, 100.4, 99.8, 100.1),
    bar(5, 100.1, 101.95, 100, 101.9),
    bar(6, 101.9, 102.3, 101.8, 102.2), // small candle, CLOSES above 102 → the break
    bar(7, 102.2, 102.6, 102.1, 102.5), // still above 102 — spent, not a new break
    bar(8, 102.5, 103.4, 102.4, 103.2), // closes above the OLDER 103 swing — LuxAlgo never falls back to it
    bar(9, 103.2, 103.5, 103, 103.3),
  ];
  const piv = (kind: 'high' | 'low', barIndex: number, price: number): ObPivot => ({
    kind,
    barIndex,
    price,
    knownAtMs: barsCB[5].endMs,
    used: false,
  });
  const older = piv('high', 1, 103);
  const hi = piv('high', 2, 102);
  const cb = closeBreaks(barsCB, [older, hi], []);
  check(
    'structure: a plain CLOSE through the swing counts — no candle-strength test',
    cb.length >= 1 && cb[0].breakBarIndex === 6 && cb[0].side === 'bullish' && cb[0].price === 102,
    JSON.stringify(cb)
  );
  check('structure: a crossed swing is spent, and an OLDER uncrossed swing is never fallen back on (LuxAlgo)', cb.length === 1, JSON.stringify(cb));
  const wickCB = barsCB.map((b, k) => (k >= 6 ? bar(k, 101.9, 102.5, 101.5, 101.95) : b));
  check('structure: a WICK through the swing that closes back below is not a break', closeBreaks(wickCB, [hi], []).length === 0);
  check('structure: a swing not yet confirmed by the previous close is not used', closeBreaks(barsCB, [{ ...hi, knownAtMs: barsCB[6].endMs }], []).length === 0);
  const lo = { ...piv('low', 2, 99.8), kind: 'low' as const };
  const down = closeBreaks(barsCB.map((b, k) => (k === 6 ? bar(6, 100, 100.1, 99.5, 99.6) : k > 6 ? bar(k, 99.6, 99.7, 99.4, 99.5) : b)), [], [lo]);
  check('structure: bearish mirror — a close below the swing low is a down-break', down.length === 1 && down[0].side === 'bearish' && down[0].breakBarIndex === 6);
  const cbk = (i: number, side: 'bullish' | 'bearish'): CloseBreak => ({ side, price: 100 + i, pivotBarIndex: i - 3, breakBarIndex: i, atMs: 1_000 * i, startMs: 1_000 * i - 500 });
  const seq = structureBreaks([{ rule: '3/3', breaks: [cbk(10, 'bullish'), cbk(20, 'bullish'), cbk(30, 'bearish'), cbk(40, 'bearish'), cbk(50, 'bullish')] }]);
  check(
    'structure: same direction as the previous break = BOS; a break against it = CHoCH (LuxAlgo: trend < 0 ? CHoCH : BOS)',
    seq.map((b) => b.kind).join(',') === 'BOS,BOS,CHoCH,BOS,CHoCH',
    seq.map((b) => b.kind).join(',')
  );
  const both = structureBreaks([
    { rule: '3/3', breaks: [cbk(30, 'bearish')] },
    { rule: '3/2', breaks: [cbk(10, 'bullish'), cbk(30, 'bearish')] },
  ]);
  check(
    'structure: both swing rules read together in time order; the same candle+side counts once (default kept)',
    both.map((b) => `${b.kind}:${b.rule}`).join(',') === 'BOS:3/2,CHoCH:3/3',
    both.map((b) => `${b.kind}:${b.rule}`).join(',')
  );
  {
    // Real candles: BOSCHLTD 2026-11-30 up to 10:25 — the 10:15 candle closes through the 10:00 high (51,045).
    const st33 = replayOrderBlocks('BOSCHLTD', 'fixture', upTo, OB_DEFAULT_CONFIG);
    const st32 = replayOrderBlocks('BOSCHLTD', 'fixture', upTo, OB_DOOR_RULES[1].config);
    const today = structureBreaks([
      { rule: '3/3', breaks: closeBreaks(upTo, st33.highs, st33.lows) },
      { rule: '3/2', breaks: closeBreaks(upTo, st32.highs, st32.lows) },
    ]).filter((b) => b.atMs > day1130[0].startMs);
    const up1015 = today.find((b) => b.price === 51045);
    check(
      'structure (real candles): BOSCHLTD 2026-11-30 — the 10:15 close through 51,045 is an up-break',
      up1015?.side === 'bullish' && upTo[up1015.breakBarIndex].startMs === Date.parse('2026-11-30T10:15:00+05:30'),
      JSON.stringify(today)
    );
    const shared = sessionStructure('BOSCHLTD', 'fixture', upTo, day1130[0].startMs);
    check(
      'structure: sessionStructure (the chart + AI call) = the two rules read together, today only',
      JSON.stringify(shared.breaks) === JSON.stringify(today) && shared.primary.config === OB_DEFAULT_CONFIG && shared.variant.config.right === 2
    );
  }
  check('structure: door 2 and structure share ONE swing-rule definition', OB_DOOR_RULES === OB_SWING_RULES);

  // ── Structure in the AI read (summarizeOrderBlocks `structure` + its sentence, 2026-12-01) ──
  {
    // KFINTECH 2026-11-26 shape: a down-break, then CHoCH up through 977.90 (the 10:35 candle), BOS up through 981.95 (the
    // 10:45 candle). `t` is the candle's START — the chart's label; it closes 5 minutes later.
    const ist = (t: string) => Date.parse(`2026-11-26T${t}:00+05:30`);
    const brk = (side: 'bullish' | 'bearish', price: number, t: string, i: number): CloseBreak => ({
      side,
      price,
      pivotBarIndex: i - 3,
      breakBarIndex: i,
      atMs: ist(t) + 5 * 60_000,
      startMs: ist(t),
    });
    const kf = structureBreaks([
      { rule: '3/3', breaks: [brk('bearish', 970.1, '09:50', 7), brk('bullish', 977.9, '10:35', 16)] },
      { rule: '3/2', breaks: [brk('bullish', 981.95, '10:45', 18)] },
    ]);
    const ceS = summarizeOrderBlocks(live, 'bullish', 985.25, true, kf);
    check(
      'ob read structure: with the trade — latest BOS up, the CHoCH before it, exact sentence',
      ceS.structure?.withTrade === true &&
        ceS.structure.latest?.kind === 'BOS' &&
        ceS.structure.latest.level === 981.95 &&
        ceS.structure.latest.at === '10:45' &&
        ceS.structure.latest.rule === '3/2' &&
        ceS.structure.previous?.kind === 'CHoCH' &&
        ceS.read.endsWith('Structure: latest break BOS up through ₹981.95 on the 10:45 candle (with this trade); before it CHoCH up through ₹977.90 on the 10:35 candle.'),
      ceS.read
    );
    const peS = summarizeOrderBlocks(live, 'bearish', 985.25, true, kf);
    check(
      'ob read structure: against the trade — same breaks read for a PE',
      peS.structure?.withTrade === false && /\(against this trade\)/.test(peS.read),
      peS.read
    );
    const one = summarizeOrderBlocks(live, 'bullish', 985.25, true, kf.slice(0, 1));
    check(
      'ob read structure: a single break says there was no earlier one',
      one.structure?.previous === null &&
        one.read.endsWith('Structure: latest break BOS down through ₹970.10 on the 09:50 candle (against this trade); no earlier break today.'),
      one.read
    );
    const none = summarizeOrderBlocks(live, 'bullish', 102.8, true, []);
    check(
      'ob read structure: no breaks → nulls and says so, claims nothing',
      none.structure?.latest === null &&
        none.structure.previous === null &&
        none.structure.withTrade === null &&
        none.read.endsWith('Structure: no break of structure yet today.'),
      none.read
    );
    const unread = summarizeOrderBlocks(live, 'bullish', 102.8, true);
    check('ob read structure: not passed → structure null and no structure sentence', unread.structure === null && !/Structure:/.test(unread.read));

    // No lookahead: the base fixture breaks the 101.5 swing high at bar 21's close. Cut exactly as loadObBars cuts
    // (only bars with endMs ≤ asOf) — a read at bar 20's close must not see it; at bar 21's close it does.
    const readAt = (asOf: number) => {
      const cut = bars.filter((b) => b.endMs <= asOf);
      const ss = sessionStructure('SYN', 'synthetic', cut, SESSION_START);
      return summarizeOrderBlocks(ss.primary.blocks, 'bullish', cut[cut.length - 1].close, true, ss.breaks);
    };
    const before = readAt(bars[20].endMs);
    const after = readAt(bars[21].endMs);
    check('ob read structure: a break after asOf is not seen', before.structure?.latest === null, before.read);
    check(
      'ob read structure: the same break is seen once its candle has closed',
      after.structure?.latest?.side === 'bullish' && after.structure.latest.level === 101.5 && after.structure.latest.at === '11:00', // the candle's START (chart label); it closed at 11:05
      JSON.stringify(after.structure)
    );

    // AI Analysis v2 snapshot view: direction-free, live zones only, last two breaks.
    const snap = snapshotOrderBlocks(live, kf, true, ist('10:50'));
    check(
      'ob snapshot: live zones with ranges, last two breaks, as-of time; no direction',
      snap.zones.length === 1 &&
        snap.zones[0].zoneLow === 99.8 &&
        snap.zones[0].zoneHigh === 100.7 &&
        snap.structure.latest?.level === 981.95 &&
        snap.structure.previous?.level === 977.9 &&
        snap.asOfIST === '10:50' &&
        !('withTrade' in snap.structure),
      JSON.stringify(snap)
    );
    // The base fixture's one zone is closed through at bar 25 → invalidated, so it is not live.
    check('ob snapshot: an invalidated zone is not listed', snapshotOrderBlocks(s.blocks, [], true, null).zones.length === 0);
  }

  // ── Streaming = batch, and replay at t shows nothing confirmed after t ──
  check(
    'ob: streaming bar-by-bar equals batch replay (blocks + events)',
    JSON.stringify(stream.blocks) === JSON.stringify(s.blocks) && JSON.stringify(stream.events) === JSON.stringify(s.events)
  );
  let prefixOk = true;
  for (let k = 1; k <= bars.length; k++) {
    const t = bars[k - 1].endMs;
    const pre = replayOrderBlocks('SYN', 'synthetic', bars.slice(0, k), cfg);
    const ids = pre.blocks.map((b) => b.id).join('|');
    const expected = s.blocks.filter((b) => b.confirmedAtMs <= t).map((b) => b.id).join('|');
    if (pre.blocks.some((b) => b.confirmedAtMs > t) || ids !== expected) prefixOk = false;
  }
  check('ob: replay at every bar shows exactly the blocks confirmed by then', prefixOk);

  runObDoorCardChecks(check);
}

/**
 * The /live TF Climbers card's door-2 TAKE ⇔ the scanner's door-2 pick, for the same inputs (2026-12-01).
 * The card (app/api/tf/race/route.ts → obDoorBoard) and the scanner (lib/trade-suggest/engine.ts →
 * obDoorEligible + obDoorTakes) are composed here exactly as each file composes them, over every item status
 * and with the board live or withheld. Door 1 (the nine checks) is untouched: its picks never become door-2
 * takes and its selector config is still the scanner's.
 */
function runObDoorCardChecks(check: CheckFn): void {
  const runner = (symbol: string, rankNow: number, deltaR: number | null, pctChange: number | null): TfRunnerAt => ({
    symbol,
    rankNow,
    rankAtBaseline: rankNow,
    climb: 0,
    rFactorNow: 5 - rankNow * 0.1,
    rFactorAgo: deltaR == null ? null : 5 - rankNow * 0.1 - deltaR,
    deltaR,
    pctChange,
  });
  const ctx = (over: Partial<TfSymbolContext> = {}): TfSymbolContext => ({
    dayMovePct: 1.0,
    breakout: true,
    breakout15: true,
    tfBeacon: 'BULL',
    premValueCr: 50,
    sinceEntryPct: 0.8,
    stretch: { rangeUsed: 1, firstCandle: 0.4, fromPrevClosePct: 1.5, fromPrevCloseAdr: 1 },
    nseLists: { oiBuildupRank: 3, mostActiveRank: null, complete: true },
    ...over,
  });
  // A: passes all nine (door 1). B: chasing (door 2 only). C: no ORB, PE side (door 2 only).
  // D: thin options pool (neither). E: frozen R (neither). F: not in the NSE lists (neither).
  // G: extended since 09:45 and quiet move (door 2 only). H: no beacon (door 2 only).
  const runners = [
    runner('AAA', 1, 0.4, 1.2),
    runner('BBB', 2, 0.3, 2.5),
    runner('CCC', 3, 0.3, -1.1),
    runner('DDD', 4, 0.3, 1.0),
    runner('EEE', 5, 0.01, 1.0),
    runner('FFF', 6, 0.3, 1.0),
    runner('GGG', 7, 0.3, 1.0),
    runner('HHH', 8, 0.3, 1.0),
  ];
  const context = new Map<string, TfSymbolContext>([
    ['AAA', ctx()],
    ['BBB', ctx({ stretch: { rangeUsed: 2, firstCandle: 1.6, fromPrevClosePct: 4, fromPrevCloseAdr: 2.6 } })],
    ['CCC', ctx({ breakout: false, tfBeacon: 'BEAR', dayMovePct: 1.1, sinceEntryPct: 0.6 })],
    ['DDD', ctx({ premValueCr: 5 })],
    ['EEE', ctx()],
    ['FFF', ctx({ nseLists: { oiBuildupRank: null, mostActiveRank: null, complete: true } })],
    ['GGG', ctx({ sinceEntryPct: 3.5, dayMovePct: 0.05 })],
    ['HHH', ctx({ tfBeacon: null })],
  ]);
  const sideOf = (r: TfRunnerAt): 'CE' | 'PE' => ((r.pctChange ?? 0) > 0 ? 'CE' : 'PE');

  // Door 1 exactly as each reads it: the card with LIVE_TF_SELECTOR_CONFIG, the scanner with the default.
  check('door 2 card: the card judges door 1 with the scanner\'s own selector config', JSON.stringify(LIVE_TF_SELECTOR_CONFIG) === JSON.stringify(DEFAULT_TF_SELECTOR_CONFIG));
  const door1 = new Set(selectTfCandidates(runners, context, LIVE_TF_SELECTOR_CONFIG).candidates.map((c) => c.symbol));
  const engineBreakout = new Set(selectTfCandidates(runners, context).candidates.map((c) => c.symbol));
  const engineEligible = obDoorEligible(runners, context, engineBreakout);
  check(
    'door 2 card: fixture covers door 1, door-2-only and neither',
    [...door1].join(',') === 'AAA' && engineEligible.map((c) => c.symbol).join(',') === 'BBB,CCC,GGG,HHH',
    `door1=${[...door1].join(',')} door2=${engineEligible.map((c) => c.symbol).join(',')}`
  );
  check(
    'door 2 card: obDoorEligible is the old engine expression (OB config minus the breakout set)',
    JSON.stringify(engineEligible) ===
      JSON.stringify(selectTfCandidates(runners, context, OB_DOOR_TF_SELECTOR_CONFIG).candidates.filter((c) => !engineBreakout.has(c.symbol)))
  );

  const statuses: (ObDoorStatus | null)[] = ['triggered', 'waiting', 'no-confirmation', 'missed', 'broken', 'expired', null];
  const itemFor = (r: TfRunnerAt, status: ObDoorStatus): ObDoorItem => ({
    symbol: r.symbol,
    side: sideOf(r),
    rule: '3/3',
    zoneLow: 100,
    zoneHigh: 101,
    zoneConfirmedAt: '10:00',
    stopSpot: sideOf(r) === 'CE' ? 100 : 101,
    status,
    confirmedBy: status === 'waiting' ? null : '10:00',
    ltp: 102,
    call: `${r.symbol} ${status}`,
  });
  let agree = true;
  let door1Safe = true;
  let dotsOk = true;
  let sawTake = false;
  const detail: string[] = [];
  // Every status on every name, plus every rotation of the statuses across the names.
  const assignments: (ObDoorStatus | null)[][] = [
    ...statuses.map((st) => runners.map(() => st)),
    ...statuses.map((_, off) => runners.map((__, i) => statuses[(i + off) % statuses.length])),
  ];
  for (const assign of assignments) {
    const all = new Map<string, ObDoorItem | null>(runners.map((r, i) => [r.symbol, assign[i] == null ? null : itemFor(r, assign[i]!)]));
    // Scanner (engine.ts): items only for door-2 names not already taken; then obDoorTakes.
    const tfBySymbol = new Set(engineBreakout);
    const names = engineEligible.filter((c) => !tfBySymbol.has(c.symbol));
    const doorItems = names.map((c) => all.get(c.symbol)).filter((i): i is ObDoorItem => i != null);
    const engineTakes = new Set(obDoorTakes(names, doorItems, tfBySymbol).map((t) => t.cand.symbol));
    for (const withheld of [null, 'board too old'] as const) {
      const board = obDoorBoard(runners, runners, context, door1, all, withheld);
      const cardTakes = new Set([...board].filter(([, v]) => v.take).map(([k]) => k));
      const expected = withheld == null ? engineTakes : new Set<string>();
      if ([...cardTakes].sort().join(',') !== [...expected].sort().join(',')) {
        agree = false;
        detail.push(`${assign.join('/')} withheld=${withheld}: card ${[...cardTakes]} engine ${[...expected]}`);
      }
      if (cardTakes.size > 0) sawTake = true;
      for (const s of door1) if (board.get(s)?.take) door1Safe = false;
      for (const [sym, v] of board) {
        const it = all.get(sym) ?? null;
        const want = it == null ? 'none' : v.take || (it.status === 'triggered' && withheld == null && door1.has(sym)) ? 'take' : it.status === 'waiting' ? 'waiting' : 'done';
        if (v.dot !== want || (v.take && v.dot !== 'take')) dotsOk = false;
      }
    }
  }
  check('door 2 card: card TAKE · OB ⇔ scanner door-2 pick, every status, live or withheld', agree && sawTake, detail.slice(0, 3).join(' | '));
  check('door 2 card: a door-1 pick is never a door-2 take (door 1 unchanged)', door1Safe);
  check('door 2 card: dot = green take / amber waiting / hollow no entry / grey no zone', dotsOk);
  const allTriggered = new Map<string, ObDoorItem | null>(runners.map((r) => [r.symbol, itemFor(r, 'triggered')]));
  const b = obDoorBoard(runners, runners, context, door1, allTriggered, null);
  check(
    'door 2 card: a triggered block on a name that fails door 2\'s checks is hollow and says why',
    b.get('DDD')?.dot === 'done' && b.get('DDD')?.take === false && /options pool/.test(b.get('DDD')?.blockedBy ?? '') && b.get('DDD')?.eligible === false
  );
  check('door 2 card: door-2-only names with a triggered block are TAKE · OB', ['BBB', 'CCC', 'GGG', 'HHH'].every((s) => b.get(s)?.take === true));
  check('door 2 card: a stale / withheld board takes nothing through door 2', [...obDoorBoard(runners, runners, context, door1, allTriggered, 'stale').values()].every((v) => !v.take));

  // Source pins: both readers call the shared functions (a re-implementation would drift).
  const engineSrc = readFileSync('lib/trade-suggest/engine.ts', 'utf8');
  const raceSrc = readFileSync('app/api/tf/race/route.ts', 'utf8');
  check(
    'door 2 card: the scanner uses obDoorEligible + obDoorTakes',
    engineSrc.includes('obDoorEligible(race.runners, context, breakoutSet)') && engineSrc.includes('obDoorTakes(names, doorItems, new Set(tfBySymbol.keys()))')
  );
  check(
    'door 2 card: the route uses obDoorBoard on the card\'s door-1 picks; door 1\'s TAKE line is unchanged',
    raceSrc.includes('obDoorBoard(shown, candidates.runners, context, picked, doorItems, door2Withheld)') &&
      raceSrc.includes('const tradeable = verdictsLive && !sidewaysBlocks && picked.has(r.symbol);') &&
      raceSrc.includes('tradeable: tradeable || obTake')
  );
  check(
    'door 2 card: the card prices names with the scanner\'s quote rule (freshestEqQuote in /api/live/quote)',
    readFileSync('app/api/live/quote/route.ts', 'utf8').includes('freshestEqQuote(eqMap.get(s), quoteSnaps.get(s))') &&
      readFileSync('lib/fyers/quote-snapshots.ts', 'utf8').includes('const q = freshestEqQuote(candle, snap);') &&
      raceSrc.includes('loadRecordedEqPrices(')
  );
  const candle = { bucketTs: 1_000_000, open: 10, high: 11, low: 9, close: 10.5 };
  const snap = (tsMs: number) => ({ symbol: 'X', tsMs, ltp: 12, open: 10, high: 12, low: 9, prevClose: 9.5, volume: 1, bid: null, ask: null });
  check(
    'quote rule: a snapshot newer than the candle\'s bar wins; otherwise the candle; neither → undefined',
    freshestEqQuote(candle, snap((1_000_000 + 301) * 1000))?.close === 12 &&
      freshestEqQuote(candle, snap((1_000_000 + 300) * 1000))?.close === 10.5 &&
      freshestEqQuote(undefined, snap(1))?.close === 12 &&
      freshestEqQuote(candle, undefined)?.close === 10.5 &&
      freshestEqQuote(undefined, undefined) === undefined
  );

  // ── Trend-flip exit (lib/auto-trade/risk/structure-flip.ts, 2026-12-06) ──
  {
    const T0 = Date.parse('2026-12-01T10:05:30+05:30');
    const brk = (side: 'bullish' | 'bearish', atIst: string, kind: 'BOS' | 'CHoCH' = 'CHoCH') => {
      const atMs = Date.parse(`2026-12-01T${atIst}:00+05:30`);
      return { side, price: 100, pivotBarIndex: 0, breakBarIndex: 1, atMs, startMs: atMs - 300_000, kind, rule: '3/3' as const };
    };
    const now = Date.parse('2026-12-01T13:00:00+05:30');
    check(
      'trend flip: a Put exits on the first UP break after entry; a Call on the first DOWN break',
      structureFlipBreak('bearish', T0, [brk('bearish', '10:50', 'BOS'), brk('bullish', '12:05')], now)?.side === 'bullish' &&
        structureFlipBreak('bullish', T0, [brk('bullish', '10:50', 'BOS'), brk('bearish', '11:00')], now)?.side === 'bearish'
    );
    check(
      'trend flip: a break the trade\'s own way never exits',
      structureFlipBreak('bearish', T0, [brk('bearish', '10:50', 'BOS'), brk('bearish', '11:30', 'BOS')], now) === null
    );
    check(
      'trend flip: a break whose candle closed at/before entry is ignored',
      structureFlipBreak('bearish', T0, [brk('bullish', '10:05')], now) === null &&
        structureFlipBreak('bearish', Date.parse('2026-12-01T10:05:00+05:30'), [brk('bullish', '10:05')], now) === null
    );
    check(
      'trend flip: a break not closed yet (after now) is not seen; no breaks / no entry time → no exit',
      structureFlipBreak('bearish', T0, [brk('bullish', '12:05')], Date.parse('2026-12-01T12:04:59+05:30')) === null &&
        structureFlipBreak('bearish', T0, [], now) === null &&
        structureFlipBreak('bearish', Number.NaN, [brk('bullish', '12:05')], now) === null
    );
    check(
      'trend flip: the reason names the kind, level, the candle by its START (chart label) and its close',
      describeStructureFlip(brk('bullish', '12:05'), 1214, 'PE') === 'trend flip: CHoCH up through ₹100.00 on the 12:00 candle (closed ₹1214.00) — against the PE'
    );

    // Real candles: ADANIGREEN 2026-12-01 09:15–12:30 (prod fyers_candles EQ). Our 1200 PE opened 10:05:30 IST;
    // the stop hit at 12:25 (−₹4,800). The flip: CHoCH up through 1212 (the 11:15 swing high) on the 12:00 candle
    // (close 1214).
    const fxA = JSON.parse(readFileSync('scripts/fixtures/adanigreen-2026-12-01-structure.json', 'utf8')) as {
      bars: [string, number, number, number, number, number, number][];
    };
    const adani = fxA.bars.map(([date, ts, o, h, l, c, v]) => ({ date, startMs: ts * 1000, endMs: ts * 1000 + 300_000, open: o, high: h, low: l, close: c, volume: v }));
    const pe = { symbol: 'ADANIGREEN', date: '2026-12-01', direction: 'bearish' as const, optionType: 'PE' as const, openedAt: '2026-12-01T04:35:30.111Z' };
    const at = (t: string) => Date.parse(`2026-12-01T${t}:00+05:30`);
    const flipAt1205 = structureFlipFromBars(pe, adani, at('12:05'));
    check(
      'trend flip (real candles): ADANIGREEN 2026-12-01 PE → exits on the 12:00 candle, CHoCH up through ₹1212, closed ₹1214',
      flipAt1205 === 'trend flip: CHoCH up through ₹1212.00 on the 12:00 candle (closed ₹1214.00) — against the PE',
      String(flipAt1205)
    );
    check(
      'trend flip (real candles): no exit before that candle closes (12:04:59) — not on the 10:10 bounce, not on the 11:15 top',
      structureFlipFromBars(pe, adani, at('12:05') - 1000) === null && structureFlipFromBars(pe, adani, at('11:35')) === null
    );
    check(
      'trend flip (real candles): the same day read for a CALL opened 10:05 exits on the first DOWN break instead',
      (structureFlipFromBars({ ...pe, direction: 'bullish', optionType: 'CE' }, adani, at('12:05')) ?? '').startsWith('trend flip: BOS down')
    );
    check(
      'trend flip: switch is on, the guard calls it, and it reads only recorded candles (loadObBars)',
      EXIT_ON_STRUCTURE_FLIP === true &&
        readFileSync('lib/auto-trade/risk/position-guard.ts', 'utf8').includes('structureFlipReason(trade, Date.now(), STRUCTURE_FLIP_READ_MS)') &&
        readFileSync('lib/auto-trade/risk/structure-flip.ts', 'utf8').includes('await loadObBars(trade.symbol, trade.date, nowMs)')
    );
  }
}
