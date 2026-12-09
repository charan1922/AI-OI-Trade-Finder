/**
 * Dhan access tokens. The implementation moved to the standalone trading
 * library (lib/dhan-trade/auth.ts) so there is ONE token chain and ONE cache
 * file (data/.dhan-token.json) for data calls and order calls alike — two
 * independent minters would trip Dhan's one-token-per-2-minutes limit.
 * These names are kept for the existing lib/dhan/* data-path callers.
 */

import {
  clearAccessToken,
  getAccessToken,
  hasCredentials,
  tokenStatus,
} from '@/lib/dhan-trade';

export const getDhanAccessToken = getAccessToken;
export const clearCachedToken = clearAccessToken;
export const hasDhanAuth = hasCredentials;

/** Current token status for the health indicator (never exposes the token). */
export function getDhanTokenStatus(): { cached: boolean; expiresAt: number | null } {
  const { cached, expiresAt } = tokenStatus();
  return { cached, expiresAt };
}
