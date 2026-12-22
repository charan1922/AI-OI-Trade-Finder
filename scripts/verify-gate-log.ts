/**
 * Gate log: the pure row builder + a real round-trip against an ISOLATED throwaway SQLite database.
 * lib/db builds its file path from process.cwd()/data/project-r.db at import, so this chdirs into a temp dir with a
 * data/ subdir BEFORE dynamically importing the store (same pattern as verify-commentary-store.ts). Runs in CI.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateLogRow } from '../lib/tf-live/gate-log';
import type { TfSymbolContext } from '../lib/tf-live/selector';

const originalCwd = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), 'gate-log-'));
mkdirSync(join(tmp, 'data'), { recursive: true });
process.chdir(tmp);

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function main(): Promise<void> {
  const { buildGateRows, recordGateObservations } = await import('../lib/tf-live/gate-log');
  const { prisma } = await import('../lib/db');
  const { GATE_ORDER } = await import('../lib/tf-live/board-view');

  // 2026-12-09 10:20 IST = 04:50 UTC.
  const nowMs = Date.parse('2026-12-09T04:50:30Z');
  const runner = (symbol: string, rankNow: number, pctChange: number | null, deltaR: number | null) => ({
    symbol, rankNow, rankAtBaseline: rankNow, climb: 0, rFactorNow: 2.5, rFactorAgo: deltaR == null ? null : 2.5 - deltaR, deltaR, pctChange,
  });
  const ctx: TfSymbolContext = {
    dayMovePct: 1.2, breakout: true, breakout15: true, tfBeacon: 'BULL', premValueCr: 55, sinceEntryPct: 0.8,
    stretch: { rangeUsed: 0.7, firstCandle: 0.6, fromPrevClosePct: 1.5, fromPrevCloseAdr: 0.9 },
    nseLists: { oiBuildupRank: 3, mostActiveRank: null, complete: true },
  };
  const rows = buildGateRows({
    date: '2026-12-09', nowMs,
    runners: [runner('AAA', 1, 1.5, 0.4), runner('BBB', 2, -1.0, 0.0), runner('CCC', 3, 0.9, null)],
    context: new Map<string, TfSymbolContext>([['AAA', ctx], ['BBB', { ...ctx, breakout: false, tfBeacon: null }]]),
    ltpBySymbol: new Map([['AAA', 100.5]]),
    picked: new Set(['AAA']), door2Eligible: new Set(['BBB']),
    boardAgeMin: 2, entryKindBySymbol: new Map([['AAA', 'breakout']]),
  }) as GateLogRow[];

  check('one row per runner', rows.length === 3);
  check('scan minute is the IST clock (10:20 = 620)', rows[0].scanMin === 620, String(rows[0].scanMin));
  check('bucket is the 5-minute floor', rows[0].bucketTs % 300 === 0);
  check('side follows TF % change', rows[0].side === 'CE' && rows[1].side === 'PE');
  check('picked / door-2 flags carried', rows[0].picked === 1 && rows[1].picked === 0 && rows[1].door2Eligible === 1);
  check('every gate in GATE_ORDER is recorded', (GATE_ORDER as readonly string[]).every((k) => k in rows[0].gates));
  check('a passing stock reads all 1s', (GATE_ORDER as readonly (keyof GateLogRow['gates'])[]).every((k) => rows[0].gates[k] === 1), JSON.stringify(rows[0].gates));
  check('a failed ORB is 0, a missing beacon is 0 (TF not flagging is an answer)', rows[1].gates.orb === 0 && rows[1].gates.beacon === 0);
  check('no context at all is NULL (unknown), never 0', rows[2].gates.pool === null && rows[2].gates.notExtended === null && rows[2].gates.climbing === null);
  check('raw inputs and price carried; missing stays NULL', rows[0].ltp === 100.5 && rows[0].poolCr === 55 && rows[2].ltp === null && rows[2].poolCr === null);

  // ── real SQLite round trip ──
  const written = await recordGateObservations(rows, nowMs);
  check('rows written', written === 3, String(written));
  const stored = (await prisma.$queryRawUnsafe(`SELECT symbol, picked, orb, pool, door2Eligible, boardAgeMin, deltaRSpanMin, door, entryKind FROM tf_gate_observations ORDER BY symbol`)) as Record<string, unknown>[];
  check('three rows stored', stored.length === 3);
  check('enrichment columns survive the round trip (31-col insert)', stored[0].door === 'breakout' && stored[0].entryKind === 'breakout' && Number(stored[0].boardAgeMin) === 2 && stored[1].door === 'order-block');
  check('flags and gates survive the round trip', Number(stored[0].picked) === 1 && Number(stored[1].orb) === 0 && stored[2].pool === null && Number(stored[1].door2Eligible) === 1);

  // A later scan in the same 5-min bucket REPLACES the row (latest wins), not duplicates it.
  await recordGateObservations(buildGateRows({
    date: '2026-12-09', nowMs: nowMs + 60_000, runners: [runner('AAA', 4, 1.5, 0.9)], context: new Map<string, TfSymbolContext>([['AAA', ctx]]),
    ltpBySymbol: new Map([['AAA', 101]]), picked: new Set(), door2Eligible: new Set(),
  }), nowMs + 60_000);
  const after = (await prisma.$queryRawUnsafe(`SELECT COUNT(*) n, MAX(rank) FILTER (WHERE symbol='AAA') r, MAX(picked) FILTER (WHERE symbol='AAA') p FROM tf_gate_observations`)) as Record<string, unknown>[];
  check('same bucket overwrites (no duplicate)', Number(after[0].n) === 3 && Number(after[0].r) === 4 && Number(after[0].p) === 0, JSON.stringify(after[0], (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));

  // A DB failure must be swallowed, never thrown into the scan.
  await prisma.$executeRawUnsafe(`DROP TABLE tf_gate_observations`);
  const failed = await recordGateObservations(rows.slice(0, 1).map((r) => ({ ...r, symbol: 'ZZZ' })), nowMs).catch(() => 'threw');
  // ensureGateLogTable memoizes, so the INSERT hits a missing table: it must return 0, not throw.
  check('a write failure returns 0 and never throws', failed === 0, String(failed));
  check('an empty list is a no-op', (await recordGateObservations([], nowMs)) === 0);

  // ── analysis (scripts/tf-gate-analysis.ts): episodes, signed moves, sole blockers ──
  const { buildEpisodes, cohortStats, soleBlockerEpisodes, summarise } = await import('./tf-gate-analysis');
  const base = Math.floor(nowMs / 1000 / 300) * 300;
  const obs = (symbol: string, side: string, offsetMin: number, ltp: number | null, gates: Record<string, number | null>, picked = 0) => ({
    date: '2026-12-09', bucketTs: base + offsetMin * 60, scanMin: 620 + offsetMin, symbol, side,
    rank: 1, ltp, picked, door2Eligible: 0,
    orb: 1, beacon: 1, pool: 1, inNseList: 1, climbing: 1, moving: 1, notExtended: 1, notChasing: 1, fresh: 1,
    ...gates,
  });
  const synthetic = [
    // AAA (CE): picked, rises 100 → 101 at +60m.
    obs('AAA', 'CE', 0, 100, {}, 1), obs('AAA', 'CE', 60, 101, {}),
    // BBB (PE): only the pool check failed; falls 200 → 196 at +60m, which is GOOD for a PE (+2%).
    obs('BBB', 'PE', 0, 200, { pool: 0 }), obs('BBB', 'PE', 60, 196, { pool: 0 }),
    // CCC: pool failed but beacon unknown — not a sole blocker, and no later price at all.
    obs('CCC', 'CE', 0, 50, { pool: 0, beacon: null }),
  ];
  const episodes = buildEpisodes(synthetic);
  check('analysis: one episode per symbol-day', episodes.length === 3, String(episodes.length));
  const bbb = episodes.find((e) => e.symbol === 'BBB');
  check('analysis: PE forward move is signed in the trade direction', bbb?.fwd60 != null && Math.abs(bbb.fwd60 - 2) < 1e-9, String(bbb?.fwd60));
  check('analysis: unpriced forward horizon stays null, never invented', episodes.find((e) => e.symbol === 'CCC')?.fwd60 === null);
  const solePool = soleBlockerEpisodes(episodes, 'pool');
  check('analysis: sole blocker needs every other gate known-pass', solePool.length === 1 && solePool[0].symbol === 'BBB');
  check('analysis: cohort stats aggregate the priced episodes', cohortStats(episodes).n === 3 && cohortStats(solePool).hit60 === 100);
  check('analysis: empty input says so instead of fabricating numbers', summarise([]).includes('No tf_gate_observations rows'));

  await prisma.$disconnect();
}

main()
  .catch((e) => {
    console.error(e);
    failures++;
  })
  .finally(() => {
    process.chdir(originalCwd);
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* temp dir cleanup is best effort */ }
    console.log(failures === 0 ? '\nALL GATE-LOG CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  });
