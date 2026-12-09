/**
 * Orders: place, read, cancel. Placement needs the account's static IP
 * whitelisted at Dhan (see static-ip.ts) — reads and cancels of the order book
 * do not, but modify/cancel are listed as IP-restricted in Dhan's docs.
 *
 *   POST   /v2/orders                      DELETE /v2/orders/{id}
 *   GET    /v2/orders                      GET    /v2/orders/{id}
 *   GET    /v2/orders/external/{correlationId}
 */

import { dhanRequest } from './http';
import { getClientId } from './auth';
import type { DhanOrder, PlaceOrderInput, PlaceOrderResult } from './types';

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

export function parseOrder(row: Record<string, unknown>): DhanOrder {
  return {
    orderId: String(row.orderId ?? ''),
    correlationId: str(row.correlationId),
    orderStatus: String(row.orderStatus ?? ''),
    transactionType: row.transactionType === 'SELL' ? 'SELL' : row.transactionType === 'BUY' ? 'BUY' : null,
    securityId: str(row.securityId),
    tradingSymbol: str(row.tradingSymbol),
    quantity: num(row.quantity),
    remainingQuantity: num(row.remainingQuantity),
    filledQty: num(row.filledQty ?? row.tradedQuantity ?? row.filledQuantity),
    averageTradedPrice: num(row.averageTradedPrice),
    omsErrorCode: str(row.omsErrorCode),
    omsErrorDescription: str(row.omsErrorDescription),
  };
}

/** Dhan returns a bare object for one order on some deployments and a 1-element array on others. */
const firstRow = (data: unknown): Record<string, unknown> =>
  (Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : (data as Record<string, unknown>)) ?? {};

export async function placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult> {
  const data = await dhanRequest<Record<string, unknown>>('/orders', {
    method: 'POST',
    body: {
      dhanClientId: await getClientId(),
      correlationId: input.correlationId,
      transactionType: input.transactionType,
      exchangeSegment: input.exchangeSegment,
      productType: input.productType,
      orderType: input.orderType,
      validity: input.validity ?? 'DAY',
      securityId: input.securityId,
      quantity: input.quantity,
      disclosedQuantity: 0,
      price: input.orderType === 'MARKET' ? 0 : (input.price ?? 0),
      afterMarketOrder: false,
    },
  });
  return { orderId: String(data.orderId ?? ''), orderStatus: String(data.orderStatus ?? '') };
}

export async function getOrder(orderId: string): Promise<DhanOrder> {
  return parseOrder(firstRow(await dhanRequest(`/orders/${encodeURIComponent(orderId)}`, { method: 'GET' })));
}

/** Null when Dhan has no order with this correlation id (HTTP 404 or an empty body). */
export async function getOrderByCorrelationId(correlationId: string): Promise<DhanOrder | null> {
  try {
    const order = parseOrder(firstRow(await dhanRequest(`/orders/external/${encodeURIComponent(correlationId)}`, { method: 'GET' })));
    return order.orderId ? order : null;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

export async function listOrders(): Promise<DhanOrder[]> {
  const data = await dhanRequest<unknown>('/orders', { method: 'GET' });
  return Array.isArray(data) ? (data as Record<string, unknown>[]).map(parseOrder).filter((o) => o.orderId !== '') : [];
}

export async function cancelOrder(orderId: string): Promise<void> {
  await dhanRequest(`/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' });
}

/** True for statuses that are still live at the exchange (not yet terminal). */
export function isLiveStatus(status: string): boolean {
  return status === 'TRANSIT' || status === 'PENDING' || status === 'PART_TRADED' || status === 'MODIFIED' || status === 'TRIGGERED';
}
