/**
 * lightweight-charts series primitive that draws each order-block zone as a rectangle, from its origin
 * candle to where it ended (invalidated / expired) or to the last bar while it is still live.
 * Uses the library's official plug-in API (ISeriesPrimitive), so zones pan and zoom with the candles.
 */
import type { ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, SeriesType, Time } from 'lightweight-charts';
import type { ObBar, OrderBlock } from '@/lib/order-blocks/engine';
import { toChartTimeSec } from './format';

const BULL_RGB = '16,185,129';
const BEAR_RGB = '239,68,68';

export class OrderBlockZonesPrimitive implements ISeriesPrimitive<Time> {
  private chart: SeriesAttachedParameter<Time>['chart'] | null = null;
  private series: ISeriesApi<SeriesType> | null = null;

  constructor(
    private readonly blocks: readonly OrderBlock[],
    private readonly bars: readonly ObBar[]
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
              for (const ob of this.blocks) {
                const endMs = ob.invalidatedAtMs ?? ob.expiredAtMs ?? lastBar.endMs;
                const endBar = [...this.bars].reverse().find((b) => b.endMs <= endMs) ?? lastBar;
                const left = ts.timeToCoordinate(toChartTimeSec(ob.originStartMs) as Time);
                const right = ts.timeToCoordinate(toChartTimeSec(endBar.startMs) as Time);
                const top = series.priceToCoordinate(ob.zoneHigh);
                const bottom = series.priceToCoordinate(ob.zoneLow);
                if (left === null || right === null || top === null || bottom === null) continue;
                const dead = ob.state === 'invalidated' || ob.state === 'expired';
                const rgb = ob.side === 'bullish' ? BULL_RGB : BEAR_RGB;
                context.fillStyle = `rgba(${rgb},${dead ? 0.07 : 0.2})`;
                context.strokeStyle = `rgba(${rgb},${dead ? 0.35 : 0.85})`;
                context.lineWidth = 1;
                context.setLineDash(dead ? [4, 3] : []);
                const x = left - half;
                const w = right + half - x;
                const y = Math.min(top, bottom);
                const h = Math.max(1, Math.abs(bottom - top));
                context.fillRect(x, y, w, h);
                context.strokeRect(x, y, w, h);
                context.setLineDash([]);
              }
            });
          },
        }),
      },
    ];
  }
}
