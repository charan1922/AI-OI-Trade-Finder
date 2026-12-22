/**
 * Expected-value / win-probability ranking for TF candidates (2026-12-22).
 *
 * WHY: the nine selector gates decide ELIGIBILITY; until now eligible names
 * were ordered by TF's own R rank and the AI chose among them with no
 * comparable quality number. Charan's ask: fewer, higher-conviction trades —
 * surface an estimated win probability per pick so the AI (and later, data)
 * can prefer the best setup and skip mediocre ones.
 *
 * HONESTY CONTRACT: the weights below are PRIORS, not fitted coefficients.
 * The only measured cohort evidence in this repo is TF R<1.0 → −0.317R
 * (n=1603, selector.ts header) and frozen-R vs surging-R; the R floor already
 * gates the former. Everything else here ships as RANKING + SHADOW LOGGING:
 * live order stays TF order, shadowRank records what this score would have
 * picked, and calibration (predicted winProb vs outcome) decides after
 * 5–10 sessions whether it may reorder or gate. Unknown inputs score
 * neutral (0.5) and are flagged `known:false` — never fabricated.
 */

export interface EvScoreInput {
  tfRFactor: number;
  deltaR: number;
  tfClimb: number;
  premValueCr: number;
  /** Direction-aware % since 09:45; null = unrecorded. */
  sinceEntryPct: number | null;
  /** Stretch vs normal day (don't-chase inputs); null = unknown. */
  firstCandleAdr: number | null;
  fromPrevCloseAdr: number | null;
  /** Optional enrichment; null/undefined = unknown → neutral. */
  sectorMovePct?: number | null; // direction-aware sector move %
  oiBuildupPct?: number | null; // OI change % (sign vs price read by caller into oiAligned)
  oiAligned?: boolean | null; // OI build-up agrees with trade direction
  beaconAgeMin?: number | null;
  spreadPct?: number | null;
  minuteIST?: number | null;
}

export interface EvComponent {
  name: string;
  /** 0..1 component quality. */
  value: number;
  weight: number;
  known: boolean;
  detail: string;
}

export interface EvScore {
  /** 0..100 composite. */
  score: number;
  /** Prior win-probability estimate 0..1 — UNCALIBRATED until shadow data. */
  winProb: number;
  conviction: 'high' | 'medium' | 'low';
  /** Independent confirmations present (price, accumulation, beacon/pool, sector, OI). */
  confirmations: number;
  components: EvComponent[];
  /** One line the AI/operator can read. */
  read: string;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const logScale = (x: number, lo: number, hi: number) =>
  clamp01((Math.log(Math.max(x, lo)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)));

export function scoreEv(input: EvScoreInput): EvScore {
  const c: EvComponent[] = [];
  const add = (name: string, value: number, weight: number, known: boolean, detail: string) =>
    c.push({ name, value: clamp01(value), weight, known, detail });

  // Accumulation slope is the best-measured discriminator (frozen −0.286R vs
  // surging +0.474R, race.ts) — heaviest weight.
  add('deltaR', logScale(input.deltaR, 0.05, 1.5), 3, true, `ΔR +${input.deltaR.toFixed(2)}/30m`);
  add('rLevel', logScale(input.tfRFactor, 1, 6), 2, true, `TF R ${input.tfRFactor.toFixed(2)}`);
  add('climb', clamp01(input.tfClimb / 10), 1, true, `climbed ${input.tfClimb}`);
  add('pool', logScale(input.premValueCr, 20, 300), 1.5, true, `pool ₹${Math.round(input.premValueCr)}Cr`);

  // Entry timing: fresh-but-started beats extended (FORTIS/COLPAL profile).
  if (input.sinceEntryPct == null) add('timing', 0.5, 2, false, 'since-09:45 unknown');
  else {
    const s = input.sinceEntryPct;
    const v = s < 0 ? 0.25 : s <= 0.8 ? 1 - s * 0.25 : Math.max(0, 1 - (s - 0.8) * 0.7);
    add('timing', v, 2, true, `${s >= 0 ? '+' : ''}${s.toFixed(2)}% since 09:45`);
  }
  // Chase penalty from stretch (operator don't-chase evidence).
  if (input.firstCandleAdr == null || input.fromPrevCloseAdr == null)
    add('notChasing', 0.5, 2, false, 'stretch unknown');
  else {
    const v = clamp01(1 - Math.max(0, input.firstCandleAdr - 0.7) - Math.max(0, input.fromPrevCloseAdr - 1.2) * 0.6);
    add('notChasing', v, 2, true, `stretch ${input.firstCandleAdr.toFixed(2)}×/${input.fromPrevCloseAdr.toFixed(2)}× ADR`);
  }
  // Confirmation stacking: sector + OI alignment (unknown = neutral).
  if (input.sectorMovePct == null) add('sector', 0.5, 1.5, false, 'sector unknown');
  else add('sector', clamp01(0.5 + input.sectorMovePct * 0.35), 1.5, true, `sector ${input.sectorMovePct >= 0 ? '+' : ''}${input.sectorMovePct.toFixed(2)}% our way`);
  if (input.oiAligned == null) add('oi', 0.5, 1.5, false, 'OI alignment unknown');
  else add('oi', input.oiAligned ? 0.85 : 0.2, 1.5, true, input.oiAligned ? 'OI build-up agrees' : 'OI build-up against');
  if (input.beaconAgeMin == null) add('beaconFresh', 0.5, 0.75, false, 'beacon age unknown');
  else add('beaconFresh', clamp01(1 - input.beaconAgeMin / 30), 0.75, true, `beacon ${Math.round(input.beaconAgeMin)}m old`);
  if (input.spreadPct == null) add('spread', 0.5, 0.75, false, 'spread unknown');
  else add('spread', clamp01(1 - input.spreadPct / 2), 0.75, true, `spread ${input.spreadPct.toFixed(2)}%`);
  // Time-of-day: earlier in window = more runway (prior, shadow-measured).
  if (input.minuteIST == null) add('timeOfDay', 0.5, 0.75, false, 'time unknown');
  else add('timeOfDay', clamp01(1 - Math.max(0, input.minuteIST - 585) / 90), 0.75, true, `minute ${input.minuteIST}`);

  const wSum = c.reduce((a, x) => a + x.weight, 0);
  const quality = c.reduce((a, x) => a + x.value * x.weight, 0) / wSum; // 0..1
  // Map quality to a prior win probability. Anchored so a mid eligible setup
  // ≈ 0.50 and only stacked confirmations reach ~0.65; NOT fitted.
  const winProb = clamp01(0.32 + quality * 0.42);
  const confirmations = c.filter((x) => x.known && x.value >= 0.65).length;
  const conviction = winProb >= 0.58 && confirmations >= 4 ? 'high' : winProb >= 0.5 ? 'medium' : 'low';
  const weakest = [...c].filter((x) => x.known).sort((a, b) => a.value - b.value)[0];
  return {
    score: Math.round(quality * 100),
    winProb: Math.round(winProb * 1000) / 1000,
    conviction,
    confirmations,
    components: c,
    read: `EV ${Math.round(quality * 100)}/100, est. win ${(winProb * 100).toFixed(0)}% (${conviction}, ${confirmations} confirmations${weakest ? `; weakest: ${weakest.name} — ${weakest.detail}` : ''})`,
  };
}

/** Shadow ranking: symbols ordered by EV score desc; live order unchanged. */
export function shadowRank<T extends { symbol: string; ev: EvScore }>(items: T[]): Map<string, number> {
  const sorted = [...items].sort((a, b) => b.ev.score - a.ev.score || a.symbol.localeCompare(b.symbol));
  return new Map(sorted.map((x, i) => [x.symbol, i + 1]));
}
