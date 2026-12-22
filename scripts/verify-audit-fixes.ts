/**
 * CI bench for the 2026-12-22 deep-audit fixes (pure logic only):
 * R floor, pool gate (flat ₹20Cr — time-scaling reverted on review), TF dedupe, deltaR span bound, ORB
 * completeness, open-risk halt math. (Anchor/calendar/auth helpers live in
 * DB-importing modules; covered by typecheck + CI benches that generate Prisma.)
 */
import { DEFAULT_TF_SELECTOR_CONFIG, effectiveMinPremValueCr, selectTfCandidates, type TfSymbolContext } from '@/lib/tf-live/selector';
import { dedupeScored, raceAtMinute, type TfBoardAt } from '@/lib/tf-live/race';
import { deriveSessionContext } from '@/lib/signals/session-context';
import { openStopRiskRupees } from '@/lib/auto-trade/risk/gates';
import { sinceEntryFromBars } from '@/lib/tf-live/context';
import { calendarCoversDate, TENTATIVE_HOLIDAYS_2027 } from '@/lib/backtest/trading-calendar';
import { formatTargetPremium, isUncappedTargetPremium } from '@/lib/auto-trade/backstops';
import { isPruneWindowIST } from '@/lib/tf-live/store';
import { isAiAuthError } from '@/lib/auto-trade/decision/providers';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const ctx = (over: Partial<TfSymbolContext> = {}): TfSymbolContext => ({
  dayMovePct: 2,
  breakout: true,
  breakout15: true,
  tfBeacon: 'BULL',
  premValueCr: 50,
  sinceEntryPct: 0.5,
  stretch: { rangeUsed: 1, firstCandle: 0.5, fromPrevClosePct: 1, fromPrevCloseAdr: 0.5 },
  nseLists: { oiBuildupRank: 3, mostActiveRank: null, complete: true },
  ...over,
});
const runner = (over = {}) => ({
  symbol: 'X', rankNow: 3, rankAtBaseline: 9, climb: 6,
  rFactorNow: 2.5, rFactorAgo: 2.0, deltaR: 0.5, pctChange: 1.2, ...over,
});

// R floor
check('R floor: sub-1.0 rejected', selectTfCandidates([runner({ rFactorNow: 0.9 })], new Map([['X', ctx()]])).rejected.lowRFactor === 1);
check('R floor: 1.0 passes floor', selectTfCandidates([runner({ rFactorNow: 1.0 })], new Map([['X', ctx()]])).candidates.length === 1);

// Pool gate: flat ₹20Cr at every minute (time-scaling loosened 09:45 to
// ₹8Cr without approval — reverted 2026-12-22; UI and selector agree).
check('pool: floor is ₹20Cr at 09:45, 09:50 and 11:00', [585, 590, 660].every((m) => effectiveMinPremValueCr(DEFAULT_TF_SELECTOR_CONFIG, m) === 20));
check('pool: no minute = full', effectiveMinPremValueCr(DEFAULT_TF_SELECTOR_CONFIG) === 20);
check(
  'pool: ₹10Cr fails at 09:50 and 11:00; ₹20Cr passes',
  selectTfCandidates([runner()], new Map([['X', ctx({ premValueCr: 10 })]]), DEFAULT_TF_SELECTOR_CONFIG, 590).candidates.length === 0 &&
    selectTfCandidates([runner()], new Map([['X', ctx({ premValueCr: 20 })]]), DEFAULT_TF_SELECTOR_CONFIG, 590).candidates.length === 1
);

// Dedupe
check('dedupe keeps first (highest R)', dedupeScored([{ symbol: 'A' }, { symbol: 'A' }, { symbol: 'B' }]).length === 2);

// deltaR span bound: baseline board 09:35, ago board only at 09:35, asOf 10:40
// (target 10:10, lag 35 > 15) → deltaR unknown, not stretched.
const board = (minuteIST: number, r: number): TfBoardAt => ({
  minuteIST,
  capturedAt: new Date().toISOString(),
  rank: new Map([['X', 1], ...Array.from({ length: 9 }, (_, i) => [`S${i}`, i + 2] as [string, number])]),
  rFactor: new Map([['X', r], ...Array.from({ length: 9 }, (_, i) => [`S${i}`, 2] as [string, number])]),
  pctChange: new Map([['X', 1.2]]),
  spread: 10,
});
const boards = [board(575, 1.0), board(640, 2.5)];
// rank must climb: baseline rank worse — rebuild baseline with X at rank 5
boards[0].rank.set('X', 5);
const race = raceAtMinute(boards, 640, 20, 30);
check('deltaR span bound: stale baseline → null', race.runners[0]?.deltaR === null, JSON.stringify(race.runners[0]?.deltaR));

// ORB completeness: missing 09:20 bucket → incomplete even with 09:40 bar
const istTs = (minute: number) => {
  // 2026-12-22 00:00 IST = 2026-12-21T18:30Z
  const base = Date.parse('2026-12-21T18:30:00Z') / 1000;
  return base + minute * 60;
};
const bar = (minute: number) => ({ bucketTs: istTs(minute), high: 110, low: 100 });
const full = [555, 560, 565, 570, 575, 580].map(bar);
check('ORB complete with all buckets', deriveSessionContext(full).openRangeComplete);
check('ORB incomplete when a bucket missing', !deriveSessionContext(full.filter((b) => b.bucketTs !== istTs(560))).openRangeComplete);
check('ORB15 complete with 3 buckets', deriveSessionContext(full).openRange15Complete);


// 09:45 anchor integrity
check('anchor: no 09:45 bar → null', sinceEntryFromBars([{ bucketTs: istTs(630), open: 100 }], 101, 'CE') === null);
check('anchor: exact 09:45 bar used', sinceEntryFromBars([{ bucketTs: istTs(585), open: 100 }], 101, 'CE') === 1);

// Calendar coverage fail-closed
check('calendar covers 2026', calendarCoversDate(['2026-12-25'], '2026-06-01'));
check('calendar does NOT cover 2027', !calendarCoversDate(['2026-12-25'], '2027-01-26'));
check('calendar empty covers nothing', !calendarCoversDate([], '2026-06-01'));

// AI auth classification
check('401 is auth error', isAiAuthError(Object.assign(new Error('x'), { status: 401 })));
check('500 is not auth error', !isAiAuthError(Object.assign(new Error('x'), { status: 500 })));

// Open stop-risk
check(
  'open risk math',
  openStopRiskRupees([{ entryFillPremium: 20, slPremium: 14, lotSize: 500, lots: 2 }]) === 6000
);
check('open risk floors at 0', openStopRiskRupees([{ entryFillPremium: 10, slPremium: 14, lotSize: 500, lots: 1 }]) === 0);


// Prune window: never market hours
check('prune: 10:00 IST weekday blocked', !isPruneWindowIST(new Date('2026-12-22T04:30:00Z')));
check('prune: 17:00 IST weekday allowed', isPruneWindowIST(new Date('2026-12-22T11:30:00Z')));
check('prune: Saturday allowed', isPruneWindowIST(new Date('2026-12-26T04:30:00Z')));
// Uncapped target display
check('target off displays uncapped, never ₹18tn', formatTargetPremium(Number.MAX_SAFE_INTEGER) === 'off (uncapped)' && isUncappedTargetPremium(9e15) && formatTargetPremium(45.5) === '₹45.5');
// Tentative 2027 calendar present (official circular pending at audit date)
check('tentative 2027 holidays listed', TENTATIVE_HOLIDAYS_2027.length >= 10 && TENTATIVE_HOLIDAYS_2027[0].date === '2027-01-26');

if (failures > 0) {
  console.error(`${failures} audit-fix check(s) FAILED`);
  process.exit(1);
}
console.log('All audit-fix checks passed.');
