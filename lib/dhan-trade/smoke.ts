/**
 * ₹0 order-pipeline smoke test: place ONE unfillable ₹1 LIMIT BUY, confirm it
 * shows in the order book, cancel it. Proves — without risking a rupee — that
 * the token works, the static IP is whitelisted (an order from a wrong IP is
 * refused at the place step), and cancel works.
 *
 * The library takes no quote feed, so the caller supplies the contract's last
 * traded price. Under ₹10 the test aborts: a ₹1 limit might then be fillable.
 */

import { cancelOrder, listOrders, placeOrder } from './orders';
import { looksLikeStaticIpRejection } from './errors';

export interface SmokeInput {
  securityId: string;
  quantity: number;
  /** Last traded price of the contract, from the caller's own quote source. */
  ltp: number | null;
  correlationId?: string;
}

export interface SmokeResult {
  ok: boolean;
  steps: string[];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function runOrderSmoke(input: SmokeInput): Promise<SmokeResult> {
  const steps: string[] = [];
  if (input.ltp == null || !Number.isFinite(input.ltp) || input.ltp < 10) {
    steps.push(`ABORT: LTP ${input.ltp ?? 'unavailable'} — under ₹10 or unknown, a ₹1 limit would not be safely unfillable`);
    return { ok: false, steps };
  }
  steps.push(`contract ${input.securityId} LTP ₹${input.ltp}`);

  const correlationId = input.correlationId ?? `SMOKE${Date.now().toString(36).toUpperCase()}`;
  let orderId: string;
  try {
    const placed = await placeOrder({
      correlationId,
      transactionType: 'BUY',
      exchangeSegment: 'NSE_FNO',
      productType: 'INTRADAY',
      orderType: 'LIMIT',
      price: 1,
      securityId: input.securityId,
      quantity: input.quantity,
    });
    orderId = placed.orderId;
    if (!orderId || placed.orderStatus === 'REJECTED') {
      steps.push(`PLACE REJECTED — status ${placed.orderStatus || '—'}, id ${orderId || '—'}`);
      return { ok: false, steps };
    }
    steps.push(`order ACCEPTED: id ${orderId} (limit ₹1, tag ${correlationId}, status ${placed.orderStatus})`);
  } catch (err) {
    const hint = looksLikeStaticIpRejection(err) ? ' — this looks like the static-IP whitelist: orders only work from the whitelisted address' : '';
    steps.push(`PLACE REFUSED — Dhan's exact answer: ${(err as Error).message}${hint}`);
    return { ok: false, steps };
  }

  await sleep(1500);
  try {
    const mine = (await listOrders()).find((o) => o.orderId === orderId);
    steps.push(mine ? `visible in order book (status ${mine.orderStatus})` : 'NOT visible in order book yet');
  } catch (err) {
    steps.push(`order-book check failed: ${(err as Error).message}`);
  }

  try {
    await cancelOrder(orderId);
    steps.push('cancel sent — ₹0 spent, nothing left behind');
  } catch (err) {
    steps.push(`CANCEL FAILED — cancel order ${orderId} MANUALLY at Dhan NOW: ${(err as Error).message}`);
    return { ok: false, steps };
  }
  return { ok: true, steps };
}
