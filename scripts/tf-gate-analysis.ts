/**
 * TF gate-observation analysis — READ-ONLY, local DB only, summary output only.
 *
 *   pnpm db:pull-prod            # subset now carries the last 20 sessions of tf_gate_observations
 *   pnpm analyse:tf-gates        # add --from=YYYY-MM-DD / --db=path/to.db if needed
 *
 * Why this shape:
 * - The gate log records every TF top-N stock at every 5-min scan, so raw rows are heavily
 *   autocorrelated (the same stock counted ~75x a day). Cohorts here are built from ONE episode
 *   per symbol per session — its first appearance on the board that day — so n means
 *   symbol-days, not scans.
 * - Forward moves come from the ltp recorded on later gate rows for the same symbol/session
 *   (+30m, +60m, last observation of the day), signed by the episode's side (CE up = good,
 *   PE down = good). No candles table needed, so the subset pull is enough. If a stock drops
 *   off the board, its forward price is simply missing — never invented.
 * - The number that judges a gate is its SOLE-BLOCKER cohort: episodes where that check was
 *   the only one failing. If those go on to move like the picked names, the gate may be too
 *   tight; if they go nowhere, it is earning its keep. Pass-vs-fail alone confounds every
 *   other check, so it is shown for context, not as the verdict.
 * - Output is aggregates only (no symbols, no raw rows), so the whole summary can be pasted
 *   into a chat for interpretation without sharing prod data.
 */
import Database from 'better-sqlite3';
import { GATE_LABEL, GATE_ORDER } from '../lib/tf-live/board-view';

export interface GateObservationRow {
  date: string;
  bucketTs: number;
  scanMin: number;
  symbol: string;
  side: string;
  rank: number;
  ltp: number | null;
  picked: number;
  door2Eligible: number;
  [gate: string]: string | number | null;
}

export interface Episode {
  date: string;
  symbol: string;
  side: 'CE' | 'PE';
  gates: Record<string, number | null>;
  picked: boolean;
  door2Eligible: boolean;
  /** Signed forward % move in the trade direction; null when no later price was recorded. */
  fwd30: number | null;
  fwd60: number | null;
  fwdLast: number | null;
}

export interface CohortStats {
  n: number;
  mean30: number | null;
  mean60: number | null;
  median60: number | null;
  hit60: number | null; // % of episodes with fwd60 > 0
  meanLast: number | null;
  hitLast: number | null;
}

const HORIZON_TOLERANCE_MIN = 15; // a +60m price may be the first board sighting up to 75m out

function signedPct(side: 'CE' | 'PE', from: number, to: number): number {
  const raw = (to / from - 1) * 100;
  return side === 'CE' ? raw : -raw;
}

/** PURE — collapse scans into one first-appearance episode per symbol-session, with forward moves. */
export function buildEpisodes(rows: readonly GateObservationRow[]): Episode[] {
  const byKey = new Map<string, GateObservationRow[]>();
  for (const r of rows) {
    const key = `${r.date}|${r.symbol}`;
    const list = byKey.get(key);
    if (list) list.push(r);
    else byKey.set(key, [r]);
  }

  const episodes: Episode[] = [];
  for (const list of byKey.values()) {
    const sorted = [...list].sort((a, b) => a.bucketTs - b.bucketTs);
    const first = sorted[0];
    const side = first.side === 'PE' ? 'PE' : 'CE';
    const startLtp = first.ltp != null && first.ltp > 0 ? first.ltp : null;
    const priced = sorted.filter((r) => r.ltp != null && r.ltp > 0);

    const forward = (horizonMin: number): number | null => {
      if (startLtp == null) return null;
      const target = first.bucketTs + horizonMin * 60;
      const hit = priced.find(
        (r) => r.bucketTs >= target && r.bucketTs <= target + HORIZON_TOLERANCE_MIN * 60
      );
      return hit ? signedPct(side, startLtp, hit.ltp as number) : null;
    };
    const last = priced[priced.length - 1];
    const fwdLast =
      startLtp != null && last && last.bucketTs >= first.bucketTs + 30 * 60
        ? signedPct(side, startLtp, last.ltp as number)
        : null;

    episodes.push({
      date: first.date,
      symbol: first.symbol,
      side,
      gates: Object.fromEntries(
        GATE_ORDER.map((g) => [g, typeof first[g] === 'number' ? (first[g] as number) : null])
      ),
      picked: first.picked === 1,
      door2Eligible: first.door2Eligible === 1,
      fwd30: forward(30),
      fwd60: forward(60),
      fwdLast,
    });
  }
  return episodes.sort((a, b) => a.date.localeCompare(b.date) || a.symbol.localeCompare(b.symbol));
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}
function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** PURE — aggregate one cohort. n counts episodes; each horizon uses the episodes priced for it. */
export function cohortStats(episodes: readonly Episode[]): CohortStats {
  const pick = (f: (e: Episode) => number | null) =>
    episodes.map(f).filter((v): v is number => v != null);
  const f30 = pick((e) => e.fwd30);
  const f60 = pick((e) => e.fwd60);
  const fLast = pick((e) => e.fwdLast);
  const hit = (xs: number[]) => (xs.length ? (xs.filter((v) => v > 0).length / xs.length) * 100 : null);
  return {
    n: episodes.length,
    mean30: mean(f30),
    mean60: mean(f60),
    median60: median(f60),
    hit60: hit(f60),
    meanLast: mean(fLast),
    hitLast: hit(fLast),
  };
}

/** PURE — episodes where `gate` failed and every other check passed (unknowns disqualify). */
export function soleBlockerEpisodes(episodes: readonly Episode[], gate: string): Episode[] {
  return episodes.filter(
    (e) => e.gates[gate] === 0 && GATE_ORDER.every((g) => g === gate || e.gates[g] === 1)
  );
}

const fmtPct = (v: number | null) =>
  v == null ? '   n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
const fmtHit = (v: number | null) => (v == null ? ' n/a' : `${v.toFixed(0)}%`.padStart(4));

function statsLine(label: string, s: CohortStats): string {
  return (
    `${label.padEnd(34)} n=${String(s.n).padStart(4)}  ` +
    `+30m ${fmtPct(s.mean30)}  +60m ${fmtPct(s.mean60)} (med ${fmtPct(s.median60)}, hit ${fmtHit(s.hit60)})  ` +
    `last ${fmtPct(s.meanLast)} (hit ${fmtHit(s.hitLast)})`
  );
}

export function summarise(rows: readonly GateObservationRow[]): string {
  const episodes = buildEpisodes(rows);
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  const lines: string[] = [];

  lines.push('TF GATE-OBSERVATION SUMMARY (aggregates only — safe to paste)');
  if (rows.length === 0) {
    lines.push('No tf_gate_observations rows found. Either the gate log is not deployed on prod yet,');
    lines.push('or this DB has not pulled it (pnpm db:pull-prod, subset carries the last 20 sessions).');
    return lines.join('\n');
  }
  const missingLtp = rows.filter((r) => r.ltp == null).length;
  lines.push(
    `sessions ${dates[0]}..${dates[dates.length - 1]} (${dates.length})  scans(rows) ${rows.length}  ` +
      `episodes(symbol-days) ${episodes.length}  rows missing ltp ${missingLtp} (${((missingLtp / rows.length) * 100).toFixed(0)}%)`
  );
  lines.push('Episode = first board appearance that session. Moves are signed % in the trade direction.');
  if (dates.length < 5 || episodes.length < 30) {
    lines.push('⚠ Small sample — treat every gap below as directional, not a tuning signal.');
  }
  lines.push('');
  lines.push(statsLine('ALL episodes', cohortStats(episodes)));
  lines.push(statsLine('picked at first appearance', cohortStats(episodes.filter((e) => e.picked))));
  lines.push(statsLine('not picked', cohortStats(episodes.filter((e) => !e.picked))));
  lines.push(statsLine('door-2 eligible', cohortStats(episodes.filter((e) => e.door2Eligible))));
  lines.push('');
  lines.push('Per gate — pass vs fail (context), then SOLE BLOCKER (the verdict cohort):');
  for (const gate of GATE_ORDER) {
    const pass = episodes.filter((e) => e.gates[gate] === 1);
    const fail = episodes.filter((e) => e.gates[gate] === 0);
    const unknown = episodes.length - pass.length - fail.length;
    const label = GATE_LABEL[gate];
    lines.push(
      `${label}: pass ${pass.length} / fail ${fail.length} / unknown ${unknown} ` +
        `(pass rate ${pass.length + fail.length ? ((pass.length / (pass.length + fail.length)) * 100).toFixed(0) : 'n/a'}%)`
    );
    lines.push(statsLine(`  ${label} PASS`, cohortStats(pass)));
    lines.push(statsLine(`  ${label} FAIL`, cohortStats(fail)));
    lines.push(statsLine(`  ${label} SOLE BLOCKER`, cohortStats(soleBlockerEpisodes(episodes, gate))));
  }
  lines.push('');
  lines.push('Read: a sole-blocker cohort moving like the picked names suggests that gate may be too');
  lines.push('tight; one going nowhere suggests it is filtering real junk. Small n = wait for more sessions.');
  return lines.join('\n');
}

function main(): void {
  const args = process.argv.slice(2);
  const get = (name: string, fallback: string) =>
    args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
  const dbPath = get('db', 'data/project-r.db');
  const from = get('from', '2026-12-10');

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tf_gate_observations'")
      .get();
    if (!exists) {
      console.log(summarise([]));
      return;
    }
    const gateCols = GATE_ORDER.join(', ');
    const rows = db
      .prepare(
        `SELECT date, bucketTs, scanMin, symbol, side, rank, ${gateCols}, ltp, picked, door2Eligible
           FROM tf_gate_observations WHERE date >= ? ORDER BY date, bucketTs, symbol`
      )
      .all(from) as GateObservationRow[];
    console.log(summarise(rows));
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main();
}
