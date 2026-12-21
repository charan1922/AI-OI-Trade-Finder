/**
 * REMOTE TradeFinder browser worker.
 *
 * Runs on its own small host so Chromium never competes with the trading app
 * for CPU. Design:
 * docs/superpowers/specs/2026-08-24-tf-browser-remote-worker-design.md
 *
 * DELIBERATELY KNOWS NOTHING ABOUT TRADEFINDER. It fetches its cookie, page
 * list and cadence from the main app, opens those pages, and forwards every
 * /api_be/ response it sees. Which feeds matter, what their payloads mean, and
 * whether a response counts as success are ALL decided by the main app (see
 * lib/tf-live/ingest.ts) — so capturing a new feed never requires touching or
 * redeploying this file.
 *
 * Plain .mjs on purpose: no TypeScript, no bundler, no Prisma — `node
 * worker.mjs` is the whole deployment. Mirrors deploy/box/**, which is
 * ESLint-ignored for the same reason.
 *
 * Env: MAIN_APP_URL, TF_WORKER_SECRET.
 */
import { chromium } from 'playwright';

const MAIN_APP_URL = (process.env.MAIN_APP_URL ?? '').replace(/\/$/, '');
const SECRET = process.env.TF_WORKER_SECRET ?? '';
if (!MAIN_APP_URL || !SECRET) {
  console.error('[tf_worker] MAIN_APP_URL and TF_WORKER_SECRET are both required');
  process.exit(1);
}

/** How often we re-read config. Also the heartbeat cadence, so the main app's
 *  3-minute liveness window sees us even while TradeFinder is silent. */
const POLL_MS = 60_000;
/** One main-app call may take this long before it is abandoned and retried. */
const CALL_TIMEOUT_MS = 20_000;
/** `browser.close()` has no timeout of its own (Playwright docs). */
const CLOSE_TIMEOUT_MS = 15_000;
/** No completed poll for this long → exit and let systemd restart us. */
const LOOP_STALL_MS = 5 * 60_000;
const REALISTIC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

const state = {
  browser: null,
  context: null,
  pages: new Map(),
  reloadTimer: null,
  reloadIntervalMs: 90_000,
  configSignature: null,
  mode: null,
  openedAtMs: null,
  cookieVersion: null,
  lastReportedSessionExpMs: null,
  renewalCooldownUntilMs: 0,
};

/** A renewal visit is a brief page open so TradeFinder's own frontend can
 *  renew its login token in-page; the renewed jar is then reported back to
 *  the main app (which judges and stores it). Bounded hard: if no renewed
 *  token appears within this long, close and cool down rather than sit on a
 *  possibly signed-out page — that page pegged this host at ~97% CPU twice
 *  (2026-10-16/29). The main app's renewal window is hours wide, so a
 *  cooldown retry still lands well before expiry. */
const RENEWAL_VISIT_MAX_MS = 3 * 60_000;
const RENEWAL_COOLDOWN_MS = 30 * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One HTTP call to the main app, RETRIED — a dropped connection must not cost a
 * capture.
 *
 * Why this exists (2026-09-15): every ingest POST was failing with HTTP 502, and
 * Caddy's own log gave the reason as `"msg":"EOF"` — the upstream closing the
 * connection rather than refusing the request. The same bodies replayed by hand
 * with curl succeeded every time, including a 267KB one, so the payload was
 * never the problem. Node's fetch keeps connections alive and reuses them; when
 * the far end has already closed an idle one you get exactly this. The main app
 * logs the same class of failure against its OWN self-calls
 * ("commentary failed: terminated"), so it is the hop, not this worker.
 *
 * `Connection: close` cannot be set from fetch (it is a forbidden header), so
 * the fix is to retry on a fresh connection. Capture data is worth a retry;
 * losing a TradeFinder response to a socket that died between requests is not
 * acceptable when the next one is 90s away.
 */
async function callMain(path, init = {}, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${MAIN_APP_URL}${path}`, {
        ...init,
        headers: { 'X-TF-Worker-Secret': SECRET, ...(init.headers ?? {}) },
        // fetch has no deadline of its own; a hung call must not hang the poll loop.
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      // Linear backoff: a reused-socket failure clears immediately, a genuinely
      // busy app deserves a breath. Never so long that we collide with the next
      // reload tick.
      if (attempt < attempts) await sleep(attempt * 1500);
    }
  }
  throw new Error(`${path} → ${lastError?.message ?? 'failed'} after ${attempts} attempts`);
}

function postJson(path, payload) {
  return callMain(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/** Forward one observed response. Never throws into Playwright's event loop. */
async function forward(response) {
  const url = response.url();
  if (!url.includes('/api_be/')) return;
  let body = null;
  let ok = response.ok();
  try {
    body = await response.json();
  } catch {
    // A non-JSON body (e.g. an HTML login redirect served as 200) IS the "looks
    // logged out" signal — report it as a failure rather than drop it.
    ok = false;
  }
  const pathname = new URL(url).pathname;
  try {
    const res = await postJson('/api/tf/ingest', { pathname, status: response.status(), ok, body });
    // Log only what the app actually DID with it. Silence was how the 2026-08-27
    // outage hid for 2.5 hours: "working" and "silently dead" looked identical
    // from here, so a stored capture is worth one line.
    if (res?.stored) console.log(`[tf_worker] stored ${res.endpoint ?? pathname} (${res.outcome})`);
  } catch (error) {
    console.warn(`[tf_worker] ingest FAILED for ${pathname}: ${error.message}`);
  }
}

async function openBrowser(config) {
  console.log(`[tf_worker] launching Chromium for ${config.pages.length} page(s)`);
  // No heap cap and no OS nice: this host runs nothing else, which is the whole
  // reason the worker exists.
  state.browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  state.browser.on('disconnected', () => {
    state.browser = null;
    state.context = null;
    state.pages.clear();
  });
  state.context = await state.browser.newContext({ userAgent: REALISTIC_UA });
  await state.context.addCookies(config.cookies);

  for (const url of config.pages) {
    const page = await state.context.newPage();
    page.on('response', (response) => void forward(response).catch(() => undefined));
    state.pages.set(url, page);
    // Sequential, and a failure here is not fatal — the reload loop retries.
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
  }

  // TradeFinder's page fires ONE round of requests per load and then goes
  // silent, so our own reload IS the capture tick. Staggered across pages so
  // two renderers never navigate in the same instant.
  state.reloadIntervalMs = config.reloadIntervalMs;
  state.configSignature = browserConfigSignature(config);
  state.mode = config.mode ?? 'capture';
  state.openedAtMs = Date.now();
  state.reloadTimer = setInterval(() => {
    const urls = [...state.pages.keys()];
    const spacing = state.reloadIntervalMs / Math.max(urls.length, 1);
    urls.forEach((url, index) => {
      setTimeout(() => {
        const page = state.pages.get(url);
        if (page) void page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
      }, spacing * index);
    });
  }, state.reloadIntervalMs);
}

async function closeBrowser() {
  if (state.reloadTimer) {
    clearInterval(state.reloadTimer);
    state.reloadTimer = null;
  }
  const browser = state.browser;
  state.browser = null;
  state.context = null;
  state.pages.clear();
  state.configSignature = null;
  state.mode = null;
  state.openedAtMs = null;
  if (browser) {
    console.log('[tf_worker] closing Chromium');
    const closed = await Promise.race([
      browser.close().then(() => true, () => true),
      sleep(CLOSE_TIMEOUT_MS).then(() => false),
    ]);
    // A Chromium too wedged to close would hold this loop forever. Exit instead:
    // systemd restarts us, and its default KillMode=control-group kills the
    // leftover Chromium processes with the unit.
    if (!closed) exitForRestart(`Chromium did not close within ${CLOSE_TIMEOUT_MS / 1000}s`);
  }
}

function exitForRestart(reason) {
  console.error(`[tf_worker] ${reason} — exiting so systemd restarts the worker`);
  process.exit(1);
}

function browserConfigSignature(config) {
  return JSON.stringify({
    pages: config.pages,
    // Keyed on the paste's identity, not cookie values: a renewal this
    // worker reported back changes the stored values but is the same login,
    // and reopening Chromium to apply cookies it already holds would only
    // cost a capture tick. A fresh paste changes the version and reopens.
    // Falls back to values against an older main app that sends no version.
    cookieVersion: config.cookieVersion ?? config.cookies,
    reloadIntervalMs: config.reloadIntervalMs,
  });
}

/** Latest login-JWT exp (epoch ms) among a cookie list, or null. Only the
 *  expiry is read — the token value is never logged. */
function loginExpMs(cookies) {
  let latest = null;
  for (const cookie of cookies) {
    if (cookie.name !== 'tradefinder_token' && cookie.name !== 'lt') continue;
    const segments = String(cookie.value).split('.');
    if (segments.length !== 3) continue;
    try {
      const claims = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
      if (typeof claims.exp === 'number') latest = Math.max(latest ?? 0, claims.exp * 1000);
    } catch {
      // Not a JWT — ignore.
    }
  }
  return latest;
}

/**
 * If TradeFinder's page has renewed its login token inside this context
 * (its frontend does this itself once half the token's life remains), report
 * the jar back to the main app so the renewal survives this context closing.
 * That report is the whole fix for the daily cURL paste: without it the
 * renewed token died with the browser every afternoon.
 *
 * Sends only when the context's login expires later than both the baseline
 * the main app served and anything already reported, so this is one POST per
 * renewal (~every 3 hours), never a per-poll credential drip. The main app
 * re-judges everything (same account, strictly newer) before storing.
 * Returns true when a renewal was reported and accepted.
 */
async function reportRenewedSession(config) {
  if (!state.context) return false;
  let cookies;
  try {
    cookies = (await state.context.cookies()).filter((c) => c.domain.includes('tradefinder.in'));
  } catch {
    return false;
  }
  const expMs = loginExpMs(cookies);
  const baseline = Math.max(config.loginExpiresAtMs ?? 0, state.lastReportedSessionExpMs ?? 0);
  if (expMs == null || expMs <= baseline) return false;
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  try {
    const res = await postJson('/api/tf/ingest', { sessionCookies: cookieHeader });
    state.lastReportedSessionExpMs = expMs;
    if (res?.stored) {
      console.log(`[tf_worker] reported renewed TradeFinder login (expires ${new Date(expMs).toISOString()})`);
      return true;
    }
    console.warn(`[tf_worker] main app did not store the renewed login (${res?.reason ?? 'unknown'})`);
  } catch (error) {
    console.warn(`[tf_worker] renewed-login report FAILED: ${error.message}`);
  }
  return false;
}

async function tick() {
  let config;
  try {
    config = await callMain('/api/tf/worker-config');
  } catch (error) {
    // Cannot reach the main app: keep whatever is running and retry. Tearing the
    // browser down over a transient network blip would lose captures for nothing.
    console.warn(`[tf_worker] config fetch failed: ${error.message}`);
    return;
  }

  const mode = config.mode ?? (config.shouldRun === true ? 'capture' : 'off');
  // A fresh paste resets the renewal baseline: whatever this context holds
  // from the old login must never be reported over the new one.
  if ((config.cookieVersion ?? null) !== state.cookieVersion) {
    state.cookieVersion = config.cookieVersion ?? null;
    state.lastReportedSessionExpMs = null;
  }

  const wanted =
    config.shouldRun === true &&
    Array.isArray(config.cookies) &&
    config.cookies.length > 0 &&
    !(mode === 'renewal' && Date.now() < state.renewalCooldownUntilMs);
  if (!wanted) {
    if (state.browser) await closeBrowser();
    // Still check in, so "alive, deliberately idle" is distinguishable from
    // "dead" on /tf.
    await postJson('/api/tf/ingest', { heartbeat: true }).catch(() => undefined);
    return;
  }

  const nextSignature = browserConfigSignature(config);
  if (!state.browser || state.configSignature !== nextSignature || state.mode !== mode) {
    try {
      if (state.browser) {
        console.log('[tf_worker] browser config changed; reopening pages and refreshing cookies');
        await closeBrowser();
      }
      await openBrowser(config);
    } catch (error) {
      console.error(`[tf_worker] launch failed: ${error.message}`);
      await closeBrowser();
      if (mode === 'renewal') state.renewalCooldownUntilMs = Date.now() + RENEWAL_COOLDOWN_MS;
    }
    return;
  }

  // Browser already open on this config. Report a renewed login if the page
  // minted one; in renewal mode that report is the visit's whole purpose, so
  // close as soon as it lands (the main app turns renewal off next poll once
  // the stored expiry moves out — the cooldown covers the gap and any
  // rejection). A renewal visit that produces nothing closes at the cap.
  const renewed = await reportRenewedSession(config);
  if (mode === 'renewal' && (renewed || Date.now() - (state.openedAtMs ?? 0) > RENEWAL_VISIT_MAX_MS)) {
    console.log(`[tf_worker] renewal visit ${renewed ? 'done' : 'produced no renewed login; will retry after cooldown'}`);
    await closeBrowser();
    state.renewalCooldownUntilMs = Date.now() + (renewed ? POLL_MS * 2 : RENEWAL_COOLDOWN_MS);
  }
  await postJson('/api/tf/ingest', { heartbeat: true }).catch(() => undefined);
}

process.on('SIGTERM', () => void closeBrowser().then(() => process.exit(0)));
process.on('SIGINT', () => void closeBrowser().then(() => process.exit(0)));

/**
 * Loop watchdog (2026-10-29): a signed-out TradeFinder page pegged this host at
 * ~97% CPU from the 09:20 launch, and the fresh cURL pasted at 09:40 was never
 * applied — the old page kept reloading on its own timer while this loop never
 * got to reopen it, until a manual reboot. Whatever stalls the loop (a launch,
 * a close, a call), a loop that has not completed a poll in LOOP_STALL_MS is
 * broken; restarting the process is the one recovery that always works.
 */
let lastTickDoneAt = Date.now();
setInterval(() => {
  if (Date.now() - lastTickDoneAt > LOOP_STALL_MS) {
    exitForRestart(`no completed config poll for ${Math.round((Date.now() - lastTickDoneAt) / 1000)}s`);
  }
}, 30_000);

console.log(`[tf_worker] started — polling ${MAIN_APP_URL} every ${POLL_MS / 1000}s`);
for (;;) {
  await tick();
  lastTickDoneAt = Date.now();
  await sleep(POLL_MS);
}
