/**
 * lightweight-charts series primitive that draws each order-block zone as a rectangle, from its origin
 * candle to where it ended (invalidated / expired) or to the last bar while it is still live, plus the
 * BREAK OF STRUCTURE behind each zone: a dashed line at the broken swing level from the swing candle to
 * the breakout candle, labelled "BOS" (same direction as the previous break) or "CHoCH" (the first break
 * the other way — the trend may be turning). Zones found ONLY by door 2's 3/2 swing rule are drawn lighter with
 * a dashed outline (the chart marks them "OB 3/2"). Labels sit on a top layer so a candle never hides them.
 * Uses the library's official plug-in API (ISeriesPrimitive), so everything pans and zooms with the candles.
 */
import type { ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import type { ObBosLine } from '@/lib/order-blocks/api';
import type { ObBar, OrderBlock } from '@/lib/order-blocks/engine';
import { toChartTimeSec } from './format';

const BULL_RGB = '16,185,129';
const BEAR_RGB = '239,68,68';

export class OrderBlockZonesPrimitive implements ISeriesPrimitive<Time> {
  private chart: SeriesAttachedParameter<Time>['chart'] | null = null;
  private series: ISeriesApi<SeriesType> | null = null;

  constructor(
    private readonly blocks: readonly OrderBlock[],
    private readonly bars: readonly ObBar[],
    /** Zones only the 3/2 rule finds (drawn lighter). */
    private readonly variantBlocks: readonly OrderBlock[] = [],
    private readonly bos: readonly ObBosLine[] = []
  ) {}

  attached(p: SeriesAttachedParameter<Time>): void {
    this.chart = p.chart;
    this.series = p.series;
  }

  detached(): void {
    this.chart = null;
    this.series = null;
  }

  /** Pixel geometry shared by both layers, or null while the chart is not attached / has no bars. */
  private geometry() {
    const chart = this.chart;
    const series = this.series;
    if (!chart || !series || this.bars.length === 0) return null;
    const ts = chart.timeScale();
    // Half a bar's width, so a rectangle covers its first and last candle completely.
    const x0 = ts.timeToCoordinate(toChartTimeSec(this.bars[0].startMs) as Time);
    const x1 = this.bars.length > 1 ? ts.timeToCoordinate(toChartTimeSec(this.bars[1].startMs) as Time) : null;
    const half = x0 !== null && x1 !== null ? Math.abs(x1 - x0) / 2 : 3;
    const x = (ms: number) => ts.timeToCoordinate(toChartTimeSec(ms) as Time);
    return { series, half, x, lastBar: this.bars[this.bars.length - 1] };
  }

  paneViews() {
    type Target = { useMediaCoordinateSpace: (f: (s: { context: CanvasRenderingContext2D }) => void) => void };
    return [
      // Layer 1, UNDER the candles: zones and the break-of-structure lines.
      {
        zOrder: () => 'bottom' as const,
        renderer: () => ({
          draw: (target: Target) => {
            const g = this.geometry();
            if (!g) return;
            const { series, half, x, lastBar } = g;
            target.useMediaCoordinateSpace(({ context }) => {
              const drawZone = (ob: OrderBlock, variant: boolean) => {
                const endMs = ob.invalidatedAtMs ?? ob.expiredAtMs ?? lastBar.endMs;
                const endBar = [...this.bars].reverse().find((b) => b.endMs <= endMs) ?? lastBar;
                const left = x(ob.originStartMs);
                const right = x(endBar.startMs);
                const top = series.priceToCoordinate(ob.zoneHigh);
                const bottom = series.priceToCoordinate(ob.zoneLow);
                if (left === null || right === null || top === null || bottom === null) return;
                const dead = ob.state === 'invalidated' || ob.state === 'expired';
                const rgb = ob.side === 'bullish' ? BULL_RGB : BEAR_RGB;
                context.fillStyle = `rgba(${rgb},${dead ? 0.07 : variant ? 0.1 : 0.2})`;
                context.strokeStyle = `rgba(${rgb},${dead ? 0.35 : variant ? 0.6 : 0.85})`;
                context.lineWidth = 1;
                context.setLineDash(dead || variant ? [4, 3] : []);
                const bx = left - half;
                const by = Math.min(top, bottom);
                context.fillRect(bx, by, right + half - bx, Math.max(1, Math.abs(bottom - top)));
                context.strokeRect(bx, by, right + half - bx, Math.max(1, Math.abs(bottom - top)));
                context.setLineDash([]);
              };
              for (const ob of this.blocks) drawZone(ob, false);
              for (const ob of this.variantBlocks) drawZone(ob, true);
              for (const line of this.bos) {
                const from = x(line.fromMs);
                const to = x(line.toMs);
                const y = series.priceToCoordinate(line.price);
                if (from === null || to === null || y === null) continue;
                const rgb = line.side === 'bullish' ? BULL_RGB : BEAR_RGB;
                context.strokeStyle = `rgba(${rgb},${line.rule === '3/2' ? 0.65 : 0.95})`;
                context.lineWidth = 1;
                context.setLineDash([3, 3]);
                context.beginPath();
                context.moveTo(from, y);
                context.lineTo(to + half, y);
                context.stroke();
                context.setLineDash([]);
              }
            });
          },
        }),
      },
      // Layer 2, OVER the candles: the BOS / CHoCH labels, centred on their line (as LuxAlgo places them) on a
      // small dark pill so a candle never hides them.
      {
        zOrder: () => 'top' as const,
        renderer: () => ({
          draw: (target: Target) => {
            const g = this.geometry();
            if (!g) return;
            const { series, half, x } = g;
            target.useMediaCoordinateSpace(({ context }) => {
              context.font = 'bold 9px sans-serif';
              context.textBaseline = 'middle';
              for (const line of this.bos) {
                const from = x(line.fromMs);
                const to = x(line.toMs);
                const y = series.priceToCoordinate(line.price);
                if (from === null || to === null || y === null) continue;
                const label = line.rule === '3/2' ? `${line.kind} 3/2` : line.kind;
                const w = context.measureText(label).width + 6;
                const h = 12;
                const cx = (from + to + half) / 2;
                // Above the line for an up-break, below it for a down-break — the side the price came from is clear.
                const cy = line.side === 'bullish' ? y - h / 2 - 2 : y + h / 2 + 2;
                context.fillStyle = 'rgba(15,23,42,0.78)';
                context.fillRect(cx - w / 2, cy - h / 2, w, h);
                context.fillStyle = line.side === 'bullish' ? '#34d399' : '#f87171';
                context.fillText(label, cx - w / 2 + 3, cy + 0.5);
              }
            });
          },
        }),
      },
    ];
  }
}
