import {
  CAPTURE_STALL_MS,
  WORKER_LIVENESS_MS,
  captureStallVerdict,
  WORKER_SECRET_HEADER,
  isWorkerAlive,
  judgeRenewedSession,
  parseIngestPayload,
  tfLoginHold,
  tfRenewalDue,
  verifyWorkerSecret,
} from '@/lib/tf-live/worker-protocol';
import {
  forceStartTfBrowser,
  loginParkedFor,
  noteWorkerForward,
  parkUntilFreshLogin,
  recentUntrackedPaths,
  restartTfBrowser,
  shouldAlertLoginHold,
  shouldAlertUntracked,
} from '@/lib/tf-live/browser';

let failures = 0;

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function main(): void {
  // ── Secret verification must FAIL CLOSED: this guards the endpoint that
  //    serves the live TradeFinder session cookie. ──
  check('header name is lowercase (Next normalizes incoming headers)', WORKER_SECRET_HEADER === 'x-tf-worker-secret');
  check('matching secret is accepted', verifyWorkerSecret('s3cret', 's3cret', true));
  check('wrong secret is rejected', !verifyWorkerSecret('nope', 's3cret', true));
  check('null supplied secret is rejected', !verifyWorkerSecret(null, 's3cret', true));
  check('empty supplied secret is rejected', !verifyWorkerSecret('', 's3cret', true));
  check('unset secret in PRODUCTION rejects everything', !verifyWorkerSecret('anything', undefined, true));
  check('unset secret in production rejects null too', !verifyWorkerSecret(null, undefined, true));
  check('empty-string secret is treated as unset, not a valid password', !verifyWorkerSecret('', '', true));
  // Local dev with no secret stays usable — the same concession
  // verifyWebhookSecret() makes in lib/telegram/bot.ts.
  check('unset secret in DEV allows the local worker', verifyWorkerSecret('anything', undefined, false));

  // ── Liveness replaces "is there a local browser object". ──
  const now = 1_700_000_000_000;
  check('never-seen worker is not alive', !isWorkerAlive(null, now));
  check('just-seen worker is alive', isWorkerAlive(now - 1_000, now));
  check('one missed 60s poll does not false-alarm', isWorkerAlive(now - 90_000, now));
  check('liveness window is 3 minutes', WORKER_LIVENESS_MS === 180_000);
  check('stale beyond the window is not alive', !isWorkerAlive(now - WORKER_LIVENESS_MS - 1, now));
  check('exactly at the boundary is still alive', isWorkerAlive(now - WORKER_LIVENESS_MS, now));
  check('a future timestamp is not trusted', !isWorkerAlive(now + 60_000, now));
  check('non-finite last-seen fails closed', !isWorkerAlive(Number.NaN, now));

  // ── Ingest body validation: garbage must not reach the store layer. ──
  const heartbeat = parseIngestPayload({ heartbeat: true });
  check('heartbeat parses', 'payload' in heartbeat && heartbeat.payload.kind === 'heartbeat');

  const response = parseIngestPayload({
    pathname: '/api_be/data/order/all_sector',
    status: 200,
    ok: true,
    body: { status: 'SUCCESS' },
  });
  check(
    'well-formed response keeps its fields',
    'payload' in response &&
      response.payload.kind === 'response' &&
      response.payload.pathname === '/api_be/data/order/all_sector' &&
      response.payload.status === 200 &&
      response.payload.ok === true,
  );

  check('null body is rejected', 'error' in parseIngestPayload(null));
  check('a bare string is rejected', 'error' in parseIngestPayload('all_sector'));
  check('an array is rejected', 'error' in parseIngestPayload([{ pathname: '/api_be/x' }]));
  check('missing pathname is rejected', 'error' in parseIngestPayload({ status: 200, ok: true, body: {} }));
  check(
    'non-string pathname is rejected',
    'error' in parseIngestPayload({ pathname: 42, status: 200, ok: true, body: {} }),
  );
  check(
    'non-numeric status is rejected',
    'error' in parseIngestPayload({ pathname: '/api_be/x', status: 'ok', ok: true, body: {} }),
  );
  check(
    'an over-long pathname is rejected',
    'error' in parseIngestPayload({ pathname: `/api_be/${'x'.repeat(4_000)}`, status: 200, ok: true, body: {} }),
  );
  check(
    'ok is derived from status when omitted',
    (() => {
      const parsed = parseIngestPayload({ pathname: '/api_be/x', status: 503, body: {} });
      return 'payload' in parsed && parsed.payload.kind === 'response' && parsed.payload.ok === false;
    })(),
  );

  // ── Capture-stall self-heal (2026-10-16: Chromium wedged at ~97% CPU, zero
  //    captures, zero errors, green badge all morning). ──
  const stall = (wantedSinceMs: number | null, lastCaptureAtMs: number | null, lastForwardAtMs: number | null) =>
    captureStallVerdict({ nowMs: now, wantedSinceMs, lastCaptureAtMs, lastForwardAtMs });
  const past = now - CAPTURE_STALL_MS - 1;
  check('stall window is 5 minutes (three missed 90s reloads + launch)', CAPTURE_STALL_MS === 300_000);
  check('worker not meant to run → never stalled', stall(null, null, null) === 'ok');
  check('fresh run gets the full window before any restart', stall(now - CAPTURE_STALL_MS, null, null) === 'ok');
  check('the 2026-10-16 case: running, nothing delivered → browser-stalled', stall(past, null, null) === 'browser-stalled');
  check('a recent capture keeps an old run healthy', stall(past, now - 60_000, now - 60_000) === 'ok');
  check('captures that stopped → browser-stalled', stall(past - 600_000, past, past) === 'browser-stalled');
  check(
    'forwarding traffic but no tracked feed → feeds-untracked (restart would not help)',
    stall(past, null, now - 30_000) === 'feeds-untracked',
  );
  check('a future run start (clock skew) is not a stall', stall(now + 60_000, null, null) === 'ok');
}


// ── 2026-10-21: logged-out page = background calls only. Record them; alert at most hourly. ──
function untrackedChecks(): void {
  for (const p of ['/api_be/servertime', '/api_be/banners/active', '/api_be/servertime']) noteWorkerForward(false, p);
  const seen = recentUntrackedPaths();
  check('untracked: newest first, deduplicated', seen[0]?.path === '/api_be/servertime' && seen[1]?.path === '/api_be/banners/active' && seen.length === 2);
  check('untracked: repeat paths are counted', seen[0]?.count === 2 && seen[1]?.count === 1);
  for (let i = 0; i < 20; i++) noteWorkerForward(false, '/api_be/x' + i);
  check('untracked: list is capped at 12', recentUntrackedPaths().length === 12);
  check('untracked: a tracked delivery is not recorded as untracked', (noteWorkerForward(true, '/api_be/data/market_pulse'), !recentUntrackedPaths().some((p) => p.path.endsWith('market_pulse'))));
  const t0 = Date.UTC(2026, 9, 21, 9, 0);
  check('alert: fires the first time', shouldAlertUntracked(t0) === true);
  check('alert: silent within the hour', shouldAlertUntracked(t0 + 30 * 60_000) === false);
  check('alert: fires again after an hour', shouldAlertUntracked(t0 + 61 * 60_000) === true);
  noteWorkerForward(true, '/api_be/data/sector_scope');
  check('alert: a good capture re-arms it immediately', shouldAlertUntracked(t0 + 62 * 60_000) === true);
}

/** Chromium must never run on a login that cannot work (2026-10-16, 2026-10-29:
 *  a signed-out page pegged the worker host and a fresh paste was never applied). */
async function loginHoldChecks(): Promise<void> {
  const now = Date.UTC(2026, 9, 29, 3, 50);
  const hold = (over: Partial<Parameters<typeof tfLoginHold>[0]>) =>
    tfLoginHold({ nowMs: now, loginExpiresAtMs: null, lastSuccessAtMs: null, parkedCookieVersion: null, cookieVersion: 'v1', ...over });
  check('hold: unknown expiry, nothing parked → run', hold({}) === null);
  check('hold: login still valid → run', hold({ loginExpiresAtMs: now + 60_000 }) === null);
  check(
    "hold: the 2026-10-29 morning — yesterday's login, nothing captured today → login-expired",
    hold({ loginExpiresAtMs: now - 18 * 3600_000, lastSuccessAtMs: now - 18 * 3600_000 }) === 'login-expired'
  );
  check('hold: expired at exactly now → login-expired', hold({ loginExpiresAtMs: now }) === 'login-expired');
  check(
    'hold: past exp but STILL capturing (page revalidated its token) → keep running',
    hold({ loginExpiresAtMs: now - 3600_000, lastSuccessAtMs: now - 60_000 }) === null
  );
  check(
    'hold: past exp and captures stopped over 5 min ago → login-expired',
    hold({ loginExpiresAtMs: now - 3600_000, lastSuccessAtMs: now - CAPTURE_STALL_MS - 1 }) === 'login-expired'
  );
  check('hold: parked on THIS paste → logged-out', hold({ parkedCookieVersion: 'v1', loginExpiresAtMs: now + 3600_000 }) === 'logged-out');
  check('hold: a NEW paste lifts the park', hold({ parkedCookieVersion: 'v1', cookieVersion: 'v2', loginExpiresAtMs: now + 3600_000 }) === null);
  check('hold: nothing pasted never matches a park', hold({ parkedCookieVersion: 'v1', cookieVersion: null }) === null);
  check('hold: non-finite expiry is unknown, not expired', hold({ loginExpiresAtMs: Number.NaN }) === null);

  parkUntilFreshLogin('v1');
  check('park: records the paste it parked on', loginParkedFor() === 'v1');
  await restartTfBrowser();
  check('park: /tf Restart lifts it (operator asked to retry)', loginParkedFor() === null);
  parkUntilFreshLogin('v1');
  await forceStartTfBrowser();
  check('park: Start / a cookie save lifts it', loginParkedFor() === null);

  check('login alert: fires once per key', shouldAlertLoginHold('login-expired|v1|2026-10-29') === true);
  check('login alert: silent on the next poll', shouldAlertLoginHold('login-expired|v1|2026-10-29') === false);
  check('login alert: an unanswered expiry is announced again the next day', shouldAlertLoginHold('login-expired|v1|2026-10-30') === true);
}

function renewalChecks(): void {
  const now = Date.UTC(2026, 11, 21, 12, 0);
  const due = (remainingMs: number | null) =>
    tfRenewalDue({ nowMs: now, loginExpiresAtMs: remainingMs == null ? null : now + remainingMs });
  check('renewal: unknown expiry is never due', due(null) === false);
  check('renewal: fresh 6h token is not due', due(6 * 3600_000) === false);
  check('renewal: just outside the window is not due', due(2 * 3600_000 + 46 * 60_000) === false);
  check('renewal: inside the window is due', due(2 * 3600_000 + 44 * 60_000) === true);
  check('renewal: an hour left is due', due(3600_000) === true);
  check('renewal: last 20 minutes is too late to open Chromium', due(19 * 60_000) === false);
  check('renewal: already expired is never due', due(-3600_000) === false);

  const session = parseIngestPayload({ sessionCookies: 'tradefinder_token=a.b.c; lt=a.b.c' });
  check('session report parses', 'payload' in session && session.payload.kind === 'session');
  check('empty session report is rejected', 'error' in parseIngestPayload({ sessionCookies: '' }));
  check('non-string session report is rejected', 'error' in parseIngestPayload({ sessionCookies: 42 }));
  check(
    'oversized session report is rejected',
    'error' in parseIngestPayload({ sessionCookies: 'x'.repeat(8_001) }),
  );

  // ── accepting a worker-reported renewal (judgeRenewedSession) ──
  type RenewalInput = Parameters<typeof judgeRenewedSession>[0];
  const hour = 3600_000;
  const base: RenewalInput = {
    nowMs: now,
    hasStoredPaste: true,
    reportedHasLoginCookie: true,
    reportedExpiresAtMs: now + 6 * hour,
    storedExpiresAtMs: now + 2 * hour,
    reportedAccount: 'u1',
    storedAccount: 'u1',
  };
  const verdict = (over: Partial<RenewalInput>) => judgeRenewedSession({ ...base, ...over });
  const reason = (over: Partial<RenewalInput>) => {
    const v = verdict(over);
    return v.accept ? 'accepted' : v.reason;
  };
  check('renewal accept: same account, later expiry is stored', verdict({}).accept === true);
  check('renewal accept: nothing pasted is refused', reason({ hasStoredPaste: false }) === 'no-paste');
  check('renewal accept: a jar without a login cookie is refused', reason({ reportedHasLoginCookie: false }) === 'no-login-cookie');
  check('renewal accept: unknown expiry is refused', reason({ reportedExpiresAtMs: null }) === 'no-expiry');
  check('renewal accept: an expired token is refused', reason({ reportedExpiresAtMs: now - 1 }) === 'already-expired');
  check('renewal accept: an expiry past 12h is refused', reason({ reportedExpiresAtMs: now + 12 * hour }) === 'expiry-too-far');
  check('renewal accept: an equal expiry is not newer', reason({ reportedExpiresAtMs: now + 2 * hour }) === 'not-newer');
  check('renewal accept: an older expiry never rolls the login back', reason({ storedExpiresAtMs: now + 7 * hour }) === 'not-newer');
  check('renewal accept: stored expiry unknown, a future one is stored', verdict({ storedExpiresAtMs: null }).accept === true);
  check('renewal accept: a different account is refused', reason({ reportedAccount: 'u2' }) === 'different-account');
  check(
    'renewal accept: NO account claim on either token is accepted (claim names unverified — must not silently kill renewal)',
    verdict({ reportedAccount: null, storedAccount: null }).accept === true,
  );
  check('renewal accept: account on the report only is refused', reason({ storedAccount: null }) === 'account-unknown');
  check('renewal accept: account on the stored paste only is refused', reason({ reportedAccount: null }) === 'account-unknown');
}

main();
renewalChecks();
untrackedChecks();
await loginHoldChecks();
console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exitCode = failures === 0 ? 0 : 1;
