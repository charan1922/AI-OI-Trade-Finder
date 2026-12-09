/**
 * ₹0 Dhan order-pipeline smoke test for the /auto-trade console. Resolves the
 * contract's Dhan securityId from master_contracts and its LTP from the app's
 * quote feed (the dhan-trade library has neither), then hands both to the
 * library's runOrderSmoke(). Before the order it also reads the token and the
 * whitelisted static IPs, so a failure says WHICH of the prerequisites is off.
 */

import { prisma } from '@/lib/db';
import { getProfile, getStaticIps, runOrderSmoke, tokenStatus } from '@/lib/dhan-trade';
import { fetchOptionQuotesWithHealth } from '../quotes';

export interface DhanSmokeContract {
  symbol: string;
  optionType: 'CE' | 'PE';
  strike: number;
  expiryDate: string;
  lotSize: number;
}

export async function runDhanOrderSmoke(contract: DhanSmokeContract): Promise<{ ok: boolean; steps: string[] }> {
  const steps: string[] = [];

  try {
    await getProfile();
    const t = tokenStatus();
    steps.push(`token OK${t.expiresAt ? `, expires ${new Date(t.expiresAt).toISOString()}` : ''}`);
  } catch (err) {
    steps.push(`TOKEN/PROFILE FAILED: ${(err as Error).message}`);
    return { ok: false, steps };
  }

  try {
    const ips = await getStaticIps();
    steps.push(
      `static IP at Dhan: primary ${ips.primaryIP ?? '— not set'}, secondary ${ips.secondaryIP ?? '— not set'}` +
        ' (orders only work from one of these addresses)'
    );
  } catch (err) {
    steps.push(`static-IP read failed (not fatal): ${(err as Error).message}`);
  }

  const rows = (await prisma.$queryRawUnsafe(
    `SELECT securityId FROM master_contracts
      WHERE underlying = ? AND instrument = 'OPTSTK' AND segment = 'NSE_FNO' AND optionType = ?
        AND strikePrice = ? AND substr(expiryDate, 1, 10) = ?
      ORDER BY syncDate DESC LIMIT 1`,
    contract.symbol,
    contract.optionType,
    contract.strike,
    contract.expiryDate
  )) as { securityId: unknown }[];
  const securityId = rows[0]?.securityId == null ? null : String(rows[0].securityId);
  if (!securityId) {
    steps.push(`ABORT: no master_contracts OPTSTK row for ${contract.symbol} ${contract.strike}${contract.optionType} ${contract.expiryDate}`);
    return { ok: false, steps };
  }

  const quote = await fetchOptionQuotesWithHealth([securityId]);
  const ltp = quote.quotes.get(securityId)?.ltp ?? null;

  const result = await runOrderSmoke({ securityId, quantity: contract.lotSize, ltp });
  return { ok: result.ok, steps: [...steps, ...result.steps] };
}
