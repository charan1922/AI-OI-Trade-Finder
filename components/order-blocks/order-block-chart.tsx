'use client';

/**
 * 5-min candles + OUR order-block zones (lib/order-blocks/engine.ts) for one symbol and session, with the
 * optional nearest-zone read and Entry / SL / Target lines. Display only — nothing here feeds a trade.
 *
 *   <OrderBlockChart symbol="TCS" date="2026-11-09" />                         // a whole past session
 *   <OrderBlockChart symbol="TCS" date={d} asOf="2026-11-09 10:25:00" />        // replay: as it stood at 10:25
 *   <OrderBlockChart symbol="TCS" date={today} direction="bearish" refreshMs={60_000} />  // live, for a Put
 *   <OrderBlockChartView data={alreadyFetched} />                              // you bring the data
 *
 * Only completed bars, and only zones whose confirming close had happened by `asOf`, are ever drawn —
 * so a past view shows exactly what was knowable then. Library: lightweight-charts (same as /trade-viewer).
 */
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  LineSeries,
  LineStyle,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ObDirection, OrderBlocksData, OrderBlocksQuery } from '@/lib/order-blocks/api';
import type { ObState } from '@/lib/order-blocks/engine';
import { cn } from '@/lib/utils';
import { fmtIstTime, fromChartTimeSec, parseIstOrIso, rupee, toChartTimeSec, zoneRange } from './format';
import { EMA_PERIOD, emaPoints, vwapPoints } from './overlays';
import { useOrderBlocks } from './use-order-blocks';
import { OrderBlockZonesPrimitive } from './zones-primitive';

/** Header badge per data label: text + plain-English tooltip. */
const DATA_LABEL: Record<OrderBlocksData['label'], { text: string; title: string; live: boolean }> = {
  DELAYED: {
    text: 'DELAYED · ≤5 min',
    title:
      'Market open. Recorded 5-min candles: each is stored about 10 seconds after it closes, so the newest one shown is at most ~5 minutes behind live. The candle still forming is never shown.',
    live: true,
  },
  CLOSED: { text: 'SESSION CLOSED', title: "Today's market has closed — this is the recorded session.", live: false },
  HISTORICAL: { text: 'HISTORICAL', title: 'A past session, as recorded.', live: false },
};

const STATE_LABEL: Record<ObState, string> = {
  confirmed_active: 'active — not yet revisited',
  retested: 'retested (price came back into it)',
  invalidated: 'invalidated (a 5-min close went through its far edge)',
  expired: 'expired at session end',
};

export interface OrderBlockChartViewProps {
  data: OrderBlocksData;
  /** The replay time the data was cut at, shown in the header; omitted = "last completed bar". */
  asOf?: string;
  /** Wording of the nearest-zone line ("for a Call / Put"); only used when `data.summary` is present. */
  direction?: ObDirection;
  entry?: number | null;
  stop?: number | null;
  target?: number | null;
  /** Chart height in px (default 300). */
  height?: number;
  /** The plain-English "what am I looking at" note under the chart (default true). */
  showFootnote?: boolean;
  /** The "Nearest zones" read-out under the chart (default true). */
  showSummary?: boolean;
  className?: string;
}

export function OrderBlockChartView({
  data,
  asOf,
  direction,
  entry,
  stop,
  target,
  height = 300,
  showFootnote = true,
  showSummary = true,
  className,
}: OrderBlockChartViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Held by id, so a refreshed `data` always shows the zone's CURRENT state (or nothing if it is gone).
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Display-only overlays; both on by default, each can be hidden from the header chips.
  const [showEma, setShowEma] = useState(true);
  const [showVwap, setShowVwap] = useState(true);
  // Zones from both swing rules: the default (3/3) and door 2's extra 3/2 ones (older responses have none).
  const variantBlocks = data.variantBlocks ?? [];
  const allBlocks = [...data.blocks, ...variantBlocks];
  const selected = selectedId ? (allBlocks.find((b) => b.id === selectedId) ?? null) : null;
  const selectedIsVariant = selected != null && variantBlocks.some((b) => b.id === selected.id);

  useEffect(() => {
    if (!containerRef.current || data.bars.length === 0) return;
    const chart = createChart(containerRef.current, {
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: '#9ca3af', fontSize: 11 },
      grid: { vertLines: { color: 'rgba(127,127,127,0.08)' }, horzLines: { color: 'rgba(127,127,127,0.08)' } },
      rightPriceScale: { borderColor: 'rgba(127,127,127,0.2)' },
      timeScale: {
        borderColor: 'rgba(127,127,127,0.2)',
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: number) => {
          const d = new Date(time * 1000);
          return `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
        },
      },
      localization: {
        priceFormatter: (p: number) => p.toFixed(2),
        timeFormatter: (time: number) => {
          const d = new Date(time * 1000);
          return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} IST`;
        },
      },
      height,
      autoSize: true,
    });
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#10b981',
      downColor: '#ef4444',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#ef4444',
    });
    series.setData(
      data.bars.map((b) => ({ time: toChartTimeSec(b.startMs) as Time, open: b.open, high: b.high, low: b.low, close: b.close }))
    );
    // 9 EMA and session VWAP of today's own candles. Drawn as thin lines UNDER the zones' markers; no price-line
    // label and no crosshair marker, so they never crowd the Entry / SL / Target labels.
    const overlay = (pts: { startMs: number; value: number }[], color: string, style: LineStyle) => {
      if (pts.length === 0) return;
      const ls = chart.addSeries(LineSeries, {
        color,
        lineWidth: 1,
        lineStyle: style,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
      ls.setData(pts.map((p) => ({ time: toChartTimeSec(p.startMs) as Time, value: p.value })));
    };
    if (showEma) overlay(emaPoints(data.bars), '#f59e0b', LineStyle.Solid);
    if (showVwap) overlay(vwapPoints(data.bars), '#8b5cf6', LineStyle.Dashed);

    const variants = data.variantBlocks ?? [];
    series.attachPrimitive(new OrderBlockZonesPrimitive(data.blocks, data.bars, variants, data.bos ?? []));

    // The confirming (BOS) candle — the moment each zone became knowable.
    const markers: SeriesMarker<Time>[] = [
      ...data.blocks.map((ob) => ({ ob, variant: false })),
      ...variants.map((ob) => ({ ob, variant: true })),
    ]
      .map(({ ob, variant }) => {
        const bos = data.bars.find((b) => b.endMs === ob.confirmedAtMs);
        if (!bos) return null;
        const bull = ob.side === 'bullish';
        return {
          time: toChartTimeSec(bos.startMs) as Time,
          position: bull ? 'belowBar' : 'aboveBar',
          shape: bull ? 'arrowUp' : 'arrowDown',
          color: bull ? '#10b981' : '#ef4444',
          // The zone's range in the label, so it reads without zooming (a ₹150 box on a ₹6,000 day is a few pixels tall).
          text: `${variant ? 'OB 3/2' : 'OB'} ${zoneRange(ob.zoneLow, ob.zoneHigh)}`,
        } as SeriesMarker<Time>;
      })
      .filter((m): m is SeriesMarker<Time> => m !== null)
      .sort((a, b) => Number(a.time) - Number(b.time));
    if (markers.length > 0) createSeriesMarkers(series, markers);

    const line = (price: number | null | undefined, title: string, color: string, style: LineStyle) => {
      if (price == null || !Number.isFinite(price)) return;
      series.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title });
    };
    line(entry, 'Entry', '#3b82f6', LineStyle.Solid);
    line(stop, 'SL', '#ef4444', LineStyle.Dashed);
    line(target, 'Target', '#10b981', LineStyle.Dashed);

    // Click inside a zone → its rule checks; click elsewhere → clear.
    chart.subscribeClick((param) => {
      if (!param.point || param.time === undefined) {
        setSelectedId(null);
        return;
      }
      const price = series.coordinateToPrice(param.point.y);
      if (price === null) return;
      const tMs = fromChartTimeSec(Number(param.time));
      const hit = [...data.blocks, ...variants]
        .filter((ob) => {
          const end = ob.invalidatedAtMs ?? ob.expiredAtMs ?? Number.POSITIVE_INFINITY;
          return tMs >= ob.originStartMs && tMs < end && price >= ob.zoneLow && price <= ob.zoneHigh;
        })
        .sort((a, b) => b.confirmedAtMs - a.confirmedAtMs)[0];
      setSelectedId(hit?.id ?? null);
    });
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [data, entry, stop, target, height, showEma, showVwap]);

  const shell = cn('rounded-lg border border-border/50 bg-background/40 p-2', className);
  if (data.bars.length === 0) {
    return (
      <div className={cn(shell, 'text-[11px] text-muted-foreground')}>
        No recorded 5-min candles for {data.symbol} on {data.date}
        {asOf ? ' up to this read' : ''}.
      </div>
    );
  }
  const asOfMs = asOf ? parseIstOrIso(asOf) : Number.NaN;

  return (
    <div className={shell}>
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
        <span
          className={`rounded px-1.5 py-px font-bold ${DATA_LABEL[data.label].live ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300' : 'bg-muted text-foreground'}`}
          title={DATA_LABEL[data.label].title}
        >
          {DATA_LABEL[data.label].text}
        </span>
        <span className="font-semibold text-foreground">
          {data.symbol} · {data.date} · 5-min ·{' '}
          {Number.isFinite(asOfMs)
            ? `as of ${fmtIstTime(asOfMs)} IST`
            : `last completed bar ${fmtIstTime(data.bars[data.bars.length - 1].endMs)} IST`}
        </span>
        <span>
          {data.blocks.length} order block{data.blocks.length === 1 ? '' : 's'}
          {variantBlocks.length > 0 ? ` (+${variantBlocks.length} by the 3/2 rule)` : ''} · {data.algorithmVersion}
        </span>
        {!data.atrReady && <span className="text-amber-600 dark:text-amber-400">not enough history for ATR yet — no blocks possible</span>}
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => setShowEma((v) => !v)}
            aria-pressed={showEma}
            title={`${EMA_PERIOD} EMA of today's 5-min closes. Starts on the ${EMA_PERIOD}th candle (09:55 IST). Display only.`}
            className={cn('rounded border px-1.5 py-px font-semibold', showEma ? 'border-amber-500/60 text-amber-600 dark:text-amber-400' : 'border-border/60 text-muted-foreground line-through')}
          >
            {EMA_PERIOD} EMA
          </button>
          <button
            type="button"
            onClick={() => setShowVwap((v) => !v)}
            aria-pressed={showVwap}
            title="Session VWAP: running volume-weighted average price from the 09:15 candle. Display only."
            className={cn('rounded border px-1.5 py-px font-semibold', showVwap ? 'border-violet-500/60 text-violet-600 dark:text-violet-400' : 'border-border/60 text-muted-foreground line-through')}
          >
            VWAP
          </button>
        </span>
      </div>
      <div ref={containerRef} className="w-full" style={{ height }} />
      {showSummary && data.summary && (
        <div className="mt-1.5 rounded border border-border/60 bg-muted/30 px-2 py-1 text-[10.5px] leading-snug">
          <span className="font-semibold text-foreground">Nearest zones</span>{' '}
          <span className="text-muted-foreground">
            (vs the last 5-min close {rupee(data.summary.price)} at {fmtIstTime(data.summary.priceAtMs)} IST
            {direction ? `, for a ${direction === 'bearish' ? 'Put' : 'Call'}` : ''}):
          </span>{' '}
          {data.summary.read}
        </div>
      )}
      {showFootnote && (
        <div className="mt-1 text-[9.5px] leading-snug text-muted-foreground">
          Green/red boxes are <b>order-block zones from our documented rule set</b> — the last opposite candle before a strong
          5-min close through a confirmed swing level. They are inferred price areas, <b>not institutional orders</b> and not a
          trade signal; each appears only after its ▲/▼ OB candle closed. Faded dashed = invalidated or expired. Lighter
          dashed boxes (marked <b>OB 3/2</b>) are zones only the order-block entry&apos;s second swing rule finds (a top/bottom
          confirmed by 2 candles after it instead of 3). The dashed <b>BOS</b> line is a break of structure: a 5-min candle
          closed through the latest swing level, in the same direction as the break before it. <b>CHoCH</b> (change of
          character) is the first break the other way — the trend may be turning.
          {entry != null || stop != null || target != null ? <> Blue/red/green lines are this pick&apos;s Entry / SL / Target.</> : null} Click
          a box for its rule checks.
        </div>
      )}
      {selected && (
        <div className="mt-1.5 rounded border border-border/60 bg-muted/30 p-2 text-[10.5px] leading-relaxed">
          <div className="font-semibold text-foreground">
            {selected.side === 'bullish' ? 'Bullish' : 'Bearish'} order block {rupee(selected.zoneLow)} – {rupee(selected.zoneHigh)}
            {selectedIsVariant ? ' · 3/2 swing rule (2 candles after the top/bottom)' : ' · 3/3 swing rule'}
          </div>
          <div>
            Source candle {fmtIstTime(selected.originStartMs)}–{fmtIstTime(selected.originEndMs)} IST (the last{' '}
            {selected.side === 'bullish' ? 'red' : 'green'} candle before the move); zone = its full high–low.
          </div>
          <div>
            Confirmed at the {fmtIstTime(selected.confirmedAtMs)} IST close: it closed{' '}
            {selected.side === 'bullish' ? 'above the swing high' : 'below the swing low'} {rupee(selected.brokenPivotPrice)} (known
            since {fmtIstTime(selected.brokenPivotKnownAtMs)}).
          </div>
          <div>
            Strength checks: body {Math.round(selected.bodyRatio * 100)}% of the candle (needs ≥ {Math.round(data.config.minBodyRatio * 100)}%) ·
            body {selected.bodyAtrRatio.toFixed(2)}× ATR (needs ≥ {data.config.minBodyAtr}×) · {selected.preconfirmationOverlapBars} bar(s)
            touched the zone before confirmation.
          </div>
          <div>
            State: <b>{STATE_LABEL[selected.state]}</b>
            {selected.firstRetestAtMs != null && <> · first retest {fmtIstTime(selected.firstRetestAtMs)}</>}
            {selected.invalidatedAtMs != null && <> · invalidated {fmtIstTime(selected.invalidatedAtMs)}</>}. Invalidation rule: a 5-min
            close {selected.side === 'bullish' ? `below ${rupee(selected.zoneLow)}` : `above ${rupee(selected.zoneHigh)}`} (a wick alone
            does not count).
          </div>
        </div>
      )}
    </div>
  );
}

export interface OrderBlockChartProps
  extends OrderBlocksQuery,
    Omit<OrderBlockChartViewProps, 'data' | 'asOf' | 'direction'> {
  /** Re-fetch every N ms while mounted (live views). Omit for past sessions — they don't change. */
  refreshMs?: number;
}

/** Fetching wrapper: give it a symbol + date (+ optional replay time / direction) and it draws the chart. */
export function OrderBlockChart({ symbol, date, asOf, direction, refreshMs, className, ...view }: OrderBlockChartProps) {
  const { data, error, loading } = useOrderBlocks({ symbol, date, asOf, direction }, { refreshMs });
  if (!data) {
    return (
      <div className={cn('flex items-center gap-1.5 p-2 text-[11px] text-muted-foreground', className)}>
        {loading ? (
          <>
            <Loader2 className="h-3 w-3 animate-spin" /> Loading 5-min candles…
          </>
        ) : (
          <>Order blocks unavailable: {error ?? 'no data'}</>
        )}
      </div>
    );
  }
  return <OrderBlockChartView data={data} asOf={asOf} direction={direction} className={className} {...view} />;
}
