/**
 * The one HTTP path to api.dhan.co. Every library call goes through here so the
 * rules live in a single place:
 *   - calls are serialized and spaced (Dhan order API: 10/s; we stay well under),
 *   - every request has a deadline,
 *   - GETs retry once on a transient failure or an expired token; mutating
 *     requests are NEVER retried (a lost POST response is ambiguous — the
 *     caller recovers by correlationId),
 *   - failures surface as DhanApiError (Dhan said no) or DhanPreflightError
 *     (nothing was sent).
 */

import { getAccessToken, getClientId, invalidateToken } from './auth';
import { DhanApiError, DhanPreflightError, TRANSIENT_STATUS } from './errors';

const TAG = '[DhanTrade]';
export const BASE_URL = 'https://api.dhan.co/v2';
const REQUEST_TIMEOUT_MS = 15_000;

let minIntervalMs = 300;
/** Test hook: shrink the call spacing. Not for production use. */
export function setMinIntervalMs(ms: number): void {
  minIntervalMs = ms;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const g = globalThis as unknown as { __dhanTradeGate?: { tail: Promise<unknown>; lastAt: number } };
g.__dhanTradeGate ??= { tail: Promise.resolve(), lastAt: 0 };
const gate = g.__dhanTradeGate;

function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = gate.tail.then(async (): Promise<T> => {
    const wait = gate.lastAt + minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    gate.lastAt = Date.now();
    return task();
  });
  gate.tail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export interface DhanRequestInit {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
}

function toApiError(method: string, pathname: string, status: number, text: string, data: Record<string, unknown>): DhanApiError {
  const remarks = data.remarks && typeof data.remarks === 'object' ? (data.remarks as Record<string, unknown>) : {};
  const codeValue = data.errorCode ?? data.internalErrorCode ?? remarks.error_code ?? remarks.errorCode;
  const code = codeValue == null || codeValue === '' ? null : String(codeValue);
  const detail = String(
    data.errorMessage ?? data.internalErrorMessage ?? remarks.error_message ?? remarks.errorMessage ?? text.slice(0, 200)
  );
  return new DhanApiError(`${TAG} ${method} ${pathname} → ${status}${code ? ` (${code})` : ''}: ${detail}`, status, code, pathname);
}

/**
 * Did Dhan refuse our TOKEN (as opposed to the request)? Dhan reports a dead
 * token as HTTP 400 with DH-906 "Invalid Token" (seen live 2026-12-10, after a
 * newer token was minted elsewhere), not only as 401 / DH-901 — and DH-906 is
 * also its generic order-error code, so that code alone proves nothing.
 */
export function isDeadTokenResponse(status: number, code: string | null, message: string): boolean {
  if (status === 401 || code === 'DH-901') return true;
  return status >= 400 && status < 500 && /invalid[\s_-]*token|token[^.]{0,20}(expired|invalid)|expired[^.]{0,20}token/i.test(message);
}

/** Authenticated call. Returns the parsed JSON body (an object, or an array for list endpoints). */
export async function dhanRequest<T = unknown>(pathname: string, init: DhanRequestInit): Promise<T> {
  let token: string;
  let clientId: string;
  try {
    token = await getAccessToken();
    clientId = await getClientId();
  } catch (err) {
    if (err instanceof DhanPreflightError) throw err;
    throw new DhanPreflightError(`${TAG} credentials unavailable before request: ${(err as Error).message}`);
  }

  const send = async (): Promise<{ res: Response; text: string }> => {
    const res = await serial(() =>
      fetch(`${BASE_URL}${pathname}`, {
        method: init.method,
        headers: {
          'access-token': token,
          'client-id': clientId,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    );
    return { res, text: await res.text() };
  };

  const isGet = init.method === 'GET';
  let out: { res: Response; text: string };
  try {
    out = await send();
  } catch (err) {
    if (!isGet) throw err; // ambiguous for a mutation: the caller decides
    console.warn(`${TAG} GET ${pathname} network failure, retrying once: ${(err as Error).message}`);
    await sleep(1000);
    out = await send();
  }

  if (isGet && TRANSIENT_STATUS.has(out.res.status)) {
    console.warn(`${TAG} GET ${pathname} → ${out.res.status}, retrying once`);
    await sleep(1000);
    out = await send();
  }

  const parse = (o: { text: string }): unknown => {
    try {
      return o.text ? JSON.parse(o.text) : {};
    } catch {
      return { raw: o.text.slice(0, 300) };
    }
  };
  const failure = (o: { res: Response; text: string }, body: unknown): DhanApiError =>
    toApiError(init.method, pathname, o.res.status, o.text, (body ?? {}) as Record<string, unknown>);

  let data = parse(out);
  if (out.res.ok) return data as T;

  let err = failure(out, data);
  if (isDeadTokenResponse(out.res.status, err.code, err.message)) {
    // Forget the dead token (a newer one minted by another process is kept).
    await invalidateToken(token);
    if (isGet) {
      // Reads are safe to repeat: take a fresh token and ask once more.
      console.warn(`${TAG} GET ${pathname} → token rejected, refreshing and retrying once`);
      try {
        token = await getAccessToken();
        clientId = await getClientId();
      } catch (refreshErr) {
        throw new DhanPreflightError(`${TAG} token rejected and refresh failed: ${(refreshErr as Error).message}`);
      }
      out = await send();
      data = parse(out);
      if (out.res.ok) return data as T;
      err = failure(out, data);
      if (isDeadTokenResponse(out.res.status, err.code, err.message)) await invalidateToken(token);
    }
    // A mutation is NEVER retried here: the caller re-checks by correlationId. The
    // next call (any kind) mints a fresh token.
  }
  throw err;
}
