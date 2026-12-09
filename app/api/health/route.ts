/**
 * Public health check — the ONLY unauthenticated route (allowlisted in
 * proxy.ts). Two jobs:
 *   1. A target for an external uptime pinger (reachable without a login).
 *   2. A cheap liveness probe (no DB, no external calls).
 * Intentionally leaks nothing sensitive.
 */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ ok: true, ts: new Date().toISOString() });
}
