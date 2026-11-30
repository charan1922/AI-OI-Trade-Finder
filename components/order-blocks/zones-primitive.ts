/**
 * lightweight-charts series primitive that draws each order-block zone as a rectangle, from its origin
 * candle to where it ended (invalidated / expired) or to the last bar while it is still live, plus the
 * BREAK OF STRUCTURE behind each zone: a dashed line at the broken swing level from the swing candle to
 * the breakout candle, labelled "BOS" (same direction as the previous break) or "CHoCH" (the first break
 * the other way — the trend may be turning). Zones found ONLY by door 2's 3/2 swing rule are drawn lighter with
 * a dashed outline and a "3/2" tag. Uses the library's official plug-in API (ISeriesPrimitive), so
 * everything pans and zooms with the candles.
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

  paneViews() {
    return [
      {
        zOrder: () => 'bottom' as const,
        renderer: () => ({
          draw: (target: { useMediaCoordinateSpace: (f: (s: { context: CanvasRenderingContext2D }) => void) => void }) => {
            const chart = this.chart;
            const series = this.series;
            if (!chart || !series || this.bars.length === 0) return;
            const ts = chart.timeScale();
            const lastBar = this.bars[this.bars.length - 1];
            // Half a bar's width, so a rectangle covers its first and last candle completely.
            const x0 = ts.timeToCoordinate(toChartTimeSec(this.bars[0].startMs) as Time);
            const x1 = this.bars.length > 1 ? ts.timeToCoordinate(toChartTimeSec(this.bars[1].startMs) as Time) : null;
            const half = x0 !== null && x1 !== null ? Math.abs(x1 - x0) / 2 : 3;
            target.useMediaCoordinateSpace(({ context }) => {
              const drawZone = (ob: OrderBlock, variant: boolean) => {
                const endMs = ob.invalidatedAtMs ?? ob.expiredAtMs ?? lastBar.endMs;
                const endBar = [...this.bars].reverse().find((b) => b.endMs <= endMs) ?? lastBar;
                const left = ts.timeToCoordinate(toChartTimeSec(ob.originStartMs) as Time);
                const right = ts.timeToCoordinate(toChartTimeSec(endBar.startMs) as Time);
                const top = series.priceToCoordinate(ob.zoneHigh);
                const bottom = series.priceToCoordinate(ob.zoneLow);
                if (left === null || right === null || top === null || bottom === null) return;
                const dead = ob.state === 'invalidated' || ob.state === 'expired';
                const rgb = ob.side === 'bullish' ? BULL_RGB : BEAR_RGB;
                const fill = dead ? 0.07 : variant ? 0.1 : 0.2;
                const edge = dead ? 0.35 : variant ? 0.6 : 0.85;
                context.fillStyle = `rgba(${rgb},${fill})`;
                context.strokeStyle = `rgba(${rgb},${edge})`;
                context.lineWidth = 1;
                context.setLineDash(dead || variant ? [4, 3] : []);
                const x = left - half;
                const w = right + half - x;
                const y = Math.min(top, bottom);
                const h = Math.max(1, Math.abs(bottom - top));
                context.fillRect(x, y, w, h);
                context.strokeRect(x, y, w, h);
                context.setLineDash([]);
                if (variant) {
                  context.fillStyle = `rgba(${rgb},0.9)`;
                  context.font = '9px sans-serif';
                  context.textBaseline = 'bottom';
                  context.fillText('3/2', x + 2, y - 1);
                }
              };
              for (const ob of this.blocks) drawZone(ob, false);
              for (const ob of this.variantBlocks) drawZone(ob, true);

              // BOS: the swing level the breakout candle closed through.
              for (const line of this.bos) {
                const from = ts.timeToCoordinate(toChartTimeSec(line.fromMs) as Time);
                const to = ts.timeToCoordinate(toChartTimeSec(line.toMs) as Time);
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
                context.fillStyle = `rgba(${rgb},0.95)`;
                context.font = 'bold 9px sans-serif';
                context.textBaseline = line.side === 'bullish' ? 'bottom' : 'top';
                const label = line.rule === '3/2' ? `${line.kind} 3/2` : line.kind;
                const tw = context.measureText(label).width;
                context.fillText(label, Math.max(from, to + half - tw), line.side === 'bullish' ? y - 2 : y + 2);
              }
            });
          },
        }),
      },
    ];
  }
}
