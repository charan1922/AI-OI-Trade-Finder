/**
 * Account reads: positions, funds, profile.
 *   GET /v2/positions   GET /v2/fundlimit   GET /v2/profile
 * Parsing is strict: a field that is missing or not a finite number becomes
 * null, never 0 — callers must not read "cannot parse" as "flat".
 */

import { dhanRequest } from './http';
import type { DhanFunds, DhanPosition } from './types';

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

export function parsePosition(row: Record<string, unknown>): DhanPosition {
  return {
    securityId: str(row.securityId),
    tradingSymbol: str(row.tradingSymbol),
    exchangeSegment: str(row.exchangeSegment),
    productType: str(row.productType),
    netQty: num(row.netQty),
    sellAvg: num(row.sellAvg ?? row.sellAverage),
    realizedProfit: num(row.realizedProfit),
    unrealizedProfit: num(row.unrealizedProfit),
  };
}

/** The day's position book. Throws if the response is not an array (never guesses an empty book). */
export async function getPositions(): Promise<DhanPosition[]> {
  const data = await dhanRequest<unknown>('/positions', { method: 'GET' });
  if (!Array.isArray(data)) throw new Error('[DhanTrade] /positions response was not an array');
  return (data as Record<string, unknown>[]).map(parsePosition);
}

export async function getFunds(): Promise<DhanFunds> {
  const data = await dhanRequest<Record<string, unknown>>('/fundlimit', { method: 'GET' });
  // Dhan's own spelling is `availabelBalance`; accept the correct one too.
  return { available: num(data.availabelBalance ?? data.availableBalance) };
}

/** Raw profile (token validity, active segments, data plan). Field names are Dhan's; not parsed further. */
export async function getProfile(): Promise<Record<string, unknown>> {
  return dhanRequest<Record<string, unknown>>('/profile', { method: 'GET' });
}
