/**
 * Dhan "API key & secret" login (browser consent) — the alternative to TOTP when
 * the account has no authenticator set up. It needs a human at a browser, so it
 * cannot run headless; nothing in the app calls it automatically.
 *
 *   1. generateConsent()   POST https://auth.dhan.co/app/generate-consent?client_id=…
 *                          headers app_id, app_secret → { consentAppId }   (25/day)
 *   2. open consentLoginUrl(consentAppId) in a browser, log in; Dhan redirects to
 *      the app's registered redirect URL with ?tokenId=…
 *   3. consumeConsent(tokenId)   POST https://auth.dhan.co/app/consumeApp-consent?tokenId=…
 *                          → { accessToken, expiryTime, … }  (24h), installed in the token cache
 *
 * The key/secret themselves are valid 12 months. Read from API_KEY / API_SECRET
 * (or DHAN_API_KEY / DHAN_API_SECRET).
 */

import { setAccessToken, tokenInfoFromResponse } from './auth';
import { readCredentials, resolveClientId } from './credentials';
import { DhanPreflightError } from './errors';

const AUTH_BASE = 'https://auth.dhan.co';
const TIMEOUT_MS = 15_000;

function appHeaders(): { app_id: string; app_secret: string } {
  const c = readCredentials();
  if (!c.apiKey || !c.apiSecret) throw new DhanPreflightError('[DhanTrade:consent] API_KEY / API_SECRET are not set');
  return { app_id: c.apiKey, app_secret: c.apiSecret };
}

async function authPost(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...appHeaders(), Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`[DhanTrade:consent] HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

export async function generateConsent(): Promise<{ consentAppId: string }> {
  const clientId = resolveClientId(readCredentials());
  if (!clientId) throw new DhanPreflightError('[DhanTrade:consent] DHAN_CLIENT_ID is required to start the consent flow');
  const body = await authPost(`${AUTH_BASE}/app/generate-consent?client_id=${encodeURIComponent(clientId)}`);
  const consentAppId = body.consentAppId == null ? '' : String(body.consentAppId);
  if (!consentAppId) throw new Error('[DhanTrade:consent] response had no consentAppId');
  return { consentAppId };
}

export const consentLoginUrl = (consentAppId: string): string =>
  `${AUTH_BASE}/login/consentApp-login?consentAppId=${encodeURIComponent(consentAppId)}`;

/** Exchange the tokenId from the redirect for an access token and install it as THE token. */
export async function consumeConsent(tokenId: string): Promise<{ expiresAt: number }> {
  const body = await authPost(`${AUTH_BASE}/app/consumeApp-consent?tokenId=${encodeURIComponent(tokenId)}`);
  const info = tokenInfoFromResponse(body);
  if (!info) throw new Error('[DhanTrade:consent] response had no accessToken');
  setAccessToken(info);
  return { expiresAt: info.expiresAt };
}
