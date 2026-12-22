/** EV ranking + AI self-check bench (2026-12-22). Pure, no DB/network. */
import assert from 'node:assert';
import { scoreEv, shadowRank } from '../lib/tf-live/ev-score';
import { validatePickSelfCheck } from '../lib/auto-trade/decision/pick-validation';

const base = {
  tfRFactor: 3, deltaR: 0.6, tfClimb: 5, premValueCr: 120,
  sinceEntryPct: 0.4, firstCandleAdr: 0.6, fromPrevCloseAdr: 0.9,
  sectorMovePct: 0.8, oiAligned: true, beaconAgeMin: 3, spreadPct: 0.4, minuteIST: 600,
};
const strong = scoreEv(base);
const weak = scoreEv({ ...base, tfRFactor: 1.1, deltaR: 0.07, tfClimb: 0, premValueCr: 22, sectorMovePct: -0.8, oiAligned: false });
assert.ok(strong.score > weak.score, 'stacked confirmations outrank weak');
assert.ok(strong.winProb > weak.winProb && strong.winProb <= 0.75);
assert.equal(strong.conviction, 'high');

// Chase penalty: extended + stretched demotes hard.
const chase = scoreEv({ ...base, sinceEntryPct: 1.9, firstCandleAdr: 1.2, fromPrevCloseAdr: 1.9 });
assert.ok(chase.score < strong.score - 8, `chase penalty ${chase.score} vs ${strong.score}`);

// Stale beacon / wide spread demote.
const stale = scoreEv({ ...base, beaconAgeMin: 29, spreadPct: 1.9 });
assert.ok(stale.score < strong.score);

// Unknown inputs are neutral + flagged, never fabricated.
const unknown = scoreEv({ ...base, sectorMovePct: null, oiAligned: null, beaconAgeMin: null, spreadPct: null });
assert.ok(unknown.components.filter((c) => !c.known).length >= 4);
assert.ok(unknown.score < strong.score && unknown.score > weak.score);

// Shadow rank orders by score, deterministic tie-break.
const ranks = shadowRank([
  { symbol: 'BBB', ev: weak }, { symbol: 'AAA', ev: strong }, { symbol: 'CCC', ev: chase },
]);
assert.equal(ranks.get('AAA'), 1);

// AI self-check validation.
assert.equal(validatePickSelfCheck({ confidence: 62, invalidation: 'close below OR high', whyNotChase: 'only +0.4% since 09:45' }).ok, true);
assert.equal(validatePickSelfCheck({ reason: 'looks good' }).ok, false);
assert.equal(validatePickSelfCheck({ confidence: 140, invalidation: 'x'.repeat(20), whyNotChase: 'y'.repeat(20) }).ok, false);
assert.equal(validatePickSelfCheck({ confidence: 55, invalidation: 'bad', whyNotChase: 'y'.repeat(20) }).ok, false);

console.log('verify-selection-ev: all pass');
