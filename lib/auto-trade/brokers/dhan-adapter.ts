/**
 * Dhan execution adapter — the ONLY bridge between auto-trade and the
 * standalone lib/dhan-trade library. All Dhan protocol knowledge (auth, REST
 * paths, field names, error codes, static IP) lives in that library; this file
 * only maps its types onto the BrokerAdapter contract and keeps the fail-closed
 * semantics the engine relies on.
 *
 * Orders are MARKET INTRADAY NSE_FNO. They only reach the exchange from the
 * whitelisted static IP (lib/dhan-trade/static-ip.ts).
 */

import {
  DhanApiError,
  cancelOrder,
  getFunds,
  getOrder,
  getOrderByCorrelationId,
  getPositions,
  isAmbiguousPlacement,
  isLiveStatus,
  listOrders,
  placeOrder,
  type DhanOrder,
} from '@/lib/dhan-trade';
import {
  BrokerSubmissionError,
  type BrokerAdapter,
  type BrokerBookPosition,
  type BrokerFunds,
  type BrokerOpenOrder,
  type BrokerPnlRead,
  type BrokerPositionQuery,
  type BrokerPositionRead,
  type OrderState,
  type OrderTicket,
  type PlacedOrder,
  type RecoveredOrder,
} from './adapter';
import { ticketQtyUnits } from './adapter';

const TAG = '[DhanTrade]';

/** Dhan orderStatus → our OrderState.status. */
export function mapStatus(orderStatus: string): OrderState['status'] {
  switch (orderStatus) {
    case 'TRADED':
      return 'filled';
    case 'REJECTED':
      return 'rejected';
    case 'CANCELLED':
    case 'EXPIRED':
      return 'cancelled';
    case 'TRANSIT':
    case 'PENDING':
    case 'PART_TRADED':
    case 'MODIFIED':
    case 'TRIGGERED':
      return 'pending';
    default:
      return 'unknown';
  }
}

function toState(o: DhanOrder): OrderState {
  return {
    status: mapStatus(o.orderStatus),
    avgFillPrice: o.averageTradedPrice != null && o.averageTradedPrice > 0 ? o.averageTradedPrice : null,
    filledQtyUnits: o.filledQty != null && o.filledQty > 0 ? o.filledQty : null,
    detail: o.omsErrorDescription ?? undefined,
  };
}

export class DhanAdapter implements BrokerAdapter {
  readonly id = 'dhan' as const;

  async getFunds(): Promise<BrokerFunds> {
    try {
      return await getFunds();
    } catch (err) {
      console.warn(`${TAG} fundlimit failed: ${(err as Error).message}`);
      return { available: null };
    }
  }

  async placeMarketOrder(ticket: OrderTicket): Promise<PlacedOrder> {
    // The caller's persisted correlationId is the recovery key if the response is lost.
    let result: Awaited<ReturnType<typeof placeOrder>>;
    try {
      result = await placeOrder({
        correlationId: ticket.correlationId,
        transactionType: ticket.side,
        exchangeSegment: 'NSE_FNO',
        productType: 'INTRADAY',
        orderType: 'MARKET',
        securityId: ticket.optSecurityId,
        quantity: ticketQtyUnits(ticket),
      });
    } catch (err) {
      throw new BrokerSubmissionError((err as Error).message, isAmbiguousPlacement(err));
    }
    if (!result.orderId) throw new BrokerSubmissionError(`${TAG} order response had no orderId`, true);
    if (result.orderStatus === 'REJECTED') {
      throw new BrokerSubmissionError(`${TAG} order ${result.orderId} rejected at placement`, false);
    }
    return { brokerOrderId: result.orderId };
  }

  async getOrderByCorrelationId(correlationId: string): Promise<RecoveredOrder | null> {
    const order = await getOrderByCorrelationId(correlationId);
    return order ? { brokerOrderId: order.orderId, ...toState(order) } : null;
  }

  async getOrderState(brokerOrderId: string): Promise<OrderState> {
    try {
      return toState(await getOrder(brokerOrderId));
    } catch (err) {
      return { status: 'unknown', avgFillPrice: null, detail: (err as Error).message };
    }
  }

  async getNetPosition(query: BrokerPositionQuery): Promise<BrokerPositionRead> {
    try {
      const row = (await getPositions()).find((p) => p.securityId === query.optSecurityId);
      // A successful read with no row for the contract = definitively flat.
      if (!row) return { kind: 'verified', netQtyUnits: 0, sellAvg: null };
      // A row with no parseable netQty is UNKNOWN, never flat.
      if (row.netQty == null) {
        return { kind: 'unavailable', reason: `position row for securityId ${query.optSecurityId} has no parseable netQty` };
      }
      return { kind: 'verified', netQtyUnits: row.netQty, sellAvg: row.sellAvg != null && row.sellAvg > 0 ? row.sellAvg : null };
    } catch (err) {
      console.warn(`${TAG} positions lookup failed: ${(err as Error).message}`);
      return { kind: 'unavailable', reason: (err as Error).message };
    }
  }

  async listNetPositions(): Promise<BrokerBookPosition[] | null> {
    try {
      // Only INTRADAY NSE F&O rows — the class this module creates. The operator's
      // own delivery/margin positions never trip the orphan latch.
      return (await getPositions())
        .filter((p) => p.exchangeSegment === 'NSE_FNO' && p.productType === 'INTRADAY')
        .map((p) => ({
          rawSymbol: p.tradingSymbol ?? p.securityId ?? 'unknown',
          securityId: p.securityId,
          netQtyUnits: p.netQty,
        }));
    } catch (err) {
      console.warn(`${TAG} listNetPositions failed: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Dhan's own session P&L, summed from /positions. Account-wide (see the
   * BrokerPnlRead scope warning). A PARTIAL read is 'unavailable': a skipped row
   * would under-report a loss — the one direction a cross-check must not be wrong in.
   */
  async getBrokerPnl(): Promise<BrokerPnlRead> {
    try {
      let realized = 0;
      let unrealized = 0;
      let sawUnrealized = false;
      for (const row of await getPositions()) {
        if (row.realizedProfit == null) {
          return {
            kind: 'unavailable',
            reason: `position row ${row.tradingSymbol ?? row.securityId ?? '?'} has no parseable realizedProfit`,
          };
        }
        realized += row.realizedProfit;
        if (row.unrealizedProfit != null) {
          unrealized += row.unrealizedProfit;
          sawUnrealized = true;
        }
      }
      const unrealizedOut = sawUnrealized ? unrealized : null;
      return { kind: 'verified', realized, unrealized: unrealizedOut, total: realized + (unrealizedOut ?? 0) };
    } catch (err) {
      console.warn(`${TAG} getBrokerPnl failed: ${(err as Error).message}`);
      return { kind: 'unavailable', reason: (err as Error).message };
    }
  }

  async listOpenOrders(): Promise<BrokerOpenOrder[] | null> {
    try {
      return (await listOrders())
        .filter((o) => isLiveStatus(o.orderStatus))
        .map((o) => ({
          brokerOrderId: o.orderId,
          rawSymbol: o.tradingSymbol ?? o.securityId ?? '',
          side: o.transactionType === 'SELL' ? ('SELL' as const) : ('BUY' as const),
          qtyUnits: o.remainingQuantity ?? o.quantity,
        }));
    } catch (err) {
      console.warn(`${TAG} listOpenOrders failed: ${(err as Error).message}`);
      return null;
    }
  }

  async cancelOrder(brokerOrderId: string): Promise<void> {
    try {
      await cancelOrder(brokerOrderId);
    } catch (err) {
      if (err instanceof DhanApiError) throw err;
      throw new Error(`${TAG} cancel ${brokerOrderId} failed: ${(err as Error).message}`);
    }
  }
}
