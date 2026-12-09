/**
 * Static-IP whitelist (SEBI retail-algo rule): Dhan accepts order placement,
 * modification and cancellation ONLY from a whitelisted IPv4/IPv6 address.
 * Data and read APIs are unaffected.
 *
 *   GET  /v2/ip/getIP      POST /v2/ip/setIP      PUT /v2/ip/modifyIP
 *   body: { dhanClientId, ip, ipFlag: 'PRIMARY' | 'SECONDARY' }
 *
 * Dhan locks a set IP for 7 days, so setIP/modifyIP are deliberately NOT
 * wired to anything automatic — they are here for an operator to call.
 */

import { getClientId } from './auth';
import { dhanRequest } from './http';
import type { DhanStaticIps } from './types';

const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

export async function getStaticIps(): Promise<DhanStaticIps> {
  const d = await dhanRequest<Record<string, unknown>>('/ip/getIP', { method: 'GET' });
  return {
    primaryIP: str(d.primaryIP),
    secondaryIP: str(d.secondaryIP),
    modifyDatePrimary: str(d.modifyDatePrimary),
    modifyDateSecondary: str(d.modifyDateSecondary),
  };
}

export type IpFlag = 'PRIMARY' | 'SECONDARY';

export async function setStaticIp(ip: string, ipFlag: IpFlag): Promise<{ message: string | null; status: string | null }> {
  const d = await dhanRequest<Record<string, unknown>>('/ip/setIP', {
    method: 'POST',
    body: { dhanClientId: await getClientId(), ip, ipFlag },
  });
  return { message: str(d.message), status: str(d.status) };
}

/** Only valid inside the modification window reported by getStaticIps(). */
export async function modifyStaticIp(ip: string, ipFlag: IpFlag): Promise<{ message: string | null; status: string | null }> {
  const d = await dhanRequest<Record<string, unknown>>('/ip/modifyIP', {
    method: 'PUT',
    body: { dhanClientId: await getClientId(), ip, ipFlag },
  });
  return { message: str(d.message), status: str(d.status) };
}

/** Does `egressIp` match a whitelisted address? Null egress = cannot say. */
export function isWhitelisted(ips: DhanStaticIps, egressIp: string | null): boolean | null {
  if (!egressIp) return null;
  return [ips.primaryIP, ips.secondaryIP].some((ip) => ip != null && ip.trim() === egressIp.trim());
}
