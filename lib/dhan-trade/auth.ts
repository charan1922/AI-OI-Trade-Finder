/**
 * Dhan access-token management. One token chain for the whole process:
 *
 *   1. in-memory cache (globalThis — survives HMR)   2. disk cache (survives restarts)
 *   3. RenewToken on a still-valid token              4. TOTP generation (headless)
 *   5. static DHAN_ACCESS_TOKEN
 *
 * Dhan allows one token generation per ~2 minutes, so concurrent callers share
 * one in-flight promise. Tokens last 24h; we refresh 1h before expiry.
 *
 * Endpoints (docs.dhanhq.co, checked 2026-12-09):
 *   POST https://auth.dhan.co/app/generateAccessToken?dhanClientId&pin&totp
 *   GET  https://api.dhan.co/v2/RenewToken      headers: access-token, dhanClientId
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { TOTP } from 'otpauth';
import { jwtExpiryMs, readCredentials, resolveClientId } from './credentials';
import { DhanPreflightError } from './errors';
import type { DhanTokenInfo } from './types';

const TAG = '[DhanTrade:auth]';
const REFRESH_BUFFER_MS = 60 * 60 * 1000;
const DEFAULT_LIFETIME_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

/** Same slot the legacy lib/dhan/auth.ts used, so both resolve to one cache. */
const cacheFile = (): string => process.env.DHAN_TOKEN_CACHE_FILE ?? path.join(process.cwd(), 'data', '.dhan-token.json');

const g = globalThis as unknown as {
  __dhanToken?: string | null;
  __dhanExpiry?: number;
  __dhanPromise?: Promise<string> | null;
  __dhanMintFailedAt?: number;
  __dhanRejected?: Set<string>;
};

/** Only ONE Dhan token is valid at a time: minting a new one kills the previous
 *  (verified live 2026-12-10). Tokens Dhan has refused are remembered here so no
 *  path (disk cache, static env token) ever re-adopts one. */
const rejected = (): Set<string> => (g.__dhanRejected ??= new Set<string>());

/** After a FAILED mint, wait one TOTP period before the next attempt — a retry
 *  inside the same 30s window would send the same one-time code again. A
 *  SUCCESSFUL mint never blocks a re-mint: if Dhan refuses one, it says so, and
 *  a local guess must never hold back a token an exit needs. */
const TOTP_PERIOD_MS = 30_000;

const cached = (): DhanTokenInfo | null => (g.__dhanToken ? { token: g.__dhanToken, expiresAt: g.__dhanExpiry ?? 0 } : null);
const fresh = (t: DhanTokenInfo | null): t is DhanTokenInfo => !!t && Date.now() < t.expiresAt - REFRESH_BUFFER_MS;

/** Memory is updated synchronously; the disk copy is written atomically (temp
 *  file + rename) so another process never reads a half-written token file. */
let pendingWrite: Promise<void> = Promise.resolve();
function store(info: DhanTokenInfo): void {
  g.__dhanToken = info.token;
  g.__dhanExpiry = info.expiresAt;
  const file = cacheFile();
  const tmp = `${file}.${process.pid}.tmp`;
  pendingWrite = pendingWrite
    .then(async () => {
      await fs.writeFile(tmp, JSON.stringify(info));
      await fs.rename(tmp, file);
    })
    .catch(() => fs.unlink(tmp).catch(() => {}));
}

/** Resolves once the latest token has been persisted (tests, shutdown). */
export function flushTokenCache(): Promise<void> {
  return pendingWrite;
}

async function loadFromDisk(): Promise<void> {
  if (g.__dhanToken) return;
  try {
    const { token, expiresAt } = JSON.parse(await fs.readFile(cacheFile(), 'utf8')) as DhanTokenInfo;
    if (token && !rejected().has(token) && expiresAt > Date.now() + REFRESH_BUFFER_MS) {
      g.__dhanToken = token;
      g.__dhanExpiry = expiresAt;
    }
  } catch {
    /* no usable disk cache */
  }
}

async function postJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  return body;
}

/** Turn a token response into a cache entry. Prefers the JWT's own exp over `expiryTime`. */
export function tokenInfoFromResponse(body: Record<string, unknown>): DhanTokenInfo | null {
  const token = typeof body.accessToken === 'string' ? body.accessToken : null;
  if (!token) return null;
  let expiresAt = jwtExpiryMs(token);
  if (expiresAt == null && typeof body.expiryTime === 'string') {
    const t = Date.parse(body.expiryTime);
    if (Number.isFinite(t)) expiresAt = t;
  }
  return { token, expiresAt: expiresAt ?? Date.now() + DEFAULT_LIFETIME_MS };
}

async function generateViaTotp(clientId: string, pin: string, secret: string): Promise<DhanTokenInfo> {
  const totp = new TOTP({ secret, digits: 6, period: TOTP_PERIOD_MS / 1000, algorithm: 'SHA1' }).generate();
  const url =
    `https://auth.dhan.co/app/generateAccessToken?dhanClientId=${encodeURIComponent(clientId)}` +
    `&pin=${encodeURIComponent(pin)}&totp=${totp}`;
  const info = tokenInfoFromResponse(await postJson(url, { method: 'POST', headers: { Accept: 'application/json' } }));
  if (!info) throw new Error('no accessToken in response');
  return info;
}

async function renew(current: string, clientId: string): Promise<DhanTokenInfo | null> {
  try {
    const body = await postJson('https://api.dhan.co/v2/RenewToken', {
      method: 'GET',
      headers: { 'access-token': current, dhanClientId: clientId, Accept: 'application/json' },
    });
    return tokenInfoFromResponse(body);
  } catch {
    return null; // expired or refused: fall through to generation
  }
}

/** A valid access token, minting one only when needed. Throws DhanPreflightError if none can be had. */
export async function getAccessToken(): Promise<string> {
  const hit = cached();
  if (fresh(hit)) return hit.token;
  if (g.__dhanPromise) return g.__dhanPromise;

  g.__dhanPromise = (async (): Promise<string> => {
    try {
      await loadFromDisk();
      if (fresh(cached())) return cached()!.token;

      const creds = readCredentials();
      const current = cached();
      const clientId = resolveClientId(creds, current?.token ?? creds.staticToken);

      if (current && clientId) {
        const renewed = await renew(current.token, clientId);
        if (renewed) {
          store(renewed);
          return renewed.token;
        }
      }

      const staticUsable = !!creds.staticToken && !rejected().has(creds.staticToken);
      let mintProblem: string | null = null;
      if (clientId && creds.pin && creds.totpSecret) {
        const sinceFail = Date.now() - (g.__dhanMintFailedAt ?? 0);
        if (sinceFail < TOTP_PERIOD_MS) {
          mintProblem = `the last token generation failed ${Math.round(sinceFail / 1000)}s ago; next attempt after the 30s TOTP window`;
        } else {
          try {
            const info = await generateViaTotp(clientId, creds.pin, creds.totpSecret);
            g.__dhanMintFailedAt = 0;
            store(info);
            console.log(`${TAG} token generated, expires ${new Date(info.expiresAt).toISOString()}`);
            return info.token;
          } catch (err) {
            g.__dhanMintFailedAt = Date.now();
            mintProblem = `TOTP token generation failed: ${(err as Error).message}`;
          }
        }
        if (!staticUsable) throw new DhanPreflightError(`${TAG} ${mintProblem}`);
        console.warn(`${TAG} ${mintProblem}; trying static token`);
      }

      if (creds.staticToken && !staticUsable) {
        throw new DhanPreflightError(`${TAG} static DHAN_ACCESS_TOKEN was rejected by Dhan; set TOTP credentials or paste a new token`);
      }
      if (creds.staticToken) {
        const exp = jwtExpiryMs(creds.staticToken);
        if (exp != null && exp <= Date.now()) {
          throw new DhanPreflightError(`${TAG} static DHAN_ACCESS_TOKEN has expired (${new Date(exp).toISOString()})`);
        }
        store({ token: creds.staticToken, expiresAt: exp ?? Date.now() + DEFAULT_LIFETIME_MS });
        return creds.staticToken;
      }
      throw new DhanPreflightError(
        `${TAG} no Dhan credentials: set DHAN_CLIENT_ID + DHAN_PIN + DHAN_TOTP_SECRET, or DHAN_ACCESS_TOKEN`
      );
    } finally {
      g.__dhanPromise = null;
    }
  })();
  return g.__dhanPromise;
}

/** The client id every request must carry; resolved from env or the token's own claim. */
export async function getClientId(): Promise<string> {
  const token = await getAccessToken();
  const id = resolveClientId(readCredentials(), token);
  if (!id) throw new DhanPreflightError(`${TAG} DHAN_CLIENT_ID is not set and the token carries no dhanClientId claim`);
  return id;
}

/** Drop the cached token (memory + disk). */
export function clearAccessToken(): void {
  g.__dhanToken = null;
  g.__dhanExpiry = 0;
  fs.unlink(cacheFile()).catch(() => {});
}

/**
 * Dhan refused `used` as dead/invalid. Forget it — but ONLY if it is still the
 * token we hold, so a newer token (minted meanwhile by another process sharing
 * the disk cache) is never thrown away. Awaited, so the next getAccessToken()
 * cannot re-read the dead token from disk.
 */
export async function invalidateToken(used: string): Promise<void> {
  rejected().add(used);
  if (g.__dhanToken === used) {
    g.__dhanToken = null;
    g.__dhanExpiry = 0;
  }
  try {
    const onDisk = (JSON.parse(await fs.readFile(cacheFile(), 'utf8')) as DhanTokenInfo).token;
    if (onDisk === used) await fs.unlink(cacheFile());
  } catch {
    /* no disk cache */
  }
}

/** Install a token obtained elsewhere (e.g. the consent flow). */
export function setAccessToken(info: DhanTokenInfo): void {
  store(info);
}

/** True when some credential route exists. Never touches the network. */
export function hasCredentials(): boolean {
  const c = readCredentials();
  return !!((c.clientId && c.pin && c.totpSecret) || c.staticToken || cached());
}

/** Passive status for health UIs. Never mints and never exposes the token. */
export function tokenStatus(): { cached: boolean; expiresAt: number | null; credentialsConfigured: boolean } {
  const t = cached();
  return { cached: !!t, expiresAt: t ? t.expiresAt : null, credentialsConfigured: hasCredentials() };
}
