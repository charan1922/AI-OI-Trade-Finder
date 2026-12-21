/**
 * Wire contract between the main app and the REMOTE TradeFinder browser worker.
 *
 * WHY THE WORKER IS REMOTE — real historical CPU data (2026-08-24): this box
 * averaged ~2.5-4% CPU on trading days before the in-process browser relay
 * existed and ~37-65% sustained afterwards, with Fyers/Dhan polling unchanged.
 * Three in-place mitigations shipped (Chromium resource flags v1.55.5,
 * staggered tab reloads v1.55.6, OS `nice` v1.55.7) and none fixed it — a
 * latency probe after the last still caught a 13.4s stall on GET /api/health,
 * a handler that does no async work at all.
 *
 * LEAF MODULE ON PURPOSE: no imports whatsoever. `lib/env.ts` parses at import
 * and throws without credentials, so importing it here would make the DB-free
 * CI bench unrunnable. The secret is read from `process.env` by the route
 * handlers and passed IN, which also keeps every rule below a pure function —
 * same precedent as lib/tf-live/store.ts reading TF_LIVE_SESSION_KEY directly.
 */

/** Lowercase: Next.js normalizes incoming header names. */
export const WORKER_SECRET_HEADER = 'x-tf-worker-secret';

/** Longest gap in worker traffic still reported as healthy on /tf. Three times
 *  the worker's own 60s poll, so ONE missed poll does not raise a false alarm
 *  but two consecutive ones do. */
export const WORKER_LIVENESS_MS = 3 * 60_000;

/** TradeFinder's real paths are ~40 characters; anything near this ceiling is a
 *  bug or an attack, not data. */
const MAX_PATHNAME_LENGTH = 512;

/**
 * A constant-time compare is deliberately not used: the realistic threat here is
 * not a timing side channel on a long random secret, it is an UNSET secret
 * silently admitting everyone. So `expected` unset in PRODUCTION rejects every
 * request rather than opening `/api/tf/worker-config` — which serves the live
 * TradeFinder session cookie — to the internet. Non-production keeps working
 * unconfigured, exactly the concession `verifyWebhookSecret()` makes in
 * lib/telegram/bot.ts.
 */
export function verifyWorkerSecret(
  supplied: string | null,
  expected: string | undefined,
  isProduction: boolean,
): boolean {
  if (!expected) return !isProduction;
  if (!supplied) return false;
  return supplied === expected;
}

/**
 * True while the remote worker counts as alive — the replacement for the old
 * "is there a local Playwright Browser object" check behind
 * `isTfBrowserRunning()`.
 *
 * A FUTURE timestamp fails closed rather than reading as alive forever: a
 * clock-skewed or spoofed value must not be able to pin the /tf badge green.
 */
export function isWorkerAlive(lastSeenAtMs: number | null, nowMs: number): boolean {
  if (lastSeenAtMs == null || !Number.isFinite(lastSeenAtMs)) return false;
  const age = nowMs - lastSeenAtMs;
  return age >= 0 && age <= WORKER_LIVENESS_MS;
}

/** One thing the worker sends: either a TradeFinder response it observed, or a
 *  liveness ping when it saw nothing worth forwarding. */
export type TfIngestPayload =
  | { kind: 'heartbeat' }
  | { kind: 'session'; cookieHeader: string }
  | { kind: 'response'; pathname: string; status: number; ok: boolean; body: unknown };

/** Same ceiling the store enforces on a pasted cookie header. */
const MAX_COOKIE_HEADER_LENGTH = 8_000;

/**
 * Validate an ingest body before any of it reaches the store layer. Returns a
 * discriminated result rather than throwing, so the route answers 400 with a
 * reason instead of 500-ing on malformed input.
 *
 * `body` stays `unknown` on purpose — this app, not the worker, owns
 * TradeFinder's schema, so the payload passes through to the existing parsers
 * untouched.
 */
export function parseIngestPayload(raw: unknown): { payload: TfIngestPayload } | { error: string } {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'body must be a JSON object' };
  }
  const input = raw as Record<string, unknown>;

  if (input.heartbeat === true) return { payload: { kind: 'heartbeat' } };

  // The worker reporting the cookie jar AFTER TradeFinder's own page renewed
  // its token in-browser (see tfRenewalDue below). Shape only here — whether
  // the jar actually carries a login, belongs to the same account, and is
  // newer than the stored one is judged by the ingest route, which owns the
  // stored session. The value is a credential: never log it.
  if ('sessionCookies' in input) {
    const cookieHeader = input.sessionCookies;
    if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
      return { error: 'sessionCookies must be a non-empty string' };
    }
    if (cookieHeader.length > MAX_COOKIE_HEADER_LENGTH) {
      return { error: `sessionCookies exceeds ${MAX_COOKIE_HEADER_LENGTH} characters` };
    }
    return { payload: { kind: 'session', cookieHeader } };
  }

  const { pathname, status } = input;
  if (typeof pathname !== 'string' || pathname.length === 0) {
    return { error: 'pathname must be a non-empty string' };
  }
  if (pathname.length > MAX_PATHNAME_LENGTH) {
    return { error: `pathname exceeds ${MAX_PATHNAME_LENGTH} characters` };
  }
  if (typeof status !== 'number' || !Number.isFinite(status)) {
    return { error: 'status must be a finite number' };
  }
  // The worker already knows whether its fetch succeeded, but deriving it from
  // the status code when absent keeps a partial payload usable.
  const ok = typeof input.ok === 'boolean' ? input.ok : status >= 200 && status < 300;
  return { payload: { kind: 'response', pathname, status, ok, body: input.body } };
}

/**
 * How long the worker may be told to run without delivering ONE TradeFinder
 * capture before the main app restarts its Chromium. The worker reloads every
 * 90s, so this is three missed reloads plus launch time.
 *
 * Why this exists (2026-10-16): Chromium on the worker sat at ~97% CPU from the
 * 09:20 launch and delivered nothing — not a success, not a TOKEN_ERROR. The
 * worker process itself kept polling, so /tf showed a green "browser running"
 * badge all morning while the fail-closed selector made zero picks. Liveness of
 * the worker was never the same thing as the browser working.
 */
export const CAPTURE_STALL_MS = 5 * 60_000;

/** What the stall rule can conclude. `browser-stalled` restarts Chromium;
 *  `feeds-untracked` does not, because the browser is evidently working — it
 *  forwards TradeFinder traffic, just none of it a feed we keep (a renamed
 *  path, the market_pulse class of bug). Restarting would not help that one. */
export type CaptureStallVerdict = 'ok' | 'browser-stalled' | 'feeds-untracked';

/**
 * Pure rule behind the auto-restart. Every time is epoch ms; null = never.
 *
 * - `wantedSinceMs` — when the current run started (first poll that answered
 *   shouldRun=true after one that did not). Null means the worker is not
 *   supposed to be running, so nothing can be stalled.
 * - `lastCaptureAtMs` — last TRACKED feed response, success OR rejection. A
 *   rejection counts: the browser works, the cookie does not, and the existing
 *   rejection alarm already owns that case.
 * - `lastForwardAtMs` — last /api_be/ response of ANY kind.
 *
 * Measured from the later of "run started" and "last capture", so a restart
 * resets the clock on its own and cannot loop faster than once per window.
 */
export function captureStallVerdict(input: {
  nowMs: number;
  wantedSinceMs: number | null;
  lastCaptureAtMs: number | null;
  lastForwardAtMs: number | null;
}): CaptureStallVerdict {
  const { nowMs, wantedSinceMs, lastCaptureAtMs, lastForwardAtMs } = input;
  if (wantedSinceMs == null || !Number.isFinite(wantedSinceMs)) return 'ok';
  const since = Math.max(wantedSinceMs, lastCaptureAtMs ?? 0);
  // A future anchor (clock skew) is not evidence of a stall.
  if (nowMs - since <= CAPTURE_STALL_MS) return 'ok';
  const forwarding = lastForwardAtMs != null && nowMs - lastForwardAtMs <= CAPTURE_STALL_MS;
  return forwarding ? 'feeds-untracked' : 'browser-stalled';
}

/** Why Chromium is held CLOSED inside the capture window — see tfLoginHold(). */
export type TfLoginHold = 'login-expired' | 'logged-out';

/**
 * Whether the worker must keep Chromium CLOSED because the TradeFinder login
 * cannot work. Every time is epoch ms; null = unknown/never.
 *
 * Why (2026-10-16 and 2026-10-29): a signed-out TradeFinder page pegs the
 * worker host at ~97% CPU. On 10-29 it starved the worker so badly that a fresh
 * paste was never applied, and only a manual reboot recovered capture. A closed
 * browser cannot wedge, and an idle worker applies the next paste within one
 * poll — so the rule is: never run Chromium on a login that cannot work.
 *
 * - `logged-out`: the page was parked by the stall rule (`feeds-untracked` —
 *   traffic, but never market data) on cookie version `parkedCookieVersion`.
 *   It stays closed until a new paste changes `cookieVersion`.
 * - `login-expired`: the paste's own JWT `exp` has passed AND nothing has
 *   succeeded within CAPTURE_STALL_MS. The second half matters: TradeFinder's
 *   page revalidates its token in-browser, so a browser that is still capturing
 *   past the stored `exp` is working and must not be closed.
 */
export function tfLoginHold(input: {
  nowMs: number;
  loginExpiresAtMs: number | null;
  lastSuccessAtMs: number | null;
  parkedCookieVersion: string | null;
  cookieVersion: string | null;
}): TfLoginHold | null {
  const { nowMs, loginExpiresAtMs, lastSuccessAtMs, parkedCookieVersion, cookieVersion } = input;
  if (parkedCookieVersion != null && parkedCookieVersion === cookieVersion) return 'logged-out';
  if (loginExpiresAtMs == null || !Number.isFinite(loginExpiresAtMs) || nowMs < loginExpiresAtMs) return null;
  const capturing = lastSuccessAtMs != null && nowMs - lastSuccessAtMs <= CAPTURE_STALL_MS;
  return capturing ? null : 'login-expired';
}

/**
 * When a brief off-hours browser visit is due purely to renew the login.
 *
 * WHY: TradeFinder's login JWT lives 6 hours (lib/tf-live/parse-curl.ts), and
 * its own frontend renews it in-page — a SessionRenewal component checks every
 * minute and, once less than half the token's life remains, POSTs
 * /api_be/auth/revalidate and stores the fresh token in the
 * tradefinder_token/lt cookies (verified in tradefinder.in's public JS
 * bundles, 2026-12-21). That renewal already happens inside the worker's
 * Chromium during capture; it was simply thrown away when the context closed
 * at 15:30, so the stored paste was always expired by the next morning and
 * the operator had to paste a fresh cURL daily.
 *
 * The chain that removes the daily paste: before the stored token expires,
 * open the page briefly (the page renews itself), have the worker report the
 * renewed jar back, and store it. Each renewal mints a token good for another
 * ~6 hours, so a visit roughly every 3 hours keeps the login alive
 * indefinitely — the same thing leaving a TradeFinder tab open would do.
 *
 * Window: opens 2h45m before expiry (inside the frontend's half-life rule for
 * a 6h token, with margin for the worker's 60s poll and page load) and closes
 * 20 minutes before expiry — after that, opening Chromium risks the
 * signed-out-page wedge (2026-10-16/29) for a renewal that may no longer be
 * accepted, and the existing expiry alert + fresh paste is the honest path.
 * Unknown expiry is never due: without an exp there is nothing to schedule
 * against, and capture behaves exactly as before.
 */
export const TF_RENEWAL_WINDOW_START_MS = 2 * 3600_000 + 45 * 60_000;
export const TF_RENEWAL_WINDOW_END_MS = 20 * 60_000;

export function tfRenewalDue(input: { nowMs: number; loginExpiresAtMs: number | null }): boolean {
  const { nowMs, loginExpiresAtMs } = input;
  if (loginExpiresAtMs == null || !Number.isFinite(loginExpiresAtMs)) return false;
  const remainingMs = loginExpiresAtMs - nowMs;
  return remainingMs <= TF_RENEWAL_WINDOW_START_MS && remainingMs > TF_RENEWAL_WINDOW_END_MS;
}

/** A renewed 6h token cannot legitimately expire further out than this. */
export const TF_RENEWAL_MAX_AHEAD_MS = 12 * 3600_000;

/** Why a worker-reported login was NOT stored — one distinct reason each, so
 *  a renewal chain that never takes hold says why in the logs instead of
 *  every rejection reading the same. */
export type TfRenewalRejection =
  | 'no-paste'
  | 'no-login-cookie'
  | 'no-expiry'
  | 'already-expired'
  | 'expiry-too-far'
  | 'not-newer'
  | 'different-account'
  | 'account-unknown';

/**
 * Whether a cookie jar the worker reported (after TradeFinder's page renewed
 * its own token) may replace the stored paste. Pure: the caller decodes the
 * JWTs (lib/tf-live/parse-curl.ts) and passes the results in, which keeps this
 * module import-free.
 *
 * Accepts only a strict continuation of the stored login: a login cookie, an
 * expiry in the future but not absurdly far out, strictly later than the
 * stored one, and the same account.
 *
 * ACCOUNT RULE. Which claim names TradeFinder's JWT carries for the account
 * has never been recorded (only `exp`, `iat` and `expires_at` were inspected,
 * see parse-curl.ts), so a rule that REQUIRED an account claim could reject
 * every renewal and silently keep the daily paste. Therefore:
 *   - both carry an account → it must match (`different-account` otherwise);
 *   - neither carries one   → accepted on the other rules: the store write is
 *     conditional on the paste version the caller judged against, so a new
 *     paste can never be overwritten by a renewal of the login it replaced;
 *   - only one carries one  → `account-unknown`: an inconsistent jar is not
 *     a continuation of anything.
 */
export function judgeRenewedSession(input: {
  nowMs: number;
  hasStoredPaste: boolean;
  reportedHasLoginCookie: boolean;
  reportedExpiresAtMs: number | null;
  storedExpiresAtMs: number | null;
  reportedAccount: string | null;
  storedAccount: string | null;
}): { accept: true } | { accept: false; reason: TfRenewalRejection } {
  const { nowMs, reportedExpiresAtMs, storedExpiresAtMs, reportedAccount, storedAccount } = input;
  if (!input.hasStoredPaste) return { accept: false, reason: 'no-paste' };
  if (!input.reportedHasLoginCookie) return { accept: false, reason: 'no-login-cookie' };
  if (reportedExpiresAtMs == null || !Number.isFinite(reportedExpiresAtMs)) return { accept: false, reason: 'no-expiry' };
  if (reportedExpiresAtMs <= nowMs) return { accept: false, reason: 'already-expired' };
  if (reportedExpiresAtMs >= nowMs + TF_RENEWAL_MAX_AHEAD_MS) return { accept: false, reason: 'expiry-too-far' };
  if (storedExpiresAtMs != null && reportedExpiresAtMs <= storedExpiresAtMs) return { accept: false, reason: 'not-newer' };
  if (reportedAccount != null && storedAccount != null) {
    return reportedAccount === storedAccount ? { accept: true } : { accept: false, reason: 'different-account' };
  }
  if (reportedAccount == null && storedAccount == null) return { accept: true };
  return { accept: false, reason: 'account-unknown' };
}
