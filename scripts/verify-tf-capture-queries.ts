/**
 * tf_live_captures readers: same answers as the old SQL, and never a scan or a sort.
 *
 * Why this exists (2026-12-09): after the box moved to a fresh machine, /live took
 * 17-60s. The table holds ~33k rows / 1.4 GB (30 KB payloads); two query shapes read
 * all of it on every call:
 *   1. `endpoint IN (…) AND status='success' ORDER BY capturedAt DESC LIMIT 1` — no
 *      index can return two endpoints interleaved by time, so SQLite either scanned
 *      the table or sorted every payload (≈1 GB through a temp b-tree) to keep one row.
 *   2. `date(datetime(capturedAt,'+5 hours','+30 minutes')) = ?` — a function call on
 *      the column cannot use an index, so every row was tested.
 * The readers now do one indexed lookup per feed plus a capturedAt RANGE for the IST
 * day. This bench proves (a) the new readers return exactly what the old SQL returned,
 * including at the IST day boundary (18:30 UTC), and (b) the plan of the EXACT query
 * text the app runs is an index SEARCH with no TEMP B-TREE and no table SCAN.
 *
 * Isolated throwaway SQLite DB (lib/db reads process.cwd()/data/project-r.db at import,
 * so we chdir first). Runs in GitHub CI. Exit 1 on any failure.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalCwd = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), 'tf-captures-'));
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
    // Windows briefly holds the SQLite handle after disconnect; a leftover temp dir is harmless.
  }
}

type Row = { id: number; endpoint: string; capturedAt: string; payloadJson: string | null };
const ids = (rows: { id: number }[]): string => rows.map((r) => r.id).join(',');

async function main(): Promise<void> {
  const { prisma } = await import('../lib/db');
  const store = await import('../lib/tf-live/store');
  const { TF_BOARD_ENDPOINTS, TF_INDEX_ENDPOINTS, TF_RACE_ENDPOINTS, TF_RACE_ENDPOINTS_SQL, TF_INDEX_ENDPOINTS_SQL, TF_BOARD_ENDPOINTS_SQL } =
    await import('../lib/tf-live/endpoints');

  await store.getLatestTfLiveCaptures(); // creates the tables + indexes exactly as production boot does

  // ── Data: three IST days, both live feeds + two retired ones, successes and errors, with rows on
  //    BOTH sides of the IST midnight (18:30 UTC) so a boundary bug cannot hide.
  const insert = async (capturedAt: string, endpoint: string, status: string, payload: string | null) =>
    prisma.$executeRawUnsafe(
      `INSERT INTO tf_live_captures (capturedAt, endpoint, status, payloadHash, payloadJson, error) VALUES (?, ?, ?, NULL, ?, NULL)`,
      capturedAt,
      endpoint,
      status,
      payload
    );
  const days = ['2099-05-04', '2099-05-05', '2099-05-06']; // IST dates
  for (const d of days) {
    const startUtc = new Date(`${d}T00:00:00+05:30`).getTime();
    for (let i = 0; i < 24; i++) {
      const t = new Date(startUtc + i * 60 * 60 * 1000 + 17).toISOString();
      for (const ep of ['market_pulse', 'sector_scope']) await insert(t, ep, i % 7 === 3 ? 'error' : 'success', `{"p":"${d}-${ep}-${i}"}`);
      if (i % 5 === 0) await insert(t, 'all_sector', 'success', `{"legacy":"${i}"}`);
      if (i % 6 === 0) await insert(t, 'daily-index', 'success', `{"idx":"${i}"}`);
    }
  }
  // Exactly on / just around the boundary between 2099-05-04 and 2099-05-05 IST.
  const boundary = new Date('2099-05-05T00:00:00+05:30').getTime(); // 2099-05-04T18:30:00.000Z
  await insert(new Date(boundary - 1).toISOString(), 'market_pulse', 'success', '{"b":"last-ms-of-05-04"}');
  await insert(new Date(boundary).toISOString(), 'market_pulse', 'success', '{"b":"first-ms-of-05-05"}');

  check('istDayUtcBounds: from is IST midnight in UTC', store.istDayUtcBounds('2099-05-05').from === '2099-05-04T18:30:00.000Z', store.istDayUtcBounds('2099-05-05').from);
  check('istDayUtcBounds: to is 24h later', store.istDayUtcBounds('2099-05-05').to === '2099-05-05T18:30:00.000Z');

  // ── (a) same answers as the OLD SQL ─────────────────────────────────────────────────────────────
  const dateWhere = `date(datetime(capturedAt, '+5 hours', '+30 minutes')) = ?`;
  for (const d of days) {
    const oldDay = (await prisma.$queryRawUnsafe(
      `SELECT id, endpoint, capturedAt, payloadJson FROM tf_live_captures
        WHERE endpoint IN (${TF_RACE_ENDPOINTS_SQL}) AND status = 'success' AND ${dateWhere} ORDER BY capturedAt ASC, id ASC`,
      d
    )) as Row[];
    const newDay = await store.getTfSuccessesForDate(TF_RACE_ENDPOINTS, d);
    check(`day boards ${d}: identical rows and order (${oldDay.length})`, oldDay.length > 0 && ids(oldDay) === ids(newDay));

    const oldNewestBoard = (await prisma.$queryRawUnsafe(
      `SELECT id, endpoint, capturedAt, payloadJson FROM tf_live_captures
        WHERE endpoint IN (${TF_BOARD_ENDPOINTS_SQL}) AND status = 'success' AND ${dateWhere} ORDER BY capturedAt DESC LIMIT 1`,
      d
    )) as Row[];
    const newNewestBoard = await store.getNewestTfSuccess(TF_BOARD_ENDPOINTS, { date: d });
    check(`newest board ${d}: same row`, (oldNewestBoard[0]?.id ?? null) === (newNewestBoard?.id ?? null));

    const oldNewestIdx = (await prisma.$queryRawUnsafe(
      `SELECT id, endpoint, capturedAt, payloadJson FROM tf_live_captures
        WHERE endpoint IN (${TF_INDEX_ENDPOINTS_SQL}) AND status = 'success' AND ${dateWhere} ORDER BY capturedAt DESC LIMIT 1`,
      d
    )) as Row[];
    const newNewestIdx = await store.getNewestTfSuccess(TF_INDEX_ENDPOINTS, { date: d });
    check(`newest index values ${d}: same row`, (oldNewestIdx[0]?.id ?? null) === (newNewestIdx?.id ?? null));

    const oldTimes = (await prisma.$queryRawUnsafe(
      `SELECT capturedAt FROM tf_live_captures WHERE endpoint IN ('market_pulse','sector_scope') AND status = 'success' AND ${dateWhere} ORDER BY capturedAt ASC`,
      d
    )) as { capturedAt: string }[];
    const newTimes = await store.getTfCaptureTimesForDate(['market_pulse', 'sector_scope'], d);
    check(`capture times ${d}: identical`, oldTimes.map((r) => r.capturedAt).join('|') === newTimes.join('|'));

    const oldCounts = (await prisma.$queryRawUnsafe(
      `SELECT endpoint, SUM(CASE WHEN status='success' THEN 1 ELSE 0 END) AS s, SUM(CASE WHEN status='error' THEN 1 ELSE 0 END) AS e
         FROM tf_live_captures WHERE ${dateWhere} GROUP BY endpoint ORDER BY endpoint`,
      d
    )) as { endpoint: string; s: unknown; e: unknown }[];
    const newCounts = (await store.getTfCaptureCountsForDate(d)).sort((a, b) => a.endpoint.localeCompare(b.endpoint));
    check(
      `capture counts ${d}: identical`,
      oldCounts.map((r) => `${r.endpoint}:${Number(r.s)}:${Number(r.e)}`).join('|') ===
        newCounts.map((r) => `${r.endpoint}:${r.success}:${r.error}`).join('|')
    );

    // The /tf time picker: last capture AT OR BEFORE an instant, one feed.
    const at = new Date(new Date(`${d}T00:00:00+05:30`).getTime() + 7 * 3600 * 1000 + 17 + 5).toISOString();
    const oldAt = (await prisma.$queryRawUnsafe(
      `SELECT capturedAt, payloadJson FROM tf_live_captures WHERE endpoint = ? AND status = 'success' AND ${dateWhere} AND capturedAt <= ? ORDER BY capturedAt DESC LIMIT 1`,
      'market_pulse',
      d,
      at
    )) as { capturedAt: string; payloadJson: string }[];
    const newAt = await store.getTfLiveCaptureForDate('market_pulse', d, at);
    check(`capture at-or-before ${d}: same capture`, (oldAt[0]?.capturedAt ?? null) === (newAt?.capturedAt ?? null));
  }

  const oldNewestEver = (await prisma.$queryRawUnsafe(
    `SELECT id FROM tf_live_captures WHERE endpoint IN (${TF_BOARD_ENDPOINTS_SQL}) AND status = 'success' ORDER BY capturedAt DESC LIMIT 1`
  )) as { id: number }[];
  const newNewestEver = await store.getNewestTfSuccess(TF_BOARD_ENDPOINTS);
  check('newest board of any date: same row', (oldNewestEver[0]?.id ?? null) === (newNewestEver?.id ?? null));

  const oldChips = (await prisma.$queryRawUnsafe(`
    SELECT endpoint, capturedAt FROM tf_live_captures c
     WHERE capturedAt = (SELECT MAX(capturedAt) FROM tf_live_captures c2 WHERE c2.endpoint = c.endpoint) ORDER BY endpoint`)) as {
    endpoint: string;
    capturedAt: string;
  }[];
  const newChips = await store.getLatestTfLiveCaptures();
  check(
    '/tf status chips: latest capture per feed identical',
    oldChips.map((r) => `${r.endpoint}@${r.capturedAt}`).join('|') === newChips.map((r) => `${r.endpoint}@${r.capturedAt}`).join('|')
  );

  // Boundary: the last ms of 05-04 belongs to 05-04, the first ms of 05-05 to 05-05 — in BOTH forms.
  const d04 = await store.getTfSuccessesForDate(['market_pulse'], '2099-05-04');
  const d05 = await store.getTfSuccessesForDate(['market_pulse'], '2099-05-05');
  check('boundary: last ms of IST 05-04 stays in 05-04', d04.some((r) => r.payloadJson?.includes('last-ms-of-05-04')) && !d05.some((r) => r.payloadJson?.includes('last-ms-of-05-04')));
  check('boundary: first ms of IST 05-05 is in 05-05', d05.some((r) => r.payloadJson?.includes('first-ms-of-05-05')) && !d04.some((r) => r.payloadJson?.includes('first-ms-of-05-05')));
  check('an empty day returns nothing, not an error', (await store.getTfSuccessesForDate(TF_RACE_ENDPOINTS, '2099-01-01')).length === 0 && (await store.getNewestTfSuccess(TF_BOARD_ENDPOINTS, { date: '2099-01-01' })) === null);

  // ── (b) the plan of the EXACT query text the app runs ─────────────────────────────────────────
  const plan = async (sql: string, ...params: unknown[]): Promise<string> => {
    const rows = (await prisma.$queryRawUnsafe(`EXPLAIN QUERY PLAN ${sql}`, ...params)) as { detail: string }[];
    return rows.map((r) => r.detail).join(' / ');
  };
  const dayPlan = await plan(store.TF_DAY_SUCCESSES_SQL, 'market_pulse', '2099-05-04T18:30:00.000Z', '2099-05-05T18:30:00.000Z');
  const newestPlan = await plan(store.TF_NEWEST_SUCCESS_SQL, 'market_pulse', '', '9999', '9999');
  const newestDayPlan = await plan(store.TF_NEWEST_SUCCESS_SQL, 'market_pulse', '2099-05-04T18:30:00.000Z', '2099-05-05T18:30:00.000Z', '9999');
  for (const [name, p] of [
    ['day boards', dayPlan],
    ['newest (no date)', newestPlan],
    ['newest (one day)', newestDayPlan],
  ] as const) {
    check(`plan ${name}: SEARCH on the composite index`, /SEARCH .*idx_tf_live_captures_ep_status_at/.test(p), p);
    check(`plan ${name}: no TEMP B-TREE (no sort of payloads)`, !/TEMP B-TREE/i.test(p), p);
    check(`plan ${name}: no full-table SCAN`, !/\bSCAN\b/.test(p), p);
  }
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(async () => {
    try {
      const { prisma } = await import('../lib/db');
      await prisma.$disconnect();
    } catch {
      /* nothing to disconnect */
    }
    teardown();
    console.log(failures === 0 ? '\nAll tf capture query checks passed.' : `\n${failures} check(s) FAILED.`);
    process.exit(failures === 0 ? 0 : 1);
  });
