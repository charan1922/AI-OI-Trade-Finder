/**
 * Do OUR order blocks line up with TradeFinder's REAL entries? (operator 2026-12-01)
 *
 * For every trade in data/tradefinder_platform_trades.json that has an exact entry time and a full
 * day of 5-min EQ candles in backtest_equity, rebuild the order blocks with ONLY the candles that
 * had closed before his entry (the previous recorded session is warm-up for ATR/swings), once per
 * swing rule, and classify where his entry sat:
 *
 *   RETEST    the 5-min candle he bought in traded into a live zone on his side (CE: bullish zone,
 *             PE: bearish zone) — "price came back to the order block"
 *   BREAKOUT  not a retest, but a zone on his side was confirmed in the 15 min before his entry
 *   ZONE AWAY a live zone on his side exists, further away
 *   NONE      no live zone on his side at all by his entry time
 *
 * Also counts entries with an OPPOSITE live zone in the trade's path (within 1%).
 * Read-only. Spot candles only. Run: pnpm exec tsx scripts/measure-ob-vs-tf-trades.ts
 */
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { OB_DEFAULT_CONFIG, replayOrderBlocks, type ObBar, type ObConfig, type OrderBlock } from '../lib/order-blocks/engine';
import { summarizeOrderBlocks } from '../lib/order-blocks/read';

const db = new Database('data/project-r.db', { readonly: true });
const IST = 19_800_000;
const MON: Record<string, string> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
const isoDate = (s: string) => {
  const [d, m, y] = s.trim().split(/\s+/);
  return `${y}-${MON[m]}-${d.padStart(2, '0')}`;
};
/** "10:36:43 AM" / "10:20 AM" on `date` (IST) → epoch ms. */
function entryMs(date: string, t: string): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(t.trim());
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[4].toUpperCase() === 'PM') h += 12;
  return Date.parse(`${date}T${String(h).padStart(2, '0')}:${m[2]}:${m[3] ?? '00'}+05:30`);
}
const hhmm = (ms: number) => new Date(ms + IST).toISOString().slice(11, 16);

interface TfTrade {
  trade_date: string;
  stock_name: string;
  instrument_type: string;
  total_pnl: number;
  verified: boolean;
  humanReview?: boolean;
  entry_time: string | null;
}
const trades = (JSON.parse(readFileSync('data/tradefinder_platform_trades.json', 'utf8')) as { trades: TfTrade[] }).trades;

// OB_MIN_BODY_ATR overrides the breakout candle's strength rule (body ≥ k × ATR14) for every swing rule.
const BODY_ATR = process.env.OB_MIN_BODY_ATR ? Number(process.env.OB_MIN_BODY_ATR) : OB_DEFAULT_CONFIG.minBodyAtr;
const RULES: { name: string; cfg: ObConfig }[] = [
  { name: '3/3', cfg: { ...OB_DEFAULT_CONFIG, left: 3, right: 3, minBodyAtr: BODY_ATR } },
  { name: '3/2', cfg: { ...OB_DEFAULT_CONFIG, left: 3, right: 2, minBodyAtr: BODY_ATR } },
  { name: '2/2', cfg: { ...OB_DEFAULT_CONFIG, left: 2, right: 2, minBodyAtr: BODY_ATR } },
];
type Cat = 'RETEST' | 'BREAKOUT' | 'ZONE AWAY' | 'NONE' | 'NO ATR';
const CATS: Cat[] = ['RETEST', 'BREAKOUT', 'ZONE AWAY', 'NONE', 'NO ATR'];

const barsStmt = db.prepare(
  `SELECT timestamp, open, high, low, close, volume FROM backtest_equity WHERE symbol = ? AND date = ? AND open > 0 ORDER BY timestamp`
);
const prevStmt = db.prepare(`SELECT MAX(date) d FROM backtest_equity WHERE symbol = ? AND date < ?`);
const toBars = (rows: { timestamp: number; open: number; high: number; low: number; close: number; volume: number }[]): ObBar[] =>
  rows.map((r) => ({ startMs: r.timestamp * 1000, endMs: r.timestamp * 1000 + 300_000, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume ?? 0 }));

const skipped = { noEntryTime: 0, badEntryTime: 0, noCandles: 0, entryOutsideBars: 0, engineRefused: 0 };
interface Row {
  key: string;
  win: boolean;
  pnl: number;
  entry: string;
  side: 'CE' | 'PE';
  cat: Record<string, Cat>;
  against: Record<string, boolean>;
  detail: Record<string, string>;
}
const rows: Row[] = [];

for (const t of trades) {
  if (!t.entry_time) {
    skipped.noEntryTime++;
    continue;
  }
  if (t.instrument_type !== 'CE' && t.instrument_type !== 'PE') continue;
  const date = isoDate(t.trade_date);
  const eMs = entryMs(date, t.entry_time);
  if (eMs == null) {
    skipped.badEntryTime++;
    continue;
  }
  const day = toBars(barsStmt.all(t.stock_name, date) as never);
  if (day.length < 60) {
    skipped.noCandles++;
    continue;
  }
  const prevDate = (prevStmt.get(t.stock_name, date) as { d: string | null }).d;
  const prev = prevDate ? toBars(barsStmt.all(t.stock_name, prevDate) as never) : [];
  const entryBar = day.find((b) => b.startMs <= eMs && eMs < b.endMs);
  const before = [...prev, ...day.filter((b) => b.endMs <= eMs)];
  const lastClosed = before.at(-1);
  if (!entryBar || !lastClosed || lastClosed.startMs < day[0].startMs) {
    skipped.entryOutsideBars++;
    continue;
  }
  const side = t.instrument_type as 'CE' | 'PE';
  const dir = side === 'CE' ? 'bullish' : 'bearish';
  const row: Row = {
    key: `${date} ${t.stock_name} ${side}`,
    win: t.total_pnl > 0,
    pnl: t.total_pnl,
    entry: hhmm(eMs),
    side,
    cat: {},
    against: {},
    detail: {},
  };
  let refused = false;
  for (const rule of RULES) {
    let state;
    try {
      state = replayOrderBlocks(t.stock_name, 'backtest_equity', before, rule.cfg);
    } catch {
      refused = true;
      break;
    }
    const todays: OrderBlock[] = state.blocks.filter((b) => b.confirmedAtMs > day[0].startMs);
    const atrReady = (state.atr.at(-1) ?? null) !== null;
    if (!atrReady) {
      row.cat[rule.name] = 'NO ATR';
      continue;
    }
    const s = summarizeOrderBlocks(todays, dir, lastClosed.close, true);
    const live = todays.filter((b) => b.side === dir && (b.state === 'confirmed_active' || b.state === 'retested'));
    const touched = live.find((b) => entryBar.low <= b.zoneHigh && entryBar.high >= b.zoneLow);
    const fresh = live.find((b) => eMs - b.confirmedAtMs <= 15 * 60_000);
    const cat: Cat = touched ? 'RETEST' : fresh ? 'BREAKOUT' : live.length > 0 ? 'ZONE AWAY' : 'NONE';
    row.cat[rule.name] = cat;
    row.against[rule.name] = s.against != null && s.against.distancePct <= 1;
    const z = touched ?? fresh ?? (s.withTrade ? live.find((b) => b.zoneLow === s.withTrade!.zoneLow && b.zoneHigh === s.withTrade!.zoneHigh) : undefined);
    row.detail[rule.name] = z ? `${z.zoneLow}-${z.zoneHigh} @${hhmm(z.confirmedAtMs)}` : '-';
  }
  if (refused) {
    skipped.engineRefused++;
    continue;
  }
  rows.push(row);
}

const pctOf = (n: number, d: number) => (d === 0 ? '  -' : `${Math.round((n / d) * 100)}%`.padStart(4));
console.log(`Breakout candle strength: body ≥ ${BODY_ATR} × ATR14 (shipped ${OB_DEFAULT_CONFIG.minBodyAtr})`);
console.log(`TradeFinder trades: ${trades.length} · with exact entry time + full-day candles: ${rows.length}`);
console.log(`skipped: ${JSON.stringify(skipped)}`);
const wins = rows.filter((r) => r.win).length;
console.log(`his result on these: ${wins} wins / ${rows.length - wins} losses\n`);
console.log('Where his entry sat, per swing rule (share of his trades):');
console.log(`rule  ${CATS.map((c) => c.padStart(10)).join('')}   opp. zone ≤1% in path`);
for (const rule of RULES) {
  const n = (c: Cat) => rows.filter((r) => r.cat[rule.name] === c).length;
  console.log(
    `${rule.name.padEnd(5)} ${CATS.map((c) => `${String(n(c)).padStart(4)} ${pctOf(n(c), rows.length)}`.padStart(10)).join('')}   ${rows.filter((r) => r.against[rule.name]).length}`
  );
}
console.log('\nWins vs losses by category (rule → category: wins/total):');
for (const rule of RULES) {
  const parts = CATS.map((c) => {
    const rs = rows.filter((r) => r.cat[rule.name] === c);
    return `${c} ${rs.filter((r) => r.win).length}/${rs.length}`;
  });
  console.log(`${rule.name.padEnd(5)} ${parts.join(' · ')}`);
}
const diff = rows.filter((r) => new Set(RULES.map((x) => r.cat[x.name])).size > 1);
console.log(`\nTrades where the rules DISAGREE (${diff.length}):`);
for (const r of diff) {
  console.log(
    `  ${r.key.padEnd(28)} entry ${r.entry} ${r.win ? 'WIN ' : 'LOSS'} ${String(r.pnl).padStart(7)}  ` +
      RULES.map((x) => `${x.name}: ${r.cat[x.name]} ${r.detail[x.name]}`).join(' | ')
  );
}
console.log('\nEvery trade (3/3 | 3/2 | 2/2):');
for (const r of rows) {
  console.log(`  ${r.key.padEnd(28)} entry ${r.entry} ${r.win ? 'WIN ' : 'LOSS'} ${String(r.pnl).padStart(7)}  ${RULES.map((x) => `${r.cat[x.name].padEnd(9)} ${r.cat[x.name] === 'NONE' ? '' : r.detail[x.name]}`.padEnd(36)).join(' | ')}`);
}
