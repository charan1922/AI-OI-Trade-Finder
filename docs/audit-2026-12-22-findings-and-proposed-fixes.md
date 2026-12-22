# AI-OI-Trade-Finder — Deep Audit Report

**Date:** 2026-12-22 · **Code:** `charan1922/AI-OI-Trade-Finder` main @ `b54c683` (v1.87.0) · **Mode:** read-only, no prod data/passwords, nothing merged/deployed/changed.

**Coverage (honest):** repo is 522 TS/TSX/MJS files, ~98k lines (lib 47.5k, app 26.2k, scripts 19.5k, components 4.4k). Four parallel audit passes read the profit-relevant code closely: signals/gates/R-Factor ~13.5k of ~14k lines line-by-line; AI/execution ~17.8k lines; data/recorder/TF-capture in depth; history/docs/app/scripts sampled thoroughly. Not literally every line of UI/scripts was read. Live app pages were **not** re-checked in this pass (generic subagent has no live browser) — page findings below combine the 2026-12-21 read-only check with code-level root causes. Detail files: `findings-signals.md`, `findings-ai-execution.md`, `findings-data.md`, `findings-history-app.md` (same folder).

---

## Executive summary

The app is well-engineered in places (atomic order claims, correlation IDs, no blind retries, reconciliation, entry latch that never blocks exits, live double-gate, strong CI with 24 verify benches, zero TODO/FIXME in code). It is **not losing money because of one bug** — it is leaking expectancy through five compounding leaks:

1. **AI single point of failure, silently.** One dead MiMo key (2026-12-21) = zero picks all day, no fallback provider, no critical alert. Presence of a key is checked, validity never is.
2. **Risk ceiling that isn't enforced.** Per-lot stop-risk gate is OFF in every mode (incl. live); daily halt only counts realized P&L. Meanwhile winners are hard-capped (₹1,100 cash target + spot target + breakeven ratchet). Capped winners + uncapped losers is the exact opposite of the stated design and alone can turn a positive signal negative.
3. **Gate inputs can be stale/partial while gates pass.** Opening range "complete" on partial data, `deltaR` span unbounded after stalls, beacon age unbounded, quote freshness stamped but never gated, since-09:45 anchor slides after recorder gaps. False breakouts and chasing get admitted as quality entries.
4. **No absolute quality floor + wasted pick budget.** No minimum TF R-Factor (quiet-day top-10 can be in the measured −0.317R band); untradeable names (no contract/premium) and avoid-band names consume MAX_PICKS/top-10 slots.
5. **Economics measured gross.** Charges/slippage absent from auto-trade P&L, halt, target and paper fills (paper fills full-qty at bid/ask). The app can think it's profitable while net is negative, and paper results overstate live.

Plus operational risks that can zero the system: **no DB backup anywhere** (single SQLite on box volume), `tf_live_captures` growing ~29MB/day unpruned (1.4GB by Dec 9), autostop conflicting with the new TF renewal chain, holiday/expiry calendars ending Dec 2026 (fail-open in 2027), and prod box IP/AWS account id committed in CLAUDE.md/DB.md of a public repo.

**Daily-profit math, honestly:** no code change guarantees daily profit. What these fixes do is remove negative-expectancy leaks so the measured edge (gate cohorts already show e.g. sub-1.0R at −0.317R, t=−11) can actually show up net of charges. Fix order below is by expected profit impact ÷ effort.

---

## Profit levers ranked (impact / effort)

| # | Lever | Why it pays | Effort |
|---|-------|-------------|--------|
| 1 | AI provider fallback + key-validity probe + critical alert on pass failure | Recovers whole zero-pick days (2026-12-21 repeatable any day) | S–M |
| 2 | Enforce per-lot risk gate in approval/live; halt on realized+open risk | Stops single-trade blow-through of daily halt | S |
| 3 | Uncap winners / retest exit policy (remove or raise ₹1,100 cap, spot target, ratchet) via experiment | Restores payoff asymmetry the design intends | S (config) + measurement |
| 4 | Gate-input freshness: ORB completeness, deltaR span bound, beacon age, quote age, anchor integrity | Cuts false-breakout/chase entries | M |
| 5 | Absolute R floor (e.g. ≥1.0, tune from gate data) + eligibility before top-10/pick budget | Avoids measured negative cohort; stops wasting slots | S |
| 6 | Net-of-charges accounting everywhere (P&L, halt, target, paper fills + slippage) | Makes every other decision measurable in real rupees | M |
| 7 | Time-scaled premium-pool gate (₹20Cr cumulative is stricter at 09:50 than 11:00) | Recovers early entries, likely the best ones | S |
| 8 | Premium stop/target priced off ask paid, not LTP/mid | Stops/targets match executable reality | S |
| 9 | DB backup + capture pruning/dedupe + autostop/renewal reconciliation | Prevents catastrophic/zero days | M |
| 10 | Gate-log enrichment (board/beacon age, deltaR span, door, entryKind) | Makes gate tuning evidence-based instead of guesswork | S–M |

---

## Improvement backlog (problem · evidence · fix · profit impact)

### A. AI / execution
1. **MiMo 401 → silent zero picks.** Single-provider routing, no cross-provider fallback (`lib/ai-commentary/decision/providers.ts:230-242`); commentary + AI v2 MiMo-only, v2 "self-healing" retries same dead key; `hasMimo()` presence-only (`lib/env.ts:124`); pass-failure catch logs only, no critical alert (`lib/auto-trade/engine.ts:433-455`); no non-AI fallback for scanner picks. **Fix:** startup + hourly credential probe, second provider fallback, critical Telegram alert on first pass failure, deterministic-pick fallback mode. **Impact: recovers entire trading days.**
2. **Per-lot risk gate off in all modes.** `ENTRY_STOP_RISK_GATE=false` (`lib/trade-suggest/config.ts:300`), no mode branch in gates; UI/prompt still claim ₹2,500/lot ceiling; daily halt checks realized only. **Fix:** enforce in approval/live, halt on realized + open stop-risk. **Impact: caps worst day.**
3. **Prompt/code sizing mismatch.** Prompt says 2-lot sizing code-enforced (`lib/prompts/system-prompt.ts:40`); code always 1 lot (`lib/auto-trade/tools/execute.ts:323,615`). AI reasons about wrong size. **Fix:** align prompt or code.
4. **Approval broker mismatch + fail-open adapter.** Proposal stores broker, approval places on current settings broker, exits query stored venue; `off`/unknown broker falls back to real Fyers adapter (`lib/auto-trade/brokers/index.ts:19-30`). **Fix:** place on stored broker; fail closed on unknown.
5. **Winners capped, losers not.** ₹1,100 gross cash target + hard spot target (`lib/auto-trade/position-guard.ts:115`) + breakeven ratchet vs disabled downside gate. **Fix:** experiment — raise/remove caps, measure expectancy change; keep hard daily loss halt.
6. **Charges/slippage absent** from auto-trade P&L/halt/target/paper; `commissions.ts` backtest-only; paper fills full-qty at bid/ask. **Fix:** net accounting + slippage haircut in paper.
7. **Commentary validation offline only** (`eval/replay-commentary.ts`); prod stores/Telegrams/feeds back unvalidated model text. **Fix:** run contract checks in prod path.
8. **AI v2 autonomy defaults.** Background exit/move_stop AUTO by default; DB failure in `getAutoActions()` returns defaults, silently re-enabling AUTO over operator's ASK (`lib/ai-analysis-v2/background-store.ts:146`); `run_pass` hides engine AI errors. **Fix:** fail to ASK, surface errors.

### B. Signals / gates
9. **ORB complete on partial data** (`lib/signals/session-context.ts:67-70`): any bar ≥09:40 marks 30-min range final → too-narrow range → false breakouts. **Fix:** require full 09:15–09:45 bars.
10. **`deltaR` span unbounded** (`lib/tf-live/race.ts:266,358`): baseline ≤30min ago with no max gap; after stall spans 60–90min or reset board → frozen names (measured −0.286R) pass as climbing. **Fix:** bound span, reject stale baseline.
11. **No absolute R floor.** Top-10 rank gated, `rFactorNow` never; quiet-day top-10 in sub-1.0 band measured −0.317R (t=−11.12). **Fix:** floor ~1.0, tune from gate aggregates.
12. **Untradeable picks eat budget** (`lib/auto-trade/engine.ts:838-856`, oversample only +3); top-10 cut before eligibility (`lib/tf-live/race.ts:320-323`). **Fix:** eligibility/resolution before budget.
13. **Since-09:45 anchor slides** (`lib/tf-live/context.ts:59-82`): first bar ≥09:45 (maybe 10:30) treated as 09:45 price → extension understated, chasing admitted. **Fix:** require bar near 09:45 or mark unknown/fail-closed.
14. **Stale inputs ungated:** beacon age unbounded (`lib/tf-live/beacon.ts:10-13`), quote `asOf` never rejected (`engine.ts:363-369`), board-age minute-granular + future timestamps pass (`engine.ts:1207-1214`). **Fix:** max-age gates, fail-closed.
15. **Premium-pool ₹20Cr time-invariant** cumulative gate — far stricter 09:50 than 11:00, misses early entries. **Fix:** scale by elapsed session time.
16. **Nine stacked correlated gates**, several unmeasured (beacon, NSE-list, freshness); `unknown`/`spent` freshness pass despite fail-closed doctrine. **Fix:** use tf-gates aggregates to prune/keep; make unknown fail-closed or explicitly measured.
17. **Plan/pricing:** spot stop 1% floor, no max-risk cap, ATR floor disabled (`lib/trade-suggest/scoring.ts:90-133`, `config.ts:235`); OB/door stops no min-risk floor/chase cap, door-2 evidence = one trade; premium stop/target off LTP/mid not ask (`lib/trade-suggest/premiums.ts:143-169`).
18. **Measurement:** gate-log overwrites within bucket, lacks board/beacon age + deltaR span, door-1 picks only; grading includes post-exit path; `entryKind` never persisted; replay lookahead up to 4min (`lib/tf-live/context.ts:211`). **Fix before tuning gates.**

### C. Data / recorder / ops
19. **No DB backup;** single SQLite, auto-deploy prunes rollback image, no deploy lock/rollback. **Fix:** scheduled backup off-box + keep previous image.
20. **`tf_live_captures` unbounded** ~29MB/day, hash never deduped, worker retries duplicate; gate log unpruned; prune never VACUUMs; `pruneOiIntraday` zero callers.
21. **Autostop vs renewal conflict:** box off 16:30/weekends breaks ~3h TF renewal chain → daily paste returns if both on. **Fix:** keep app/worker up or exempt renewal window. (Renewal itself proved working night of 21–22 Dec: captures 00:52/04:08/07:24, live 09:26, 15/0.)
22. **Bhavcopy partial-data poisoning:** any-row-exists = done; truncated/failed parts stored permanently, no transaction/completeness proof. Heatmap stale-by-design but unbounded/unlabelled.
23. **Calendars end Dec 2026:** holiday CSV fails open from 2027; expiry calendar ends Dec 2026. **Fix now, before January.**
24. **Recorder health metric bug:** 0/168 after 11:00 + permanent amber "Waiting for first cycle" is a counter bug (priority-only counter; snapshot recording continues); health never checks cycle recency/budget latch → dead poller can read ok. 11 priority names is by design (`MAX_PRIORITY_SYMBOLS=12`, `lib/market-data/provider.ts:54`) but TF ranks 13–20 get no candles/depth.
25. **Duplicate TF symbols not deduped** → rank #8 missing/duplicate #3 (`lib/tf-live/race.ts:222`, `snapshot.ts:123`). One-line-class fix.
26. **"Illiquid" blanks structural:** no equity book in Fyers quotes; futures fallback only ≤12 priority names; non-priority rows labelled for a measurement never taken. Turnover: three provenances, unit hazards, comma-strings parse to 0.
27. **8 F&O names untracked** (missing sector in `fno_sectors.json`) — deliberate no-guess, but no alert; report in-memory only. Add sectors + alert on new names.
28. **Concurrency/rate hazards:** per-process runtime lease (split-brain recording), per-process Fyers budget (dev+prod double-spend 5,000/day), budget/429 swallowed as empty data, auth chain no timeouts, stale NSE OI (≤15min) attached as current, empty NSE payloads cached as success.
29. **Schema drift:** runtime tables missing from Prisma — `db push` could drop them. Backtest `INSERT OR IGNORE` + suffix strike match (390 matches 1390CE).

### D. App / docs / tests / history
30. **Wrong Chg% on /live:** computed from `eqQ.open` (`app/api/live/quote/route.ts:195-199`) but quote often latest 5-min candle (`lib/fyers/quote-snapshots.ts:102-110`) → shows last-bar move, not since open; prev-close % computed, never shown.
31. **MOST ACTIVE ₹0 Cr** from unguarded renderers (`tf-race-card.tsx:548`, `fyers/page.tsx:239`, `heatmap/page.tsx:109`); Most-Active-only names show wall of "—".
32. **No error/loading boundaries** (0 `error.tsx`/`loading.tsx`) across 29 client-fetched pages; orphan pages `/config`, `/replay-commentary`, `/dhan`.
33. **Secrets hygiene:** prod box IP/AWS account id in CLAUDE.md + DB.md ssh example, public repo. Scrub + rotate what's exposed.
34. **Docs stale:** README dead `/trade-suggest` route, pnpm 10 vs 12, Dockerfile stages; 4 July analysis docs (7,300+ lines) describe pre-TF system, understate safety — archive-banner them. July Tier-0 still unimplemented: backups, dead-man alerting, login rate limit, broker-side bracket stops, audit log.
35. **Tests:** no test framework; 78 scripts ~19.6k LOC; CI strong (24 benches) but `verify-auto-trade.ts` (943 lines, biggest money-path bench) manual-only, `fyers-budget-checks` never in CI. Version not stamped into image/health (package.json 0.0.1 vs tag v1.87.0).
36. **History:** 382 commits Jul 4–Dec 21, solo (379 Charan + 3 dependabot), bursty (Jul 158, Sep 8, Dec sprint); churn hotspots CLAUDE.md 67, engine.ts 52, CI 45, schema 41; 159 tags. Deferred work hides in prose (0 TODO/FIXME in code).

---

## Risks
- **Live-mode risk today:** uncapped per-trade stop-risk + realized-only halt + capped winners + gross accounting. Paper/approval first until #2/#5/#6 land and are measured.
- **Silent-failure risk:** AI key, recorder health, NSE empty-cache, heatmap staleness all fail quiet/green. Dead-man alerting is the systemic fix.
- **Data-loss risk:** no backup + unbounded DB growth + schema drift.
- **Calendar cliff:** Jan 2027 fail-open holidays/expiry.
- **Overfitting risk:** gate tuning without gate-log enrichment + aggregates = tuning on noise; door-2 already rests on one trade.

## Missing data (needed before tuning, not before fixing bugs)
- **tf-gates aggregates** (`pnpm db:pull-prod` + `pnpm analyse:tf-gates`, paste aggregates only) — decides R floor, pool-gate scaling, which of nine gates earn their place, sole-blocker cohorts.
- **Actual P&L history** (net of charges, per door/regime) — log in the Performance space; expectancy/profit-factor/drawdown currently unmeasurable from outside.
- **Live page re-check** for 2026-12-22 state (MiMo fixed? recorder today?) — needs parent agent's browser session; not done in this pass.
- Whether worker.mjs copy + final paste were done (renewal proof suggests yes/effective, unconfirmed by Charan).

## Suggested sequence
**This week (S effort, high pay):** AI probe+alert+fallback · risk gate on in live/approval · R floor · dedupe TF symbols · eligibility before budget · calendars 2027 · scrub box IP/AWS id · add 8 sectors.
**Next:** freshness gates (ORB/deltaR/beacon/quote/anchor) · net-of-charges accounting · exit-cap experiment · backup+pruning · gate-log enrichment.
**Then:** run tf-gates aggregates, tune gates on evidence, one experiment at a time in the space's Experiments tab.
