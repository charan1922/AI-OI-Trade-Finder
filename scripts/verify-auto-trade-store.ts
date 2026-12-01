/**
 * DB round-trip checks for the auto-trade quote-snapshot store, against an
 * ISOLATED throwaway SQLite database. lib/db builds its path from
 * `process.cwd()/data/project-r.db` at import, so we chdir into a temp dir with
 * a data/ subdir BEFORE dynamically importing the store.
 *
 * Covers the integration points the pure bench cannot reach (PR#16 review):
 * the additive bidQty/askQty migration onto a table created before those
 * columns existed, that sizes round-trip, and that retention keeps only the
 * newest sessions. Also the auto_trades entry-kind columns (2026-12-01): added
 * idempotently to a table shaped like production's before them, an old row reads
 * as NOT RECORDED (never a breakout), and every kind round-trips with its zone.
 * Runs in GitHub CI. Exit 1 on any failure.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EntryKind, EntryZone } from '../lib/auto-trade/entry-kind';
import type { NewAutoQuoteSnapshot, NewTrade } from '../lib/auto-trade/store';

const originalCwd = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), 'autotrade-store-'));
mkdirSync(join(tmp, 'data'), { recursive: true });
process.chdir(tmp);

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

function teardown(): void {
  process.chdir(originalCwd);
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // Windows briefly holds the SQLite handle after disconnect; a leftover
    // temp dir is harmless, failing the run over it would not be.
  }
}

const snapshot = (over: Partial<NewAutoQuoteSnapshot> = {}): NewAutoQuoteSnapshot => ({
  tradeId: 1,
  date: '2099-05-05',
  capturedAt: '2099-05-05T04:30:00.000Z',
  source: 'guard',
  optSecurityId: '12345',
  ltp: 120,
  priceSource: 'ltp',
  bid: 119.5,
  ask: 120.5,
  bidQty: 750,
  askQty: 300,
  spreadPct: 0.8,
  slPremium: 100,
  targetPremium: 130,
  ...over,
});

async function main(): Promise<void> {
  const { prisma } = await import('../lib/db');

  // The table as it existed BEFORE bidQty/askQty — what a real in-place upgrade
  // hits. If the additive ALTER is wrong, every guard write starts failing.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE auto_quote_snapshots (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      tradeId       INTEGER NOT NULL,
      date          TEXT NOT NULL,
      capturedAt    TEXT NOT NULL,
      source        TEXT NOT NULL,
      optSecurityId TEXT NOT NULL,
      ltp           REAL NOT NULL,
      priceSource   TEXT NOT NULL,
      bid           REAL,
      ask           REAL,
      spreadPct     REAL,
      slPremium     REAL NOT NULL,
      targetPremium REAL NOT NULL
    )
  `);

  // auto_trades exactly as production holds it BEFORE the entry-kind columns: the CREATE statement plus every
  // column ALTERed in up to 2026-11-30. Frozen here on purpose — the migration must work on THIS shape.
  await prisma.$executeRawUnsafe(`
    CREATE TABLE auto_trades (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      date             TEXT NOT NULL,
      symbol           TEXT NOT NULL,
      direction        TEXT NOT NULL,
      optionType       TEXT NOT NULL,
      strike           REAL NOT NULL,
      expiryDate       TEXT NOT NULL,
      lotSize          INTEGER NOT NULL,
      lots             INTEGER NOT NULL,
      optSecurityId    TEXT NOT NULL,
      nearestListedExpiry TEXT,
      expiryRolled         INTEGER,
      expiryRollReason     TEXT,
      expiryCalendarDte    INTEGER,
      masterSyncDate       TEXT,
      mode             TEXT NOT NULL,
      broker           TEXT NOT NULL,
      status           TEXT NOT NULL,
      entrySpot        REAL NOT NULL,
      slSpot           REAL,
      targetSpot       REAL,
      entryPremium     REAL NOT NULL,
      slPremium        REAL NOT NULL,
      targetPremium    REAL NOT NULL,
      entryFillPremium REAL,
      exitFillPremium  REAL,
      exitReason       TEXT,
      aiReasonEntry    TEXT NOT NULL,
      aiReasonExit     TEXT,
      realizedPnlRupees REAL,
      proposedAt       TEXT NOT NULL,
      openedAt         TEXT,
      closedAt         TEXT,
      updatedAt        TEXT NOT NULL
    )
  `);
  for (const col of [
    'shadowEntryPremium REAL',
    'shadowExitPremium REAL',
    'shadowExitReason TEXT',
    'shadowPnlRupees REAL',
    'entryObservedSpot REAL',
    'entrySpotAgeMs INTEGER',
    'entrySpotBucketTs INTEGER',
    'entrySpotFresh INTEGER',
    'entryChangePctOpen REAL',
    'entryProgressR REAL',
    'entryRemainingRewardR REAL',
    'entryForwardRR REAL',
    'entryFreshSlSpot REAL',
    'entryFreshTargetSpot REAL',
    'entrySectorRank INTEGER',
    'entrySectorCount INTEGER',
    'entryInitialRiskPoints REAL',
    'entryObservedRiskPoints REAL',
    'shadowMfeR REAL',
    'shadowMaeR REAL',
    'approvedMaxRiskPerLotRupees REAL',
    'approvedEntryAskPremium REAL',
    'approvedStopValuePremium REAL',
    'entryRangeUsedAdr REAL',
    'entryFirstCandleAdr REAL',
    'entryFromPrevClosePct REAL',
    'entryFromPrevCloseAdr REAL',
  ]) {
    await prisma.$executeRawUnsafe(`ALTER TABLE auto_trades ADD COLUMN ${col}`);
  }
  // An open trade written before the change: no entry kind anywhere.
  await prisma.$executeRawUnsafe(
    `INSERT INTO auto_trades (date, symbol, direction, optionType, strike, expiryDate, lotSize, lots, optSecurityId,
       mode, broker, status, entrySpot, slSpot, targetSpot, entryPremium, slPremium, targetPremium, aiReasonEntry,
       proposedAt, updatedAt)
     VALUES ('2099-05-05', 'OLDROW', 'bullish', 'CE', 980, '2099-05-28', 400, 1, '777', 'paper', 'paper', 'open',
       971.5, 960, 995, 20, 15, 30, 'pre-change entry', '2099-05-05T04:55:00.000Z', '2099-05-05T04:55:00.000Z')`
  );
  const preChangeColumns = (await prisma.$queryRawUnsafe<{ name: string }[]>(`PRAGMA table_info(auto_trades)`)).map(
    (c) => c.name
  );

  const store = await import('../lib/auto-trade/store');
  await store.insertQuoteSnapshots([snapshot()]);

  const columns = new Set(
    (await prisma.$queryRawUnsafe<{ name: string }[]>(`PRAGMA table_info(auto_quote_snapshots)`)).map(
      (c) => c.name
    )
  );
  check(
    'bidQty/askQty are added to a pre-existing table',
    columns.has('bidQty') && columns.has('askQty'),
    [...columns].join(',')
  );

  const stored = await store.getQuoteSnapshotsForTrade(1);
  check(
    'displayed size round-trips through SQLite',
    stored.length === 1 && Number(stored[0].bidQty) === 750 && Number(stored[0].askQty) === 300,
    `bidQty=${stored[0]?.bidQty} askQty=${stored[0]?.askQty}`
  );

  // A stream snapshot records bid size but has no ask size — null must survive
  // as null rather than becoming 0, which would read as a real (empty) book.
  await store.insertQuoteSnapshots([
    snapshot({ tradeId: 2, source: 'fyers_stream', bidQty: 500, askQty: null }),
  ]);
  const streamRow = await store.getQuoteSnapshotsForTrade(2);
  check(
    'an unknown ask size stays null, never 0',
    streamRow.length === 1 && Number(streamRow[0].bidQty) === 500 && streamRow[0].askQty == null,
    `askQty=${streamRow[0]?.askQty}`
  );

  // Multi-row insert: the guard batches every open position in one statement,
  // so the placeholder arity has to match the column list exactly.
  await store.insertQuoteSnapshots([
    snapshot({ tradeId: 3, date: '2099-05-06' }),
    snapshot({ tradeId: 4, date: '2099-05-06' }),
    snapshot({ tradeId: 5, date: '2099-05-06' }),
  ]);
  const batched = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(*) AS n FROM auto_quote_snapshots WHERE date = '2099-05-06'`
  );
  check('a batched multi-row insert stores every row', Number(batched[0].n) === 3, `${batched[0].n} rows`);

  // Retention keeps the newest sessions only.
  for (let i = 0; i < 26; i++) {
    const day = `2099-06-${String(i + 1).padStart(2, '0')}`;
    await store.insertQuoteSnapshots([snapshot({ tradeId: 100 + i, date: day })]);
  }
  const deleted = await store.pruneQuoteSnapshots();
  const kept = await prisma.$queryRawUnsafe<{ n: number }[]>(
    `SELECT COUNT(DISTINCT date) AS n FROM auto_quote_snapshots`
  );
  check(
    'retention keeps the newest 20 sessions',
    Number(kept[0].n) === store.AUTO_QUOTE_SNAPSHOT_RETENTION_SESSIONS,
    `${kept[0].n} dates kept, ${deleted} rows deleted`
  );

  // Pruning twice must be a no-op, not a slow re-delete of the same rows.
  const secondPrune = await store.pruneQuoteSnapshots();
  check('a repeat prune deletes nothing', Number(secondPrune) === 0, `${secondPrune} rows`);

  await checkEntryKindColumns(prisma, store, preChangeColumns);

  try {
    await prisma.$disconnect();
  } catch {
    // ignore
  }
}

const NEW_ENTRY_COLUMNS = [
  'entryKind',
  'entryZoneSide',
  'entryZoneLow',
  'entryZoneHigh',
  'entryZoneRule',
  'entryZoneConfirmedAt',
  'entryTriggerCandleAt',
  'entryZoneStopSpot',
];

const newTrade = (symbol: string, over: Partial<NewTrade> = {}): NewTrade => ({
  date: '2099-05-05',
  symbol,
  direction: 'bullish',
  optionType: 'CE',
  strike: 1000,
  expiryDate: '2099-05-28',
  lotSize: 400,
  lots: 1,
  optSecurityId: `${symbol}-ID`,
  mode: 'paper',
  broker: 'paper',
  status: 'placing',
  entrySpot: 1000,
  slSpot: 990,
  targetSpot: 1020,
  entryPremium: 20,
  slPremium: 15,
  targetPremium: 30,
  aiReasonEntry: 'store bench',
  ...over,
});

async function checkEntryKindColumns(
  prisma: typeof import('../lib/db').prisma,
  store: typeof import('../lib/auto-trade/store'),
  preChangeColumns: readonly string[]
): Promise<void> {
  const columns = (await prisma.$queryRawUnsafe<{ name: string }[]>(`PRAGMA table_info(auto_trades)`)).map(
    (c) => c.name
  );
  const added = columns.filter((c) => !preChangeColumns.includes(c));
  check(
    'the migration adds exactly the 8 entry-kind columns to a production-shaped auto_trades table',
    isDeepStrictEqual(added, NEW_ENTRY_COLUMNS) && preChangeColumns.every((c) => columns.includes(c)),
    added.join(',')
  );
  const rerun = await store.addMissingTradeColumns();
  check('a second migration run adds nothing (idempotent)', rerun.length === 0, rerun.join(',') || 'no-op');

  const old = (await store.getTradesByDate('2099-05-05')).find((t) => t.symbol === 'OLDROW');
  check(
    'a row written before the change reads entryKind NULL and no zone — never a breakout',
    old != null && old.entryKind === null && old.entryZone === null,
    `entryKind=${String(old?.entryKind)} entryZone=${JSON.stringify(old?.entryZone)}`
  );
  check(
    'the old row keeps its values through the migration',
    old != null && old.entrySpot === 971.5 && old.slSpot === 960 && old.status === 'open' && old.lotSize === 400
  );
  check(
    'loose zone columns are not served — only the entryZone object',
    old != null && NEW_ENTRY_COLUMNS.slice(1).every((c) => !Object.hasOwn(old, c))
  );

  const retestZone: EntryZone = {
    side: 'bullish',
    zoneLow: 965.2,
    zoneHigh: 968.75,
    rule: null,
    zoneConfirmedAt: '10:05',
    triggerCandleAt: '10:20',
    stopSpot: 965.2,
  };
  const obZone: EntryZone = {
    side: 'bearish',
    zoneLow: 50_720,
    zoneHigh: 50_870,
    rule: '3/2',
    zoneConfirmedAt: '10:20',
    triggerCandleAt: '10:25',
    stopSpot: 50_870,
  };
  const cases: { symbol: string; kind: EntryKind | null; zone: EntryZone | null; over?: Partial<NewTrade> }[] = [
    { symbol: 'KBREAK', kind: 'breakout', zone: null },
    { symbol: 'KRETEST', kind: 'retest', zone: retestZone, over: { slSpot: 965.2 } },
    {
      symbol: 'KOB',
      kind: 'order-block',
      zone: obZone,
      over: { direction: 'bearish', optionType: 'PE', entrySpot: 50_600, slSpot: 50_870, targetSpot: 50_060 },
    },
    { symbol: 'KNULL', kind: null, zone: null },
  ];
  for (const c of cases) {
    const id = await store.insertTrade(newTrade(c.symbol, { ...c.over, entryKind: c.kind, entryZone: c.zone }));
    const back = id == null ? null : await store.getTrade(id);
    check(
      `entry kind ${String(c.kind)} round-trips with its zone`,
      back != null && back.entryKind === c.kind && isDeepStrictEqual(back.entryZone, c.zone),
      `got ${String(back?.entryKind)} ${JSON.stringify(back?.entryZone)}`
    );
  }
  // Omitting the fields (every pre-change caller and test fixture) stores NULL, not a default kind.
  const omittedId = await store.insertTrade(newTrade('KOMIT'));
  const omitted = omittedId == null ? null : await store.getTrade(omittedId);
  check(
    'an insert that omits entryKind stores NULL',
    omitted != null && omitted.entryKind === null && omitted.entryZone === null
  );
}

console.log('=== Auto-trade quote-snapshot store round-trip (isolated temp SQLite) ===\n');
main()
  .then(() => {
    teardown();
    console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    teardown();
    console.error('FAILED:', err);
    process.exit(1);
  });
