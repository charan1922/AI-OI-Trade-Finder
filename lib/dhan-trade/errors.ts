/**
 * Errors raised by the Dhan trading library. Every failure that leaves the
 * library is one of these, so callers can tell "never reached Dhan" (safe to
 * retry) from "Dhan answered no" from "we cannot prove what happened".
 */

/** Nothing was sent: credentials missing, token unobtainable. Always safe to retry. */
export class DhanPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DhanPreflightError';
  }
}

/** Dhan answered with a non-2xx status. */
export class DhanApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Dhan's errorCode (DH-9xx for trading APIs, 8xx for data APIs), when present. */
    readonly code: string | null,
    readonly path: string
  ) {
    super(message);
    this.name = 'DhanApiError';
  }
}

/** Statuses that may mean "Dhan did get the request" — never blind-retry a POST on these. */
export const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** DH-904 rate limit, DH-908 internal, DH-909 network (trading); 800/805 (data). */
export const AMBIGUOUS_CODES = new Set(['DH-904', 'DH-908', 'DH-909', '800', '805']);

/**
 * True when a failed ORDER PLACEMENT cannot prove the order was not accepted:
 * a network error / timeout (no DhanApiError at all) or a transient status /
 * code. The caller must recover by correlationId before submitting anything new.
 * A preflight error is never ambiguous — nothing left the machine.
 */
export function isAmbiguousPlacement(err: unknown): boolean {
  if (err instanceof DhanPreflightError) return false;
  if (!(err instanceof DhanApiError)) return true;
  return TRANSIENT_STATUS.has(err.status) || (err.code != null && AMBIGUOUS_CODES.has(err.code));
}

/**
 * Best-effort hint that a rejection is the static-IP whitelist. Dhan's docs name
 * no dedicated error code for it (checked 2026-12-09), so this only matches the
 * wording — it is used to ADD a hint to a message, never to change behaviour.
 */
export function looksLikeStaticIpRejection(err: unknown): boolean {
  return err instanceof DhanApiError && err.status >= 400 && err.status < 500 && /\bip\b|whitelist/i.test(err.message);
}
