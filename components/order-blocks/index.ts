/**
 * Order-block charts — reusable on any page (live, history, replay). Engine and rules:
 * lib/order-blocks/engine.ts (ob-v1.0-single-candle); API contract: lib/order-blocks/api.ts;
 * data: GET /api/order-blocks (recorded fyers_candles — no broker calls; history is limited to the
 * sessions the recorder keeps). Display only — no trading path reads these components.
 *
 *   OrderBlockChart      give it symbol + date (+ asOf replay, direction, Entry/SL/Target, refreshMs)
 *   OrderBlockChartView  same chart from data you already have
 *   OrderBlockPeek       hover-to-open chart on PC (plain label on touch)
 *   useOrderBlocks       the data hook (abort + stale-response safe, optional polling)
 *   useCanHover          mouse vs touch, for choosing hover or tap UI
 */
export { OrderBlockChart, OrderBlockChartView } from './order-block-chart';
export type { OrderBlockChartProps, OrderBlockChartViewProps } from './order-block-chart';
export { OrderBlockPeek } from './order-block-peek';
export type { OrderBlockPeekProps } from './order-block-peek';
export { useCanHover } from './use-can-hover';
export { useOrderBlocks } from './use-order-blocks';
export type { UseOrderBlocksResult } from './use-order-blocks';
export type { ObDirection, OrderBlocksData, OrderBlocksQuery, OrderBlocksSummary } from '@/lib/order-blocks/api';
