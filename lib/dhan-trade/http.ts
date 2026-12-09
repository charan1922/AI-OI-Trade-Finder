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

import { clearAccessToken, getAccessToken, getClientId } from './auth';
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

  let data: unknown = {};
  try {
    data = out.text ? JSON.parse(out.text) : {};
  } catch {
    data = { raw: out.text.slice(0, 300) };
  }

  if (!out.res.ok) {
    const err = toApiError(init.method, pathname, out.res.status, out.text, (data ?? {}) as Record<string, unknown>);
    // An expired/invalid token: drop it so the next call re-mints one.
    if (out.res.status === 401 || err.code === 'DH-901') clearAccessToken();
    throw err;
  }
  return data as T;
}
