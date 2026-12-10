/**
 * DB-free, network-free checks for the standalone Dhan trading library
 * (lib/dhan-trade) and its adapter bridge. fetch is stubbed; the token cache
 * file is redirected to a temp path so the real data/.dhan-token.json is never
 * touched.
 *
 *   pnpm exec tsx scripts/verify-dhan-trade.ts
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.DHAN_TOKEN_CACHE_FILE = path.join(mkdtempSync(path.join(tmpdir(), 'dhan-trade-')), 'token.json');
const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (exp: number): string => `${b64({ alg: 'HS256' })}.${b64({ dhanClientId: '1000000123', exp })}.sig`;
const FUTURE = Math.floor(Date.now() / 1000) + 24 * 3600;
for (const k of ['DHAN_CLIENT_ID', 'DHAN_PIN', 'DHAN_TOTP_SECRET', 'API_KEY', 'API_SECRET']) delete process.env[k];
process.env.DHAN_ACCESS_TOKEN = jwt(FUTURE);

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}
type Reply = { status?: number; json?: unknown; throws?: boolean };
let calls: Call[] = [];
let script: Reply[] = [];

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  calls.push({
    url: String(input),
    method: init?.method ?? 'GET',
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
  });
  const r = script.shift() ?? { status: 200, json: {} };
  if (r.throws) throw new Error('socket hang up');
  const status = r.status ?? 200;
  return new Response(JSON.stringify(r.json ?? {}), { status, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

function run(replies: Reply[]): void {
  calls = [];
  script = [...replies];
}

async function main(): Promise<void> {
  const lib = await import('../lib/dhan-trade');
  const { DhanAdapter, mapStatus } = await import('../lib/auto-trade/brokers/dhan-adapter');
  const { BrokerSubmissionError } = await import('../lib/auto-trade/brokers/adapter');
  (await import('../lib/dhan-trade/http')).setMinIntervalMs(0);

  // ── 1. Independence: the folder is a standalone library ───────────────────
  const dir = path.join(process.cwd(), 'lib', 'dhan-trade');
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  const badImports: string[] = [];
  const dataEndpoints: string[] = [];
  let scanned = 0;
  for (const f of files) {
    const code = readFileSync(path.join(dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1');
    for (const m of code.matchAll(/\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1] ?? m[2];
      scanned++;
      if (!(spec.startsWith('./') || spec.startsWith('node:') || spec === 'otpauth')) badImports.push(`${f}: ${spec}`);
    }
    if (/marketfeed|\/charts\/|optionchain/i.test(code)) dataEndpoints.push(f);
  }
  check('import scan actually found imports (guards against a vacuous pass)', scanned >= 10, `scanned ${scanned}`);
  check('lib/dhan-trade imports only ./ files, node: builtins and otpauth', badImports.length === 0, badImports.join('; '));
  check('lib/dhan-trade calls no data endpoint (market data stays on Fyers)', dataEndpoints.length === 0, dataEndpoints.join(', '));

  // ── 2. Credentials ────────────────────────────────────────────────────────
  check('client id falls back to the JWT dhanClientId claim', lib.resolveClientId(lib.readCredentials(), process.env.DHAN_ACCESS_TOKEN) === '1000000123');
  check('jwt expiry is read from exp', lib.jwtExpiryMs(jwt(FUTURE)) === FUTURE * 1000);

  // ── 3. Place order: body, headers, ambiguity ──────────────────────────────
  run([{ json: { orderId: '777', orderStatus: 'TRANSIT' } }]);
  const placed = await lib.placeOrder({
    correlationId: 'Rabc',
    transactionType: 'BUY',
    exchangeSegment: 'NSE_FNO',
    productType: 'INTRADAY',
    orderType: 'MARKET',
    securityId: '55555',
    quantity: 150,
    price: 99,
  });
  const c0 = calls[0];
  check('place: POST /v2/orders', c0?.method === 'POST' && c0.url === 'https://api.dhan.co/v2/orders');
  check('place: MARKET order sends price 0 and the caller\'s correlationId', c0?.body?.price === 0 && c0?.body?.correlationId === 'Rabc');
  check('place: client id from token claim, segment/product/qty as given', c0?.body?.dhanClientId === '1000000123' && c0?.body?.exchangeSegment === 'NSE_FNO' && c0?.body?.productType === 'INTRADAY' && c0?.body?.quantity === 150);
  check('place: access-token header sent', c0?.headers['access-token'] === process.env.DHAN_ACCESS_TOKEN);
  check('place: result parsed', placed.orderId === '777' && placed.orderStatus === 'TRANSIT');

  const input = { correlationId: 'R1', transactionType: 'BUY', exchangeSegment: 'NSE_FNO', productType: 'INTRADAY', orderType: 'MARKET', securityId: '1', quantity: 1 } as const;
  run([{ status: 503, json: { errorCode: 'DH-909', errorMessage: 'backend' } }]);
  let err: unknown;
  await lib.placeOrder(input).catch((e) => (err = e));
  check('place: 503 is AMBIGUOUS and the POST is NOT retried', lib.isAmbiguousPlacement(err) && calls.length === 1);

  run([{ status: 400, json: { errorCode: 'DH-905', errorMessage: 'bad input' } }]);
  err = undefined;
  await lib.placeOrder(input).catch((e) => (err = e));
  check('place: 400 DH-905 is a definite rejection (not ambiguous)', err instanceof lib.DhanApiError && !lib.isAmbiguousPlacement(err));

  run([{ throws: true }]);
  err = undefined;
  await lib.placeOrder(input).catch((e) => (err = e));
  check('place: network failure is ambiguous, POST not retried', lib.isAmbiguousPlacement(err) && calls.length === 1);

  run([{ status: 429, json: { errorCode: 'DH-904', errorMessage: 'slow down' } }]);
  err = undefined;
  await lib.placeOrder(input).catch((e) => (err = e));
  check('place: DH-904 rate limit is ambiguous', lib.isAmbiguousPlacement(err));

  check('preflight error is never ambiguous', !lib.isAmbiguousPlacement(new lib.DhanPreflightError('no token')));
  run([{ status: 403, json: { errorMessage: 'Request from IP 1.2.3.4 is not whitelisted' } }]);
  err = undefined;
  await lib.placeOrder(input).catch((e) => (err = e));
  check('static-IP style rejection is recognised for the hint', lib.looksLikeStaticIpRejection(err));

  // ── 4. Reads ──────────────────────────────────────────────────────────────
  run([{ status: 503, json: {} }, { json: [{ orderId: '9', orderStatus: 'TRADED', averageTradedPrice: '101.5', filledQty: 75 }] }]);
  const orders = await lib.listOrders();
  check('GET retries once on a transient status', calls.length === 2 && orders[0]?.averageTradedPrice === 101.5 && orders[0]?.filledQty === 75);

  run([{ status: 404, json: { errorMessage: 'not found' } }]);
  check('order by correlation id: 404 → null', (await lib.getOrderByCorrelationId('Rnone')) === null);

  run([{ json: { dhanClientId: '1', availabelBalance: 12345.5 } }]);
  check('funds: reads Dhan\'s misspelt availabelBalance', (await lib.getFunds()).available === 12345.5);
  run([{ json: {} }]);
  check('funds: missing balance is null, never 0', (await lib.getFunds()).available === null);

  run([{ json: { error: 'x' } }]);
  err = undefined;
  await lib.getPositions().catch((e) => (err = e));
  check('positions: a non-array body throws (never an invented empty book)', err instanceof Error);
  check('positions: missing netQty parses to null, not 0', lib.parsePosition({ securityId: '1' }).netQty === null);
  check('positions: numeric-string netQty parses', lib.parsePosition({ netQty: '-75' }).netQty === -75);

  // ── 5. Static IP ──────────────────────────────────────────────────────────
  const ips = { primaryIP: '13.127.17.18', secondaryIP: null, modifyDatePrimary: null, modifyDateSecondary: null };
  check('static ip: egress equal to primary is whitelisted', lib.isWhitelisted(ips, '13.127.17.18') === true);
  check('static ip: a different address is not', lib.isWhitelisted(ips, '1.2.3.4') === false);
  check('static ip: unknown egress is unknown, not false', lib.isWhitelisted(ips, null) === null);
  run([{ json: { primaryIP: '13.127.17.18', modifyDatePrimary: '2026-12-16' } }]);
  const got = await lib.getStaticIps();
  check('static ip: getIP parsed', calls[0]?.url.endsWith('/ip/getIP') && got.primaryIP === '13.127.17.18' && got.secondaryIP === null);

  // ── 6. Token renewal uses the documented GET + dhanClientId header ────────
  const g = globalThis as unknown as { __dhanToken?: string | null; __dhanExpiry?: number };
  const old = jwt(Math.floor(Date.now() / 1000) + 600);
  g.__dhanToken = old;
  g.__dhanExpiry = Date.now() + 10 * 60 * 1000; // inside the 1h refresh buffer
  const renewed = jwt(FUTURE + 5);
  run([{ json: { accessToken: renewed, expiryTime: '2026-12-10 09:00:00' } }]);
  const tok = await lib.getAccessToken();
  check('renew: GET https://api.dhan.co/v2/RenewToken with access-token + dhanClientId', calls[0]?.method === 'GET' && calls[0].url === 'https://api.dhan.co/v2/RenewToken' && calls[0].headers.dhanClientId === '1000000123' && calls[0].headers['access-token'] === old);
  check('renew: the renewed token replaces the cache', tok === renewed && g.__dhanToken === renewed);

  g.__dhanToken = null;
  g.__dhanExpiry = 0;
  rmSync(process.env.DHAN_TOKEN_CACHE_FILE!, { force: true });
  process.env.DHAN_ACCESS_TOKEN = jwt(Math.floor(Date.now() / 1000) - 60);
  run([]);
  err = undefined;
  await lib.getAccessToken().catch((e) => (err = e));
  check('an expired static token is refused before any request', err instanceof lib.DhanPreflightError && calls.length === 0);
  process.env.DHAN_ACCESS_TOKEN = jwt(FUTURE);

  // ── 7. Smoke test ─────────────────────────────────────────────────────────
  run([]);
  const low = await lib.runOrderSmoke({ securityId: '1', quantity: 75, ltp: 4 });
  check('smoke: aborts under ₹10 without placing anything', !low.ok && calls.length === 0);
  run([
    { json: { orderId: '31', orderStatus: 'PENDING' } },
    { json: [{ orderId: '31', orderStatus: 'PENDING' }] },
    { status: 202, json: { orderId: '31', orderStatus: 'CANCELLED' } },
  ]);
  const smoke = await lib.runOrderSmoke({ securityId: '1', quantity: 75, ltp: 50 });
  check('smoke: place ₹1 limit → book → cancel, in that order', smoke.ok && calls[0]?.body?.price === 1 && calls[0]?.body?.orderType === 'LIMIT' && calls[1]?.method === 'GET' && calls[2]?.method === 'DELETE');

  // ── 8. Adapter bridge ─────────────────────────────────────────────────────
  check('adapter: status mapping', mapStatus('TRADED') === 'filled' && mapStatus('REJECTED') === 'rejected' && mapStatus('EXPIRED') === 'cancelled' && mapStatus('PART_TRADED') === 'pending' && mapStatus('???') === 'unknown');
  const adapter = new DhanAdapter();
  const ticket = { side: 'BUY', symbol: 'SRF', optionType: 'CE', strike: 2000, expiryDate: '2026-12-29', optSecurityId: '4242', lotSize: 75, lots: 2, idemKey: 'k', correlationId: 'Rxyz' } as const;
  run([{ json: { orderId: '88', orderStatus: 'TRANSIT' } }]);
  const po = await adapter.placeMarketOrder(ticket);
  check('adapter: MARKET INTRADAY NSE_FNO, qty = lots × lotSize', po.brokerOrderId === '88' && calls[0]?.body?.orderType === 'MARKET' && calls[0]?.body?.productType === 'INTRADAY' && calls[0]?.body?.quantity === 150 && calls[0]?.body?.securityId === '4242');
  run([{ status: 502, json: {} }]);
  err = undefined;
  await adapter.placeMarketOrder(ticket).catch((e) => (err = e));
  check('adapter: lost placement → BrokerSubmissionError(ambiguous=true)', err instanceof BrokerSubmissionError && err.ambiguous === true);
  run([{ status: 400, json: { errorCode: 'DH-906', errorMessage: 'bad' } }]);
  err = undefined;
  await adapter.placeMarketOrder(ticket).catch((e) => (err = e));
  check('adapter: definite refusal → ambiguous=false', err instanceof BrokerSubmissionError && err.ambiguous === false);
  run([{ json: [{ securityId: '4242', netQty: 150, sellAvg: 0 }] }]);
  const pos = await adapter.getNetPosition!({ symbol: 'SRF', optionType: 'CE', strike: 2000, expiryDate: '2026-12-29', optSecurityId: '4242' });
  check('adapter: verified net position', pos.kind === 'verified' && pos.netQtyUnits === 150);
  run([{ json: [] }]);
  const flat = await adapter.getNetPosition!({ symbol: 'SRF', optionType: 'CE', strike: 2000, expiryDate: '2026-12-29', optSecurityId: '4242' });
  check('adapter: successful read with no row = flat', flat.kind === 'verified' && flat.netQtyUnits === 0);
  run([{ json: [{ securityId: '4242' }] }]);
  const unk = await adapter.getNetPosition!({ symbol: 'SRF', optionType: 'CE', strike: 2000, expiryDate: '2026-12-29', optSecurityId: '4242' });
  check('adapter: row without netQty is UNAVAILABLE, never flat', unk.kind === 'unavailable');
  run([{ status: 500, json: {} }, { status: 500, json: {} }]);
  const down = await adapter.getNetPosition!({ symbol: 'SRF', optionType: 'CE', strike: 2000, expiryDate: '2026-12-29', optSecurityId: '4242' });
  check('adapter: positions endpoint down is UNAVAILABLE, never flat', down.kind === 'unavailable');
  run([{ json: [{ realizedProfit: 100, unrealizedProfit: 20 }, { tradingSymbol: 'X' }] }]);
  const pnl = await adapter.getBrokerPnl!();
  check('adapter: a P&L row with no realizedProfit makes the whole read unavailable', pnl.kind === 'unavailable');
  run([{ json: [{ realizedProfit: -500, unrealizedProfit: 20 }] }]);
  const pnl2 = await adapter.getBrokerPnl!();
  check('adapter: P&L summed', pnl2.kind === 'verified' && pnl2.realized === -500 && pnl2.total === -480);
  run([{ json: [{ orderId: '1', orderStatus: 'PENDING', transactionType: 'SELL', securityId: '9', remainingQuantity: 75 }, { orderId: '2', orderStatus: 'TRADED' }] }]);
  const open = await adapter.listOpenOrders!();
  check('adapter: open orders = only live statuses', open?.length === 1 && open[0].side === 'SELL' && open[0].qtyUnits === 75);

  // ── 9. Factory wiring ─────────────────────────────────────────────────────
  const { getAdapterById, getExecutionAdapter } = await import('../lib/auto-trade/brokers');
  check('factory: dhan resolves for exits by id', getAdapterById('dhan').id === 'dhan');
  const s = { broker: 'dhan' } as never;
  check('factory: live on dhan → dhan, paper stays paper', getExecutionAdapter(s, 'live').id === 'dhan' && getExecutionAdapter(s, 'paper').id === 'paper');

  // ── 9b. A token Dhan has killed (one valid token at a time) self-heals ────
  const http = await import('../lib/dhan-trade/http');
  check('dead token: 400 DH-906 "Invalid Token" is recognised (seen live 2026-12-10)', http.isDeadTokenResponse(400, 'DH-906', 'Invalid Token'));
  check('dead token: 401 and DH-901 are recognised', http.isDeadTokenResponse(401, null, '') && http.isDeadTokenResponse(400, 'DH-901', 'x'));
  check('dead token: "Market is Closed" (also DH-906) is NOT mistaken for it', !http.isDeadTokenResponse(400, 'DH-906', 'Market is Closed! Want to place an offline order?'));
  check('dead token: a bad-input 400 and a 5xx are NOT mistaken for it', !http.isDeadTokenResponse(400, 'DH-905', 'Missing required fields') && !http.isDeadTokenResponse(503, null, 'Invalid Token'));

  const tokA = jwt(FUTURE + 11);
  const tokB = jwt(FUTURE + 22);
  delete process.env.DHAN_ACCESS_TOKEN;
  process.env.DHAN_CLIENT_ID = '1000000123';
  process.env.DHAN_PIN = '123456';
  process.env.DHAN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
  const gg = globalThis as unknown as { __dhanToken?: string | null; __dhanExpiry?: number; __dhanMintFailedAt?: number };
  const seed = (tok: string): void => {
    gg.__dhanToken = tok;
    gg.__dhanExpiry = Date.now() + 20 * 3600e3;
    gg.__dhanMintFailedAt = 0;
    writeFileSync(process.env.DHAN_TOKEN_CACHE_FILE!, JSON.stringify({ token: tok, expiresAt: gg.__dhanExpiry }));
  };
  seed(tokA);
  run([
    { status: 400, json: { errorType: 'Order_Error', errorCode: 'DH-906', errorMessage: 'Invalid Token' } },
    { json: { accessToken: tokB } }, // the re-mint
    { json: [] }, // the retried GET
  ]);
  const healed = await lib.listOrders().catch((e) => e);
  check('read with a dead token: refreshes the token and succeeds on one retry', Array.isArray(healed) && calls.length === 3, `calls ${calls.length}`);
  check('refresh: the re-mint hit generateAccessToken, the retry carried the NEW token', calls[1]?.url.includes('auth.dhan.co/app/generateAccessToken') && calls[2]?.headers['access-token'] === tokB && calls[0]?.headers['access-token'] === tokA);
  await lib.flushTokenCache();
  check('refresh: the new token is cached in memory and on disk', gg.__dhanToken === tokB && (JSON.parse(readFileSync(process.env.DHAN_TOKEN_CACHE_FILE!, 'utf8')) as { token: string }).token === tokB);

  seed(tokA);
  run([{ status: 400, json: { errorCode: 'DH-906', errorMessage: 'Invalid Token' } }]);
  err = undefined;
  await lib.placeOrder(input).catch((e) => (err = e));
  check('order with a dead token: NOT retried (caller re-checks by correlationId), refused as definite, token dropped', calls.length === 1 && err instanceof lib.DhanApiError && !lib.isAmbiguousPlacement(err) && gg.__dhanToken == null);

  gg.__dhanToken = tokB;
  await lib.invalidateToken(tokA);
  check('a newer token minted elsewhere is NOT thrown away by a stale rejection', gg.__dhanToken === tokB);

  // A successful mint never blocks a re-mint: tokB (minted moments ago) dies too → tokC.
  const tokC = jwt(FUTURE + 33);
  run([
    { status: 400, json: { errorCode: 'DH-906', errorMessage: 'Invalid Token' } },
    { json: { accessToken: tokC } },
    { json: [] },
  ]);
  gg.__dhanToken = tokB;
  gg.__dhanExpiry = Date.now() + 20 * 3600e3;
  const again = await lib.listOrders().catch((e) => e);
  check('a token that dies right after a successful mint is re-minted at once (no local 2-min guess blocks an exit)', Array.isArray(again) && calls.length === 3 && gg.__dhanToken === tokC);

  // After a FAILED mint: one TOTP period (30s) before the next attempt.
  gg.__dhanToken = null;
  rmSync(process.env.DHAN_TOKEN_CACHE_FILE!, { force: true });
  gg.__dhanMintFailedAt = Date.now();
  run([]);
  err = undefined;
  await lib.getAccessToken().catch((e) => (err = e));
  check('after a FAILED mint, a retry inside the 30s TOTP window is refused locally (same one-time code)', err instanceof lib.DhanPreflightError && calls.length === 0);
  gg.__dhanMintFailedAt = Date.now() - 31_000;
  run([{ json: { accessToken: jwt(FUTURE + 44) } }]);
  const after = await lib.getAccessToken().catch((e) => e);
  check('after the 30s window the mint is attempted again', typeof after === 'string' && calls.length === 1);

  // A token Dhan rejected is never re-adopted — not from disk, not from env.
  const tokS = jwt(FUTURE + 55);
  process.env.DHAN_ACCESS_TOKEN = tokS;
  await lib.invalidateToken(tokS);
  gg.__dhanToken = null;
  writeFileSync(process.env.DHAN_TOKEN_CACHE_FILE!, JSON.stringify({ token: tokS, expiresAt: Date.now() + 20 * 3600e3 }));
  gg.__dhanMintFailedAt = Date.now(); // mint unavailable, so only the static/disk paths could answer
  run([]);
  err = undefined;
  const reused = await lib.getAccessToken().catch((e) => (err = e));
  check('a rejected token is not re-adopted from the disk cache or DHAN_ACCESS_TOKEN', reused !== tokS && err instanceof lib.DhanPreflightError && calls.length === 0, String((err as Error | undefined)?.message ?? reused));
  delete process.env.DHAN_ACCESS_TOKEN;

  // ── 10. Live P&L stream covers Dhan trades too (it is Fyers market data) ──
  const { isRealBrokerId } = await import('../lib/auto-trade/brokers/adapter');
  check('live stream tracks fyers AND dhan trades, never paper', isRealBrokerId('fyers') && isRealBrokerId('dhan') && !isRealBrokerId('paper'));
  const streamSrc = readFileSync(path.join(process.cwd(), 'lib', 'auto-trade', 'fyers-pnl-stream.ts'), 'utf8');
  const execSrc = readFileSync(path.join(process.cwd(), 'lib', 'auto-trade', 'execution.ts'), 'utf8');
  check('stream sync and post-fill sync both use the shared predicate (no hard-coded fyers)', streamSrc.includes('isRealBrokerId(trade.broker)') && execSrc.includes('isRealBrokerId(trade.broker)') && !/trade\.broker\s*[!=]==\s*'fyers'/.test(streamSrc + execSrc));

  if (failures > 0) {
    console.error(`\n${failures} check(s) FAILED`);
    process.exit(1);
  }
  console.log('\nAll Dhan trading-library checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
