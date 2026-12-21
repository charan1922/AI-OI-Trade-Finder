/**
 * Ingest point for the REMOTE TradeFinder browser worker.
 *
 * The worker forwards EVERY response whose URL contains /api_be/ and judges none
 * of them — this handler applies the allowlist and the success/rejection rule,
 * so TradeFinder's schema lives in the main app only (lib/tf-live/ingest.ts,
 * lib/tf-live/parse.ts). A payload for a feed
 * nobody reads is answered 200 and dropped, matching the old behaviour where
 * such traffic never reached the database.
 *
 * UNAUTHENTICATED AT THE PROXY (allowlisted in proxy.ts); auth is the
 * X-TF-Worker-Secret header, failing closed when unset in production.
 */
import { NextResponse } from 'next/server';

import { sendCriticalAlert } from '@/lib/auto-trade/alerts';
import { noteCaptureFailure, noteCaptureSuccess, noteWorkerForward, noteWorkerSeen } from '@/lib/tf-live/browser';
import { classifyTfResponse, endpointTagFor, failureAlarmMessage } from '@/lib/tf-live/ingest';
import { hasSessionCookie, tfLoginExpiresAtMs, tfLoginIdentity } from '@/lib/tf-live/parse-curl';
import {
  getTfBrowserCookies,
  getTfBrowserSessionStatus,
  recordTfBrowserOutcome,
  recordTfLiveCapture,
  saveRenewedTfBrowserCookies,
} from '@/lib/tf-live/store';
import { parseIngestPayload, verifyWorkerSecret, WORKER_SECRET_HEADER } from '@/lib/tf-live/worker-protocol';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: Request): Promise<Response> {
  const supplied = req.headers.get(WORKER_SECRET_HEADER);
  if (!verifyWorkerSecret(supplied, process.env.TF_WORKER_SECRET, process.env.NODE_ENV === 'production')) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  // Recorded before validation: even a malformed body proves the worker is
  // alive and reaching us, which is what the /tf badge reports.
  noteWorkerSeen();

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  const parsed = parseIngestPayload(raw);
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
  if (parsed.payload.kind === 'heartbeat') {
    return NextResponse.json({ success: true, stored: false, reason: 'heartbeat' });
  }

  if (parsed.payload.kind === 'session') {
    // The worker reporting the jar after TradeFinder's page renewed its own
    // token in-browser. Accept ONLY a strict continuation of the stored
    // login: carries a session cookie, same account, and expires later than
    // what we hold (and not absurdly far out — a 6h token renewed now
    // cannot legitimately expire next week). Anything else is dropped, so a
    // stale worker context can never roll the login backwards or sideways.
    // The cookie value itself is never logged or echoed.
    try {
      const reported = parsed.payload.cookieHeader;
      const [stored, session] = await Promise.all([getTfBrowserCookies(), getTfBrowserSessionStatus()]);
      const reportedExpiresAtMs = tfLoginExpiresAtMs(reported);
      const storedExpiresAtMs = tfLoginExpiresAtMs(stored);
      const nowMs = Date.now();
      const acceptable =
        stored != null &&
        hasSessionCookie(reported) &&
        reportedExpiresAtMs != null &&
        reportedExpiresAtMs > nowMs &&
        reportedExpiresAtMs < nowMs + 12 * 3600_000 &&
        (storedExpiresAtMs == null || reportedExpiresAtMs > storedExpiresAtMs) &&
        tfLoginIdentity(reported) != null &&
        tfLoginIdentity(reported) === tfLoginIdentity(stored);
      if (!acceptable) {
        return NextResponse.json({ success: true, stored: false, reason: 'session-not-newer' });
      }
      const saved = await saveRenewedTfBrowserCookies(reported, session.updatedAt);
      return NextResponse.json({ success: true, stored: saved, reason: saved ? 'session-renewed' : 'no-session' });
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 500 });
    }
  }

  const { pathname, status, ok, body } = parsed.payload;
  const tag = endpointTagFor(pathname);
  // Feeds the capture-stall self-heal (see /api/tf/worker-config). A delivery
  // that ends an auto-restart episode is announced once, so the operator who
  // got the "stalled" alert also learns it recovered.
  const recovered = noteWorkerForward(tag != null, pathname);
  if (recovered) {
    sendCriticalAlert(
      `✅ TF worker browser is delivering again after ${recovered.restarts} auto-restart(s), ${Math.round((Date.now() - recovered.startedAtMs) / 60_000)} min after the first.`,
    );
  }
  // Not one of the feeds we keep — real TradeFinder traffic nobody reads.
  if (!tag) return NextResponse.json({ success: true, stored: false, reason: 'not-tracked' });

  try {
    const verdict = classifyTfResponse(ok, status, body);
    if (verdict.outcome === 'rejected') {
      await recordTfLiveCapture({
        endpoint: tag,
        status: 'error',
        error: `TradeFinder rejected it (${verdict.detail})`,
      });
      // Only a SUSTAINED run of rejections raises the operator alarm — see
      // failureAlarmMessage()'s note on the 2026-08-10 incident.
      const { consecutiveFailures, sawFirstSuccess } = noteCaptureFailure();
      const alarm = failureAlarmMessage(consecutiveFailures, sawFirstSuccess, verdict.detail);
      if (alarm) await recordTfBrowserOutcome(false, alarm);
      return NextResponse.json({ success: true, stored: true, outcome: 'error', alarmed: alarm != null });
    }

    // Stored raw; readers parse with lib/tf-live/parse.ts when they need rows.
    await recordTfLiveCapture({ endpoint: tag, status: 'success', payloadJson: JSON.stringify(body) });
    noteCaptureSuccess();
    await recordTfBrowserOutcome(true);
    return NextResponse.json({ success: true, stored: true, outcome: 'success', endpoint: tag });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
