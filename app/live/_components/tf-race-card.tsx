'use client';

/**
 * TF Climbers — the live-trading cockpit for TradeFinder's Intraday Boost top N (TF_RACE_MAX_RANK in lib/trade-suggest/config.ts).
 * Spec: docs/superpowers/specs/2026-10-08-tf-climbers-cockpit-design.md.
 *
 * Answers, at a glance on a laptop or a phone: what clears every check now
 * (TAKE), what is close and exactly which check it still needs (WATCH), what has
 * stalled, and what climbed earlier but left the top 20 (DROPPED — never just
 * vanishes). Every verdict comes from /api/tf/race, which runs the SAME selector
 * the auto-trader uses; the nine dots are that selector's checks — ①–④ the data flags, ⑤–⑨ the movement checks (board-view GATE_ORDER).
 * The 10th dot is DOOR 2, the order-block entry (lib/order-blocks/ob-door.ts): the route runs the scanner's
 * own obDoorEligible + obDoorTakes, so a "TAKE · OB" row is a name the auto-trader takes through door 2.
 *
 * Still participation evidence, not a standalone buy signal: the route withholds
 * every verdict off a stale or other-day board, and this card never re-derives one.
 */
import { ChevronDown, ChevronRight, ExternalLink, Loader2, Target } from 'lucide-react';
import { useEffect, useState } from 'react';
import { OrderBlockChart, OrderBlockPeek, useCanHover } from '@/components/order-blocks';
import {
  describeSector,
  GATE_LABEL,
  GATE_ORDER,
  passedCount,
  sectorDot,
  SECTOR_TOP_N,
  type GateStrip,
  type SectorStrength,
} from '@/lib/tf-live/board-view';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { LIVE_TF_SELECTOR_CONFIG as CFG } from '@/lib/tf-live/selector';
import { describeTrend, TREND_RULE, trendDot, type TrendShape } from '@/lib/tf-live/trend-shape';
import { TF_RACE_MAX_RANK } from '@/lib/trade-suggest/config';

interface TfBoardRow {
  symbol: string;
  rankNow: number;
  rankAtBaseline: number;
  climb: number;
  rFactor: number;
  deltaR: number | null;
  pctChange: number | null;
  side: 'CE' | 'PE';
  /** TAKE through either door (the route already withholds it off a stale board or a stuck market). */
  tradeable: boolean;
  /** 'breakout' = all nine checks (door 1); 'order-block' = a triggered order block (door 2). */
  takeDoor?: 'breakout' | 'order-block' | null;
  /** Door 2 — the 10th dot. Absent from an older route response. */
  obDoor?: ObDoorRow | null;
  blockedBy: string | null;
  premValueCr: number | null;
  sinceEntryPct: number | null;
  /** How stretched vs the stock's normal day. The 09:15 candle and the move from the
   *  previous close (in normal days) are the "not chasing" check; range used is evidence. */
  stretch: {
    rangeUsed: number;
    firstCandle: number | null;
    fromPrevClosePct: number;
    fromPrevCloseAdr: number;
  } | null;
  /** Which of /live's visible NSE lists the stock is in; null = lists unavailable / not today. */
  nseLists: { oiBuildupRank: number | null; mostActiveRank: number | null; complete: boolean } | null;
  gates: GateStrip;
  needs: string | null;
  trend: 'faster' | 'slower' | 'steady' | null;
  climbingSince: number | null;
  rPath: { minute: number; r: number }[];
  beacon: { dir: 'BULL' | 'BEAR'; time: string } | null;
  sector: { name: string; value: number } | null;
  /** Peer-median sector % when TF has no basket for the sector (e.g. CAPITAL GOODS). */
  sectorFallback?: { name: string; medianPct: number; n: number } | null;
  /** Advisory only (the dashed "S" dot): how this stock's sector moves relative to the trade's direction. */
  sectorStrength: SectorStrength | null;
  /** Advisory only (the dashed "T" dot): TradeFinder-style "trend day" chart shape. */
  trendShape: TrendShape | null;
}

/** Door 2's order-block read for one row (lib/order-blocks/ob-door.ts ObDoorBoardRow, as JSON). */
interface ObDoorRow {
  dot: 'take' | 'waiting' | 'done' | 'none';
  item: {
    side: 'CE' | 'PE';
    rule: '3/3' | '3/2';
    zoneLow: number;
    zoneHigh: number;
    zoneConfirmedAt: string;
    stopSpot: number;
    status: 'waiting' | 'triggered' | 'no-confirmation' | 'missed' | 'broken' | 'expired';
    confirmedBy: string | null;
    ltp: number | null;
    call: string;
  } | null;
  eligible: boolean;
  needs: string | null;
  take: boolean;
  blockedBy: string | null;
}

interface DroppedClimber {
  symbol: string;
  from: number;
  to: number;
  rankNow: number | null;
  rNow: number | null;
  deltaRNow: number | null;
}

interface TfRaceResponse {
  success: boolean;
  hasRace: boolean;
  date?: string;
  stale?: boolean;
  board?: TfBoardRow[];
  dropped?: DroppedClimber[];
  boardMinuteIST?: number | null;
  boardAgeMin?: number | null;
  verdictsLive?: boolean;
  verdictNote?: string | null;
  /** Market-regime gate read (2026-10-29); null off a stale board or with the gate off. */
  marketSideways?: { stuck: boolean | null; reason: string } | null;
  /** NIFTY level/% (NSE marketStatus); null = not today's board or NSE unreachable. */
  nifty?: { last: number; pctChange: number; fetchedAt: number; stale: boolean } | null;
  /** Age of each NSE list feed; a list past 10 min is dropped to unknown. */
  nseListFeedAgeMs?: { oi: number | null; value: number | null; volume: number | null } | null;
  sessionOpenedToday?: boolean;
  windowStartMin?: number;
  windowEndMin?: number;
  /** TF's top-N the board and the engine apply (TF_RACE_MAX_RANK) — wording comes from here. */
  rankLimit?: number;
  /** TF top-N names hidden because we can't trade them (rank + symbol). */
  hidden?: { rank: number; symbol: string }[];
  cohort?: { days: number; honestReviewed: number; hits: number; hitRatePct: number | null; avgOutcomeR: number | null } | null;
  error?: string;
}

/** At or below this the R-Factor is not advancing (mirrors the selector's minDeltaR). */
const FROZEN_DELTA_R = 0.05;
const BOARD_MAX_AGE_MIN = 10;
const POLL_SESSION_MS = 30_000;
const POLL_IDLE_MS = 5 * 60_000;

const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const pct = (v: number | null) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`);
const chartUrl = (symbol: string) =>
  `/chart?symbol=${encodeURIComponent(symbol)}`;

/** IST minute-of-day and whether today is a weekday — for the countdown and poll cadence. */
function istNow(): { minute: number; weekday: boolean } {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const day = get('weekday');
  return { minute: Number(get('hour')) * 60 + Number(get('minute')), weekday: day !== 'Sat' && day !== 'Sun' };
}

/** Today's date in IST (YYYY-MM-DD) — the board's date when the race response doesn't carry one. */
const todayIst = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

/** Order-block chart settings for a board row: trade direction from the side; today's board refreshes
 *  each minute while open (candles land every 5 min), a past board is a fixed session. */
const OB_HEIGHT = 220;
const OB_LIVE_REFRESH_MS = 60_000;
const obProps = (side: 'CE' | 'PE', date: string) => ({
  direction: side === 'CE' ? ('bullish' as const) : ('bearish' as const),
  refreshMs: date === todayIst() ? OB_LIVE_REFRESH_MS : undefined,
  height: OB_HEIGHT,
});

/** 09:15–15:30 on a weekday: poll every 30 s; otherwise every 5 min. */
const inSession = () => {
  const { minute, weekday } = istNow();
  return weekday && minute >= 9 * 60 + 15 && minute <= 15 * 60 + 30;
};

/** Plain-English meaning of each check, keyed like GATE_ORDER (dot number = position + 1). Numbers come from the live selector config. */
const GATE_HELP: Record<(typeof GATE_ORDER)[number], string> = {
  climbing: `Money is still flowing in right now. TradeFinder's R-Factor must have risen by more than ${CFG.minDeltaR} in the last 30 minutes. A flat R-Factor means the buying or selling has stopped.`,
  moving: `The stock's price has actually moved — at least ${CFG.minAbsPctChange}% up or down today. Up means we look at a Call (CE), down means a Put (PE).`,
  orb: 'Our own breakout test: the price has broken out of its first 30 minutes (09:15–09:45) high or low, in the direction of the trade.',
  beacon:
    'TradeFinder has also flagged a breakout on this stock, pointing the same way as the trade (bullish for Call, bearish for Put). Both we and TradeFinder must agree.',
  pool: `Enough real money is trading in the options: at least ₹${CFG.minPremValueCr} Cr of premium. Thin options are hard to buy and sell at a fair price.`,
  notExtended: `The stock hasn't already run too far since 09:45 — less than ${CFG.maxSinceEntryPct}% in the trade's direction. We don't want to buy after the move is done.`,
  inNseList:
    "The stock also shows in /live's F&O OI Build-up list or its Most Active list below — fresh positions being built, or heavy trading, on NSE's own ranking. In either list, or both, is fine. If NSE's lists can't be read, the check stays grey and the stock is not taken.",
  notChasing: `We're not late to the party. The 09:15 candle was less than ${CFG.maxFirstCandleAdr}× a normal day's range, and the stock is less than ${CFG.maxFromPrevCloseAdr}× a normal day's range away from yesterday's close.`,
  fresh:
    "The move has actually started and isn't reversing: the stock has moved the trade's way since 09:45 (not flat, which means nothing has started yet) and isn't falling back against the trade (buying into the unwind).",
};

/** Small tooltip body shared by the dots and the legend: heading (+ optional status), then the plain-English definition. */
function GateTipContent({ index, status }: { index: number; status?: string }) {
  const k = GATE_ORDER[index];
  return (
    <TooltipContent side="top" className="block max-w-[220px] px-2 py-1 text-[10px] leading-snug">
      <b>
        {index + 1}. {GATE_LABEL[k]}
        {status ? ` — ${status}` : ''}
      </b>
      <span className="mt-0.5 block font-normal opacity-90">{GATE_HELP[k]}</span>
    </TooltipContent>
  );
}

/** What the 10th dot (door 2, the order-block entry) means, in plain English. */
const OB_HELP =
  "Door 2 — the order-block entry, a second way in. It needs the TradeFinder checks (climbing, moving, options pool, in the OI / active list) but not the five chart-timing ones (our ORB, TF beacon, not extended, not chasing, move started). It triggers when an order block on the trade's side (bullish for a Call, bearish for a Put) is confirmed inside the entry window under the 3/3 or 3/2 swing rule, and the NEXT 5-min candle closes the trade's way — the auto-trader enters at the first scan after that candle only. Green = it takes this name now; amber = zone confirmed, waiting for the confirming candle; hollow = had a zone but no entry (missed, broken, expired, no confirmation, or the TF checks fail); grey = no order block on this side today.";

const OB_STATUS: Record<NonNullable<ObDoorRow['item']>['status'], string> = {
  triggered: 'triggered — confirmed by the next candle',
  waiting: "waiting for the next 5-min candle to close the trade's way",
  'no-confirmation': "the next candle did not close the trade's way — no entry",
  missed: 'the one-scan chance has passed (or no live price) — no late entry',
  broken: 'broken — closed through, or price at/through the stop',
  expired: 'expired — outside the entry window or at session end',
};

const rs = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Plain-English state of door 2 for one row — used by the dot's tooltip and the row details. */
function describeObDoor(ob: ObDoorRow | null | undefined): string[] {
  if (ob == null) return ['No order-block read (data unavailable).'];
  const it = ob.item;
  const lines: string[] = [];
  if (it == null) {
    lines.push("No order block on the trade's side confirmed today inside the entry window.");
  } else {
    lines.push(
      `${it.side === 'CE' ? 'Bullish' : 'Bearish'} zone ${rs(it.zoneLow)}–${rs(it.zoneHigh)} (${it.rule} rule), confirmed ${it.zoneConfirmedAt}${it.confirmedBy ? `, confirming candle ${it.confirmedBy}` : ''}.`
    );
    lines.push(`Status: ${OB_STATUS[it.status]}.`);
    if (ob.take) lines.push(it.call);
    else if (ob.blockedBy) lines.push(`Not taken: ${ob.blockedBy}.`);
  }
  lines.push(
    ob.eligible
      ? "Door 2's TradeFinder checks: met."
      : `Door 2's TradeFinder checks: not met${ob.needs ? ` — needs ${ob.needs}` : ''}.`
  );
  return lines;
}

/** The 10th dot — door 2. Numbered like a check because it is a real way in, not advice. */
function ObDoorDot({ ob }: { ob: ObDoorRow | null | undefined }) {
  const dot = ob?.dot ?? 'none';
  const cls =
    dot === 'take'
      ? 'bg-emerald-500 border-emerald-500 text-white'
      : dot === 'waiting'
        ? 'bg-amber-400 border-amber-400 text-white'
        : dot === 'done'
          ? 'border-zinc-400 bg-transparent text-zinc-500 dark:text-zinc-400'
          : 'border-zinc-300 bg-zinc-200 text-zinc-500 dark:border-zinc-600 dark:bg-zinc-700 dark:text-zinc-300';
  const state = dot === 'take' ? 'takes it now' : dot === 'waiting' ? 'waiting' : dot === 'done' ? 'no entry' : 'no order block';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={`ml-0.5 inline-flex h-3 min-w-3 items-center justify-center rounded-full border px-0.5 text-[6px] leading-none font-semibold tabular-nums ${cls}`}
        >
          10
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="block max-w-[260px] px-2 py-1 text-[10px] leading-snug">
        <b>10. order block (door 2) — {state}</b>
        {describeObDoor(ob).map((line) => (
          <span key={line} className="mt-0.5 block font-normal">
            {line}
          </span>
        ))}
        <span className="mt-0.5 block font-normal opacity-90">{OB_HELP}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** What the advisory "S" (sector strength) dot means, in plain English. */
const SECTOR_HELP = `Sector strength — NOT a check; a stock climbs and is taken without it. Is this stock's sector one of the top ${SECTOR_TOP_N} movers in the trade's direction (up for a Call, down for a Put)? Uses TradeFinder's own sector reading, for direction and rank only. Green = the sector is strong and with the trade; hollow = not (weaker, flat, or against); grey = no sector reading.`;

/** The advisory dot: dashed so it never reads as one of the nine checks. */
function SectorDot({ sector, side }: { sector: SectorStrength | null; side: 'CE' | 'PE' }) {
  const g = sectorDot(sector);
  const cls =
    g === true
      ? 'border-emerald-500 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
      : g === false
        ? 'border-zinc-400 bg-transparent text-zinc-500 dark:text-zinc-400'
        : 'border-zinc-300 bg-zinc-200 text-zinc-500 dark:border-zinc-600 dark:bg-zinc-700 dark:text-zinc-300';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={`ml-0.5 inline-flex h-3 w-3 items-center justify-center rounded-full border border-dashed text-[7px] leading-none font-semibold tabular-nums ${cls}`}
        >
          S
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="block max-w-[240px] px-2 py-1 text-[10px] leading-snug">
        <b>S · sector strength — advisory</b>
        <span className="mt-0.5 block font-normal">{describeSector(sector, side)}</span>
        <span className="mt-0.5 block font-normal opacity-90">{SECTOR_HELP}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** What the advisory "T" (trend day) dot means, in plain English. */
const TREND_HELP = `Trend day — NOT a check; nothing is taken or refused because of it. The chart shape TradeFinder's own trades had: the stock is at least ${TREND_RULE.minMovePct}% from yesterday's close the trade's way, has broken its 09:15–09:45 range, has stayed on the trade's side of VWAP at least ${TREND_RULE.minVwapShare * 100}% of the time since 10:00, and hasn't pulled back more than ${TREND_RULE.maxPullbackPct}%. Green = clean trend; hollow = not (yet); grey = too early to tell. Measured over 20 sessions it beat the average stock by about 0.1R a trade — evidence, not proof.`;

/** The "T" dot: dashed like "S" so it never reads as a check. */
function TrendDayDot({ shape }: { shape: TrendShape | null }) {
  const g = trendDot(shape);
  const cls =
    g === true
      ? 'border-emerald-500 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
      : g === false
        ? 'border-zinc-400 bg-transparent text-zinc-500 dark:text-zinc-400'
        : 'border-zinc-300 bg-zinc-200 text-zinc-500 dark:border-zinc-600 dark:bg-zinc-700 dark:text-zinc-300';
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={`ml-0.5 inline-flex h-3 w-3 items-center justify-center rounded-full border border-dashed text-[7px] leading-none font-semibold tabular-nums ${cls}`}
        >
          T
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="block max-w-[240px] px-2 py-1 text-[10px] leading-snug">
        <b>T · trend day — advisory</b>
        <span className="mt-0.5 block font-normal">{describeTrend(shape)}</span>
        <span className="mt-0.5 block font-normal opacity-90">{TREND_HELP}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** Nine numbered dots in the selector's order, then 10 = door 2 (order block), then the dashed advisory "S" and "T" (lettered so they never read as checks). Green = passed, hollow = failed, grey = no data — never green without evidence. */
function GateDots({
  gates,
  sector,
  side,
  trendShape,
  obDoor,
}: {
  gates: GateStrip;
  sector: SectorStrength | null;
  side: 'CE' | 'PE';
  trendShape: TrendShape | null;
  obDoor: ObDoorRow | null | undefined;
}) {
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5" aria-label="checks">
      {GATE_ORDER.map((k, i) => {
        const g = gates[k];
        const cls =
          g === true
            ? 'bg-emerald-500 border-emerald-500 text-white'
            : g === false
              ? 'border-red-400 bg-transparent text-red-500'
              : 'border-zinc-300 bg-zinc-200 text-zinc-500 dark:border-zinc-600 dark:bg-zinc-700 dark:text-zinc-300';
        const state = g === true ? 'passed' : g === false ? 'not passed' : 'no data';
        return (
          <Tooltip key={k}>
            <TooltipTrigger asChild>
              <span
                className={`inline-flex h-3 w-3 items-center justify-center rounded-full border text-[7px] leading-none font-semibold tabular-nums ${cls}`}
              >
                {i + 1}
              </span>
            </TooltipTrigger>
            <GateTipContent index={i} status={state} />
          </Tooltip>
        );
      })}
      <ObDoorDot ob={obDoor} />
      <SectorDot sector={sector} side={side} />
      <TrendDayDot shape={trendShape} />
    </span>
  );
}

/** Key to the numbered dots — label always visible, plain-English definition on hover or focus. */
function GateLegend() {
  return (
    <ul className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border px-2 py-0.5 text-[8px] text-muted-foreground">
      {GATE_ORDER.map((k, i) => (
        <li key={k}>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" className="inline-flex cursor-help items-center gap-0.5 hover:text-foreground">
                <span className="inline-flex h-2.5 w-2.5 items-center justify-center rounded-full border border-zinc-300 text-[6px] leading-none font-semibold tabular-nums dark:border-zinc-600">
                  {i + 1}
                </span>
                {GATE_LABEL[k]}
              </button>
            </TooltipTrigger>
            <GateTipContent index={i} />
          </Tooltip>
        </li>
      ))}
      <li>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="inline-flex cursor-help items-center gap-0.5 hover:text-foreground">
              <span className="inline-flex h-2.5 min-w-2.5 items-center justify-center rounded-full border border-zinc-300 px-px text-[5px] leading-none font-semibold tabular-nums dark:border-zinc-600">
                10
              </span>
              order block <i className="not-italic opacity-70">(door 2)</i>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="block max-w-[260px] px-2 py-1 text-[10px] leading-snug">
            <b>10. order block (door 2)</b>
            <span className="mt-0.5 block font-normal opacity-90">{OB_HELP}</span>
          </TooltipContent>
        </Tooltip>
      </li>
      <li>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="inline-flex cursor-help items-center gap-0.5 hover:text-foreground">
              <span className="inline-flex h-2.5 w-2.5 items-center justify-center rounded-full border border-dashed border-zinc-400 text-[6px] leading-none font-semibold tabular-nums">
                S
              </span>
              sector strength <i className="not-italic opacity-70">(advisory)</i>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="block max-w-[240px] px-2 py-1 text-[10px] leading-snug">
            <b>S · sector strength — advisory</b>
            <span className="mt-0.5 block font-normal opacity-90">{SECTOR_HELP}</span>
          </TooltipContent>
        </Tooltip>
      </li>
      <li>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="inline-flex cursor-help items-center gap-0.5 hover:text-foreground">
              <span className="inline-flex h-2.5 w-2.5 items-center justify-center rounded-full border border-dashed border-zinc-400 text-[6px] leading-none font-semibold tabular-nums">
                T
              </span>
              trend day <i className="not-italic opacity-70">(advisory)</i>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="block max-w-[240px] px-2 py-1 text-[10px] leading-snug">
            <b>T · trend day — advisory</b>
            <span className="mt-0.5 block font-normal opacity-90">{TREND_HELP}</span>
          </TooltipContent>
        </Tooltip>
      </li>
    </ul>
  );
}

function TrendTag({ trend }: { trend: TfBoardRow['trend'] }) {
  if (trend === 'faster') return <span className="text-emerald-600 dark:text-emerald-400">▲faster</span>;
  if (trend === 'slower') return <span className="text-amber-600 dark:text-amber-400">▼slower</span>;
  if (trend === 'steady') return <span className="text-muted-foreground">steady</span>;
  return null;
}

/** The R-Factor path since 09:35 — a 48×14 sparkline. */
function RPath({ path }: { path: TfBoardRow['rPath'] }) {
  const W = 48;
  const H = 14;
  if (path.length < 2) return <span className="inline-block" style={{ width: W, height: H }} />;
  const rs = path.map((p) => p.r);
  const lo = Math.min(...rs);
  const span = Math.max(...rs) - lo || 1;
  const x = (i: number) => 1 + (i / (path.length - 1)) * (W - 2);
  const y = (r: number) => H - 1 - ((r - lo) / span) * (H - 2);
  const d = path.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.r).toFixed(1)}`).join(' ');
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="shrink-0" aria-hidden>
      <path d={d} fill="none" stroke="rgb(139 92 246)" strokeWidth={1.25} strokeLinejoin="round" />
    </svg>
  );
}

/** TF's own evidence — shown, and (beacon) also one of the nine checks. */
function Chips({ r }: { r: TfBoardRow }) {
  return (
    <>
      {r.beacon && (
        <span
          title={`TradeFinder's breakout beacon: ${r.beacon.dir} at ${r.beacon.time}`}
          className={`rounded px-1 text-[10px] font-semibold ${
            r.beacon.dir === 'BULL'
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : 'bg-red-500/15 text-red-700 dark:text-red-300'
          }`}
        >
          TF{r.beacon.dir === 'BULL' ? '▲' : '▼'}
          {r.beacon.time}
        </span>
      )}
      {r.sector && (
        <span
          title="TradeFinder's own value for this stock's sector (a signed R-Factor, not a %). Shown only — never a check."
          className="rounded bg-muted px-1 text-[10px] text-muted-foreground"
        >
          {r.sector.name.replace(/^NIFTY /i, '')}{' '}
          <span className={r.sector.value >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
            {r.sector.value >= 0 ? '+' : ''}
            {r.sector.value.toFixed(2)}
          </span>
        </span>
      )}
      {!r.sector && r.sectorFallback && (
        <span
          title={`TradeFinder publishes no ${r.sectorFallback.name} basket, so this is the median day % of its ${r.sectorFallback.n} F&O peers on the same capture. Shown only — never a check, and not TF's sector reading.`}
          className="rounded bg-muted px-1 text-[10px] text-muted-foreground"
        >
          {r.sectorFallback.name} peers{' '}
          <span className={r.sectorFallback.medianPct >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
            {pct(r.sectorFallback.medianPct)}
          </span>{' '}
          (n={r.sectorFallback.n})
        </span>
      )}
    </>
  );
}

function ChartLink({ symbol }: { symbol: string }) {
  return (
    <a
      href={chartUrl(symbol)}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      aria-label={`Open ${symbol} chart`}
      title="Open the 5-min chart"
      className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      <ExternalLink className="h-3 w-3" />
    </a>
  );
}

/** The numbers behind a row — what the old card hid in a tooltip. */
function Details({ r }: { r: TfBoardRow }) {
  return (
    <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 rounded bg-muted/40 px-2 py-1 text-[10px] sm:grid-cols-3">
      <div>
        <dt className="inline text-muted-foreground">rank </dt>
        <dd className="inline">
          #{r.rankNow} {r.climb > 0 ? `(up ${r.climb} from #${r.rankAtBaseline})` : `(#${r.rankAtBaseline} at 09:35)`}
        </dd>
      </div>
      <div>
        <dt className="inline text-muted-foreground">TF R </dt>
        <dd className="inline">{r.rFactor.toFixed(2)}</dd>
      </div>
      <div>
        <dt className="inline text-muted-foreground">30-min rise </dt>
        <dd className="inline">{r.deltaR == null ? 'unknown' : `${r.deltaR >= 0 ? '+' : ''}${r.deltaR.toFixed(2)}`}</dd>
      </div>
      <div>
        <dt className="inline text-muted-foreground">climbing since </dt>
        <dd className="inline">{r.climbingSince == null ? '—' : hhmm(r.climbingSince)}</dd>
      </div>
      <div>
        <dt className="inline text-muted-foreground">options pool </dt>
        <dd className="inline">{r.premValueCr == null || r.premValueCr <= 0 ? 'no reading' : `₹${Math.round(r.premValueCr)} Cr`}</dd>
      </div>
      <div title="Direction-aware move from the 09:45 candle's open: + means the trade's way (for a PE, a fall reads +). This is the gates' own measurement. It differs from the table's 'App Since 9:45 (raw)', which is the raw price change from the first recorded tick at/after 09:45 and is never flipped for direction — the two will not match.">
        <dt className="inline text-muted-foreground">since 09:45 (trade dir.) </dt>
        <dd className="inline">{r.sinceEntryPct == null ? 'unrecorded' : pct(r.sinceEntryPct)}</dd>
      </div>
      <div
        className="col-span-full"
        title="Against a normal day (10-day average range). The 09:15 candle (max 1.25×) and the move from yesterday's close in the trade's direction (max 2×) are the 'not chasing' check; range used is shown for context."
      >
        <dt className="inline text-muted-foreground">vs normal day </dt>
        <dd className="inline">
          {r.stretch == null
            ? 'no daily baseline'
            : `range used ${r.stretch.rangeUsed.toFixed(2)}× · 1st candle ${
                r.stretch.firstCandle == null ? '—' : `${r.stretch.firstCandle.toFixed(2)}×`
              } · ${r.stretch.fromPrevCloseAdr.toFixed(2)}× (${pct(r.stretch.fromPrevClosePct)}) from prev close`}
        </dd>
      </div>
      <div className="col-span-full" title="Which of the lists below on this page the stock is in right now (check 4). Either list, or both, passes.">
        <dt className="inline text-muted-foreground">NSE lists </dt>
        <dd className="inline">
          {r.nseLists == null
            ? 'unavailable (not today / NSE unreachable)'
            : r.nseLists.oiBuildupRank == null && r.nseLists.mostActiveRank == null
              ? r.nseLists.complete
                ? 'in neither OI Build-up nor Most Active'
                : 'not in the lists that could be read'
              : [
                  r.nseLists.oiBuildupRank != null ? `OI Build-up #${r.nseLists.oiBuildupRank}` : null,
                  r.nseLists.mostActiveRank != null ? `Most Active #${r.nseLists.mostActiveRank}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
        </dd>
      </div>
      <div className="col-span-full" title="Door 2 — the order-block entry (the 10th dot).">
        <dt className="inline text-muted-foreground">order block </dt>
        <dd className="inline">{describeObDoor(r.obDoor).join(' ')}</dd>
      </div>
      {r.needs && <div className="col-span-full">needs: {r.needs}</div>}
      <div className="col-span-full">
        {GATE_ORDER.map((k) => (
          <span key={k} className="mr-2">
            {r.gates[k] === true ? '✓' : r.gates[k] === false ? '✗' : '?'} {GATE_LABEL[k]}
          </span>
        ))}
      </div>
    </dl>
  );
}

/** A name that clears every check — the answer to "what now". Big on purpose. Hover the name (PC) or tap the row (phone) for its order-block chart. */
function TakeRow({ r, date, canHover }: { r: TfBoardRow; date: string; canHover: boolean }) {
  const [open, setOpen] = useState(false);
  const bull = r.side === 'CE';
  const tap = !canHover;
  return (
    <div className="rounded-md border border-emerald-500/50 bg-emerald-500/10 px-2 py-1.5">
      <div
        className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${tap ? 'cursor-pointer' : ''}`}
        {...(tap
          ? {
              role: 'button',
              tabIndex: 0,
              'aria-expanded': open,
              onClick: () => setOpen((v) => !v),
              onKeyDown: (e: React.KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setOpen((v) => !v);
                }
              },
            }
          : {})}
      >
        <span
          className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-bold text-white ${bull ? 'bg-emerald-600' : 'bg-red-600'}`}
        >
          {r.side}
        </span>
        <span
          title={
            r.takeDoor === 'order-block'
              ? 'Taken through door 2: its order block was confirmed by the next candle.'
              : 'Taken through door 1: all nine checks pass.'
          }
          className="shrink-0 rounded bg-emerald-600/15 px-1 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300"
        >
          {r.takeDoor === 'order-block' ? 'TAKE · OB' : 'TAKE'}
        </span>
        <OrderBlockPeek symbol={r.symbol} date={date} {...obProps(r.side, date)} className="text-[14px] font-bold text-foreground" />
        <span className={`text-[12px] font-semibold tabular-nums ${bull ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>
          {pct(r.pctChange)}
        </span>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          TF R <b className="text-violet-600 dark:text-violet-400">{r.rFactor.toFixed(2)}</b>{' '}
          <b className="text-emerald-600 dark:text-emerald-400">↑{(r.deltaR ?? 0).toFixed(2)}/30m</b>{' '}
          <TrendTag trend={r.trend} />
        </span>
        <Chips r={r} />
        <span className="ml-auto flex items-center gap-1">
          <RPath path={r.rPath} />
          <ChartLink symbol={r.symbol} />
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[10px] text-muted-foreground">
        <GateDots gates={r.gates} sector={r.sectorStrength} side={r.side} trendShape={r.trendShape} obDoor={r.obDoor} />
        <span>{GATE_ORDER.map((k) => GATE_LABEL[k]).join(' · ')}</span>
        {r.climbingSince != null && <span>· climbing since {hhmm(r.climbingSince)}</span>}
      </div>
      {r.takeDoor === 'order-block' && r.obDoor?.item && (
        <p className="mt-0.5 text-[10px] leading-snug text-foreground">{r.obDoor.item.call}</p>
      )}
      {tap && open && <OrderBlockChart symbol={r.symbol} date={date} {...obProps(r.side, date)} showFootnote={false} showSummary={false} className="mt-1" />}
    </div>
  );
}

/** A name still climbing but short of TAKE — shows exactly which check it needs. Tap for the numbers.
 *  With `date` set (Watch rows): hover the name (PC) or tap the row (phone) for its order-block chart. */
function WatchRow({ r, dim = false, date, canHover = false }: { r: TfBoardRow; dim?: boolean; date?: string; canHover?: boolean }) {
  const [open, setOpen] = useState(false);
  const bull = r.side === 'CE';
  const flat = r.deltaR == null || r.deltaR <= FROZEN_DELTA_R;
  return (
    <div className={`rounded border border-border px-1.5 py-0.5 ${dim ? 'bg-muted/10 opacity-60' : 'bg-muted/30'}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full flex-wrap items-center gap-x-1.5 text-left"
      >
        <span className="w-6 shrink-0 text-[10px] font-bold tabular-nums text-foreground">#{r.rankNow}</span>
        {date ? (
          <OrderBlockPeek symbol={r.symbol} date={date} {...obProps(r.side, date)} className="min-w-14 text-[11px] font-semibold text-foreground" />
        ) : (
          <span className="min-w-14 text-[11px] font-semibold text-foreground">{r.symbol}</span>
        )}
        <span className="text-[10px] tabular-nums text-violet-600 dark:text-violet-400">R {r.rFactor.toFixed(2)}</span>
        <span className={`text-[10px] font-semibold tabular-nums ${flat ? 'text-muted-foreground' : 'text-emerald-600 dark:text-emerald-400'}`}>
          {r.deltaR == null ? '—' : flat ? 'flat' : `↑${r.deltaR.toFixed(2)}`}
        </span>
        <span className="text-[10px]">
          <TrendTag trend={r.trend} />
        </span>
        <span className={`text-[10px] tabular-nums ${bull ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
          {pct(r.pctChange)}
        </span>
        <Chips r={r} />
        {r.needs && (
          <span title={`needs: ${r.needs}`} className="min-w-0 flex-1 truncate text-[9px] text-muted-foreground">
            needs: {r.needs}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <GateDots gates={r.gates} sector={r.sectorStrength} side={r.side} trendShape={r.trendShape} obDoor={r.obDoor} />
          <ChartLink symbol={r.symbol} />
        </span>
      </button>
      {open && <Details r={r} />}
      {open && date && !canHover && <OrderBlockChart symbol={r.symbol} date={date} {...obProps(r.side, date)} showFootnote={false} showSummary={false} className="mt-1" />}
    </div>
  );
}

function Collapsible({ title, hint, count, children }: { title: string; hint: string; count: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={hint}
        className="flex w-full items-center gap-1 text-left text-[10px] font-semibold tracking-wide text-muted-foreground uppercase hover:text-foreground"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        {title} ({count})
      </button>
      {open && <div className="mt-1 flex flex-col gap-1">{children}</div>}
    </div>
  );
}

function DroppedRow({ d }: { d: DroppedClimber }) {
  const flat = d.deltaRNow == null || d.deltaRNow <= FROZEN_DELTA_R;
  return (
    <div className="flex flex-wrap items-center gap-x-2 rounded border border-dashed border-border px-1.5 py-1 text-[10px]">
      <span className="min-w-16 font-semibold text-foreground">{d.symbol}</span>
      <span className="text-muted-foreground">
        climbing {hhmm(d.from)}
        {d.to !== d.from ? `–${hhmm(d.to)}` : ''}
      </span>
      <span className="tabular-nums text-muted-foreground">
        {d.rankNow == null
          ? 'left Intraday Boost'
          : `now #${d.rankNow}${d.rNow != null ? `, R ${d.rNow.toFixed(2)}` : ''} ${
              d.deltaRNow == null ? '' : flat ? 'flat' : `↑${d.deltaRNow.toFixed(2)}`
            }`}
      </span>
      <span className="ml-auto">
        <ChartLink symbol={d.symbol} />
      </span>
    </div>
  );
}

/** "entries open 09:45" / "closes in 23 min" / "closed" — the ENTRY window, not the board's age. */
function WindowBadge({ start, end, stale }: { start: number; end: number; stale: boolean }) {
  const [now, setNow] = useState(() => istNow().minute);
  useEffect(() => {
    const t = setInterval(() => setNow(istNow().minute), 30_000);
    return () => clearInterval(t);
  }, []);
  const text = stale
    ? `entry ${hhmm(start)}–${hhmm(end)}`
    : now < start
      ? `entries open ${hhmm(start)}`
      : now <= end
        ? `entries close in ${end - now} min`
        : `entries closed (${hhmm(start)}–${hhmm(end)})`;
  const live = !stale && now >= start && now <= end;
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${
        live ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400' : 'bg-muted text-muted-foreground'
      }`}
    >
      {text}
    </span>
  );
}

export function TfRaceCard() {
  const [data, setData] = useState<TfRaceResponse | null>(null);
  const canHover = useCanHover();

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const res = await fetch('/api/tf/race', { cache: 'no-store' });
        const j = (await res.json()) as TfRaceResponse;
        if (!stopped) setData(j);
      } catch {
        /* transient — the next poll retries */
      }
      if (!stopped) timer = setTimeout(load, inSession() ? POLL_SESSION_MS : POLL_IDLE_MS);
    };
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  const board = data?.board ?? [];
  const dropped = data?.dropped ?? [];
  const verdictsLive = data?.verdictsLive !== false;
  const take = board.filter((r) => r.tradeable);
  const climbing = (r: TfBoardRow) => r.deltaR != null && r.deltaR > FROZEN_DELTA_R;
  // Closest to TAKE first: most checks passed, then the stronger TF R-Factor.
  const watch = board
    .filter((r) => !r.tradeable && climbing(r))
    .sort((a, b) => passedCount(b.gates) - passedCount(a.gates) || b.rFactor - a.rFactor);
  const stalled = board.filter((r) => !r.tradeable && !climbing(r));
  const old = data?.boardAgeMin != null && data.boardAgeMin > BOARD_MAX_AGE_MIN;
  const boardDate = data?.date ?? todayIst();

  return (
    <TooltipProvider delayDuration={100}>
    <section className="flex h-full flex-col rounded-lg border border-border bg-card">
      <header className="flex flex-wrap items-center gap-1.5 border-b border-border px-2 py-1">
        <Target className="h-3.5 w-3.5 text-violet-500" />
        <h2 className="text-[12px] font-semibold tracking-wide text-foreground uppercase">TF Climbers</h2>
        {data?.boardMinuteIST != null && (
          <span
            title="When the TradeFinder board behind every number here was captured."
            className={`rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums ${
              old ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400' : 'bg-muted text-muted-foreground'
            }`}
          >
            {!data.stale && !old && <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />}
            board {hhmm(data.boardMinuteIST)}
            {old ? ` · ${data.boardAgeMin}m old` : ''}
          </span>
        )}
        {data?.nifty && (
          <span
            title={`NIFTY 50 from NSE${data.nifty.stale ? ' (last good reading — NSE unreachable right now)' : ''}, fetched ${new Date(data.nifty.fetchedAt).toLocaleTimeString('en-IN', { hour12: false })} IST. Index direction for CE/PE alignment — shown only, never a check.`}
            className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums"
          >
            NIFTY {data.nifty.last.toLocaleString('en-IN', { maximumFractionDigits: 2 })}{' '}
            <span className={data.nifty.pctChange >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>
              {pct(data.nifty.pctChange)}
            </span>
            {data.nifty.stale ? ' · stale' : ''}
          </span>
        )}
        {data?.stale && data.date && (
          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-500/10 dark:text-amber-400">
            {data.date} · not today
          </span>
        )}
        <span className="ml-auto">
          <WindowBadge start={data?.windowStartMin ?? 585} end={data?.windowEndMin ?? 660} stale={data?.stale === true} />
        </span>
      </header>
      <p className="border-b border-border px-2 py-1 text-[10px] leading-snug text-muted-foreground">
        TF Intraday Boost top {data?.rankLimit ?? TF_RACE_MAX_RANK}. A name is <b className="text-emerald-700 dark:text-emerald-300">TAKE</b> when it passes all
        nine checks (dots 1–9) — the same ones the auto-trader uses — or when its order block triggers (dot 10, door 2, a
        separate entry; S/T are advisory only, not checks:{' '}
        <b className="text-emerald-700 dark:text-emerald-300">TAKE · OB</b>). Participation evidence, not a buy signal by itself.
      </p>
      {data?.hidden && data.hidden.length > 0 && (
        <p className="border-b border-border px-2 py-1 text-[10px] text-muted-foreground">
          Hidden: {data.hidden.map((h) => `#${h.rank} ${h.symbol}`).join(', ')} — we can&apos;t trade these (avoid lot
          band, no live future, or not in our F&amp;O list).
        </p>
      )}
      {data?.cohort && data.cohort.honestReviewed > 0 && (
        <p className="border-b border-border px-2 py-1 text-[10px] text-muted-foreground">
          Cohort (last {data.cohort.days}d suggestions, resolved only): {data.cohort.hits}/{data.cohort.honestReviewed}{' '}
          target-first{data.cohort.hitRatePct != null ? ` (${data.cohort.hitRatePct}%)` : ''}
          {data.cohort.avgOutcomeR != null ? ` · avg ${data.cohort.avgOutcomeR}R` : ''}. Context, not a promise.
        </p>
      )}
      {data?.nseListFeedAgeMs &&
        (['oi', 'value', 'volume'] as const).some((k) => data.nseListFeedAgeMs![k] == null || data.nseListFeedAgeMs![k]! > 10 * 60_000) && (
          <p className="border-b border-border px-2 py-1 text-[10px] text-amber-700 dark:text-amber-400">
            NSE list feed stale/unavailable:{' '}
            {(
              [
                ['OI Build-up', data.nseListFeedAgeMs.oi],
                ['Most Active (value)', data.nseListFeedAgeMs.value],
                ['Most Active (volume)', data.nseListFeedAgeMs.volume],
              ] as const
            )
              .filter(([, age]) => age == null || age > 10 * 60_000)
              .map(([label, age]) => `${label} ${age == null ? 'unavailable' : `${Math.round(age / 60_000)}m old`}`)
              .join(' · ')}{' '}
            — check 4 stays grey (unknown) for names in no readable list; that is missing evidence, not a fail.
          </p>
        )}
      <GateLegend />
      <div className="flex-1 px-2 py-1.5">
        {!data ? (
          <p className="flex items-center justify-center gap-2 py-3 text-[11px] text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin text-primary" /> Loading…
          </p>
        ) : !data.success ? (
          <p className="py-3 text-center text-[11px] text-red-600 dark:text-red-400">{data.error ?? 'unavailable'}</p>
        ) : board.length === 0 ? (
          <p className="py-3 text-center text-[11px] text-muted-foreground">
            {data.sessionOpenedToday ? (
              <>
                <b className="text-foreground">Today&apos;s board isn&apos;t ready yet.</b> It needs TradeFinder captures after
                09:35 IST — check{' '}
                <a href="/tf" className="underline">
                  /tf
                </a>{' '}
                is capturing. An earlier day&apos;s board is deliberately not shown: TF&apos;s R-Factor restarts each morning.
              </>
            ) : (
              <>
                No TradeFinder race on record yet. Check{' '}
                <a href="/tf" className="underline">
                  /tf
                </a>{' '}
                is capturing.
              </>
            )}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {!verdictsLive ? (
              <p className="rounded border border-amber-300/60 bg-amber-50 px-2 py-1.5 text-[10px] leading-snug text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
                <b>No picks from this board.</b> {data.verdictNote}
              </p>
            ) : data.marketSideways?.stuck === true ? (
              // Market-regime gate (2026-10-29): names may pass all nine checks and still not be taken.
              <p className="rounded border border-amber-300/60 bg-amber-50 px-2 py-1.5 text-[10px] leading-snug text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
                <b>No trade — the whole market is sideways right now.</b> {data.marketSideways.reason}. Re-checked
                every scan.
              </p>
            ) : take.length > 0 ? (
              <div className="flex flex-col gap-1">
                <p className="text-[10px] font-semibold tracking-wide text-emerald-700 uppercase dark:text-emerald-300">
                  Take ({take.length})
                </p>
                {take.map((r) => (
                  <TakeRow key={r.symbol} r={r} date={boardDate} canHover={canHover} />
                ))}
              </div>
            ) : (
              <p className="rounded border border-dashed border-border px-2 py-1.5 text-center text-[10px] text-muted-foreground">
                Nothing passes all nine checks or triggers an order block right now.{watch.length > 0 ? ' Closest names below.' : ''}
              </p>
            )}

            {watch.length > 0 && (
              <div className="flex flex-col gap-1">
                <p className="text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
                  Watch · still climbing ({watch.length})
                </p>
                {watch.map((r) => (
                  <WatchRow key={r.symbol} r={r} date={boardDate} canHover={canHover} />
                ))}
              </div>
            )}

            {stalled.length > 0 && (
              <Collapsible
                title="Stalled · R-Factor not advancing"
                hint={`Still in TF's top ${data?.rankLimit ?? TF_RACE_MAX_RANK}, but the R-Factor stopped rising — the money is in, none is arriving.`}
                count={stalled.length}
              >
                {stalled.map((r) => (
                  <WatchRow key={r.symbol} r={r} dim />
                ))}
              </Collapsible>
            )}

            {dropped.length > 0 && (
              <Collapsible
                title={`Dropped · climbed earlier, left the top ${data?.rankLimit ?? TF_RACE_MAX_RANK}`}
                hint={`Names that were climbing inside TF's top ${data?.rankLimit ?? TF_RACE_MAX_RANK} earlier today — kept visible, never silently removed.`}
                count={dropped.length}
              >
                {dropped.map((d) => (
                  <DroppedRow key={d.symbol} d={d} />
                ))}
              </Collapsible>
            )}
          </div>
        )}
      </div>
    </section>
    </TooltipProvider>
  );
}
