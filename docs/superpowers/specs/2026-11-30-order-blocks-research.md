# Order blocks — what the sources say, and what it means on NSE

Date: 2026-11-30 · Type: research spec (no code change) · Companion to `2026-11-19-order-blocks-design.md`

This writes down what an order block is according to the best sources we could find, where those sources
disagree, what is special about Indian markets, and how our `ob-v1.0-single-candle` compares. Every fact is
tied to a source in the list at the end. Where something is our own reasoning, it says so.

---

## 1. The honest starting point: there is no official definition

- The idea comes from **ICT (Inner Circle Trader, Michael Huddleston)** and the wider "Smart Money Concepts"
  (SMC) community. ICT teaches by video. **There is no written, official ICT rulebook** we could find; every
  written definition is someone else's reading of his videos [S1–S5].
- So "order block" is **a family of rules, not one rule**. Two people can mark different zones on the same
  chart and both call it an order block. Any code version — ours included — is *one chosen variant*.
- The name implies "big institutions placed orders here". **No source proves that.** It is a story about why
  the zone might matter, not a verified fact [S10, S12].

## 2. The parts every source agrees on

1. **Bullish order block** = the last **down-close** (red) candle before a strong move **up**.
   **Bearish order block** = the last **up-close** (green) candle before a strong move **down** [S1–S5].
2. The move away must be **strong** ("displacement": big-bodied candles) [S1, S3].
3. The move must **break market structure** — close beyond a recent swing high (bullish) or swing low
   (bearish). This is the BOS (break of structure). **Without a structure break it is not an order block, just
   an opposite candle** [S1, S3, S5].
4. The zone matters when price **comes back to it later** (the retest). The idea is that price may bounce
   there in the original direction.
5. If price **goes through the zone and stays through**, the block has failed [S6, S8].

## 3. Where the sources disagree (each is a real choice we must make)

| Question | Variant A | Variant B | Who says what |
|---|---|---|---|
| Which candle? | The **last** opposite candle before the move | The opposite candle that made the **lowest low** (bullish) / highest high (bearish) in the leg | Most blogs: last [S1, S5]. "Lowest down-close" wording: [S4]. The open-source `smartmoneyconcepts` library takes the **lowest-low candle between the swing and the break, any colour** [S7] |
| One candle or several? | One candle | A **run** of consecutive opposite candles counts as one block | Both appear; ICT-derived sources allow a series [S2, S3] |
| Zone size | **Full range** (high to low, wicks included) | **Body only** (open to close) | Split. Some use body, some wick [S1, S2, S3]. LuxAlgo calls it "full range or body-only" — a refinement choice [S8] |
| Key level inside | — | **Mean threshold** = 50% of the block (usually 50% of the **body**) | ICT-derived sources; a close beyond it is read as weakness [S2, S3] |
| When is it "broken"? | **Wick** through the far edge | **Close** (or body) through the far edge | Both. LuxAlgo detector lets you choose "wick" or "close" [S6]; the Python library has a `close_mitigation` switch (body = min/max of open, close) [S7]; LuxAlgo: "acceptance through its far side" [S8] |
| Strength filter | None | Volume, volatility (ATR) filter, fair-value gap left behind | LuxAlgo SMC has an order-block volatility filter (2 methods) [S6]; Python library attaches 3-bar volume [S7]; FVG often mentioned [S1] |

**Warning — the word "mitigated" means opposite things.**
In ICT talk, "mitigation" often means price **came back into** the block (orders refilled — a good thing).
In the LuxAlgo and Python tools, "mitigated" means price **broke through** the block (it is removed or turns into a
breaker) [S6, S7]. We avoid the word and say **retested** or **invalidated**.

**Related blocks (not built, recorded for completeness)**
- **Breaker block**: a failed order block that price broke through, after a liquidity sweep. It is then watched from
  the other side. The Python library flips a broken block into a "breaker" and drops it once price passes the opposite
  edge [S7, S8].
- **Mitigation block**: like a breaker, but the swing **failed** to make a new extreme. "Sweep means breaker,
  failure means mitigation block" [S8].

## 4. What the evidence says

- **No peer-reviewed study validating order blocks was found** [S10, S11].
- Vendor backtests **disagree**. A mechanical test across 738 assets found no reliable order-block edge versus buy-and-hold [S10].
  Another found mechanical order blocks a "real but modest" signal that still did not beat buy-and-hold [S11].
  Changing one "how strong is strong" threshold moved win rates about 10 points on the same data, so **results depend
  heavily on the exact rules** [S10]. All of this is vendor work, not academic — weight it lightly.
- **The nearest real academic evidence is about support/resistance in general, not order blocks.**
  Osler (Federal Reserve Bank of New York, 2000): support/resistance levels published by six FX firms (1996–98,
  1-minute data) **did** predict where intraday trends paused, better than random levels — but the strength varied
  by firm and currency [S12]. Her 2001 follow-up explains why: stop-loss and take-profit orders cluster at
  such levels [S13]. That is the most defensible reason an order-block zone *could* matter, and it is about
  **orders clustering at known levels**, not about one candle.

**Our reading:** an order block is a precise way to draw a support/resistance zone at the start of a strong move.
That makes it reasonable **context**. Nobody has shown it is an **edge** on its own. That matches our current
advisory-only status.

## 5. What is different in Indian markets (NSE)

Most order-block teaching comes from forex and US futures. These NSE facts change how it behaves here.

### 5.1 Session and the opening candle
- **Cash market (CM) pre-open:** a call auction from 09:00 to 09:15. Order entry runs 09:00–09:08, with a
  random close in the last minute. Matching follows, then a buffer until 09:15. Normal trading runs **09:15–15:30**.
  A closing session runs 15:40–16:00 [S14, S15].
- **F&O pre-open** went live **08 Dec 2025** for **futures only** (index and stock futures, current month),
  with the same 09:00 / 09:08 (random close) / 09:15 shape. Options have no pre-open [S16, S17].
- **What it means for order blocks (our reasoning):**
  - There is **no overnight trading** in NSE stocks. Yesterday's last 5-minute candle and today's first one are not
    continuous. An order block found by "looking back N candles" can wrongly reach into yesterday. We saw this for
    real: ALKEM, 2026-11-09. That is why ours requires the origin candle to be in the **same IST session**.
  - The **09:15 candle opens at the auction price**, so it carries the overnight gap and the opening rush. It is
    often the biggest candle of the morning. A "strong candle" test will fire on it more easily than on later
    candles. Treat order blocks made by the 09:15–09:20 candle with extra caution.
  - Every zone **dies at 15:30** for intraday use. The next day opens with a gap, so yesterday's 5-minute zones
    describe a market that has moved on.

### 5.2 Tick size — zone edges are exact exchange prices
NSE circular NSE/CMTR/67133 (13 Mar 2025, effective 15 Apr 2025) [S18]:

| Stock price (₹) | Tick (₹) |
|---|---|
| below 250 | 0.01 |
| 250 – 1,000 | 0.05 |
| 1,000 – 5,000 | 0.10 |
| 5,000 – 10,000 | 0.50 |
| 10,000 – 20,000 | 1.00 |
| above 20,000 | 5.00 |

- NSE **reviews each stock's tick monthly** (based on the last trading day's close). **Stock futures use the same
  tick as the stock.** Each stock's tick is published in NSE's daily security file [S18].
- **What it means:** every tick is a whole number of paise, so comparing prices to ₹0.01 (what ours does) is never
  wrong. But a "touch" is coarse on expensive stocks. One tick on a ₹6,000 stock is ₹0.50. "Price came within one
  tick of the zone" is a different distance per stock. We do not hold per-stock ticks today, so ours compares exact
  prices only.

### 5.3 Price limits
- **F&O stocks have no fixed daily circuit.** They have a **dynamic ±10% band** that can widen in 5% steps after a
  cooling-off period, if enough trading happens at the limit [S19, S20].
- Non-F&O stocks have fixed bands (2/5/10/20%, plus no-band) set by NSE surveillance [S21]. These don't matter here:
  we only trade F&O names.
- **What it means (our reasoning):** if a stock is pinned at a band, its 5-minute candles go flat or one-sided.
  Order blocks drawn around a band hit say more about the exchange limit than about buyers and sellers.

### 5.4 Volume is real exchange volume
NSE is an exchange with a central order book, so its candle volume is real traded quantity. Spot forex, where much
SMC teaching started, is traded over the counter with no single volume figure. NSE volume still **excludes BSE**,
so it is not the whole market. **What it means:** a volume check on a block (as LuxAlgo and the Python library add
[S6, S7]) is meaningful on NSE. Ours does not use volume today.

### 5.5 "Block deal" is a different thing
A **block deal** is an exchange term: a large trade done in a separate block window. Since 08 Dec 2025 the minimum
is **₹25 crore**, priced within ±3% of the reference price, and never wider than the stock's normal band
(NSE/CMTR/71394) [S22]. It has **nothing to do with "order block"** the chart pattern. Do not mix them up in UI
text or AI prompts.

### 5.6 Draw on the stock, trade the option
We buy near-ATM **options**, but order blocks are drawn on the **underlying stock's 5-minute chart**. An option's
price also moves with time decay and implied volatility, which have nothing to do with the stock's order flow
(see the SRF 2026-07-23 case in CLAUDE.md). An order block on an option-premium chart would be measuring decay as
much as supply and demand. (Our reasoning, consistent with the existing design.)

### 5.7 The base rate
SEBI's FY25 study (published Jul 2025): about **91% of individual F&O traders had a net loss**, and their total net loss
rose 41% to ₹1,05,603 crore [S23]. Any intraday option rule, order blocks included, starts from that base rate.
That is why anything promoted from "context" to "gate" must first beat it on our own graded trades.

## 6. How our `ob-v1.0-single-candle` compares

| Choice | Sources | Ours | Note |
|---|---|---|---|
| Needs a structure break | All agree | **Yes** — close crosses an unused, confirmed 3/3 swing level | Matches |
| Strong move | "Displacement" (no number given) | Body ≥ 60% of range **and** body ≥ 1.5 × ATR(14) | Our numbers are hypotheses, not from a source |
| Which candle | Last opposite (most) / lowest-low (library) | **Last opposite colour**, within 8 bars, same session, doji excluded | Matches the majority; same-session rule is NSE-specific |
| Series of candles | Allowed by some | No — single candle | The algorithm name says so |
| Zone | Wick or body (split) | **Full wick** (high–low) | One of the two accepted variants |
| Mean threshold (50%) | ICT-derived | **Not computed** | Gap — cheap to add as a display line |
| Retest | Price comes back | First **overlap** = retested | Matches |
| Invalidation | Wick or close/body (split) | **Close** beyond far edge; a wick alone does not invalidate | One of the accepted variants (LuxAlgo "close", "acceptance through far side") |
| Volume / volatility filter | Some tools | None | Gap — NSE volume is real, so this is possible |
| Breaker / mitigation blocks | Some tools | Not built | Out of scope |
| Session expiry | (not discussed by forex-origin sources) | Expire at 15:30 | NSE-specific, correct for intraday |
| Validation | None published | Advisory only, not measured yet | Matches the evidence |

**Conclusion:** ours is a **faithful, conservative member of the family**. It uses the majority choice where
sources agree and a documented choice where they split. It adds two NSE-specific rules the forex-origin sources
lack: the same-session origin and expiry at 15:30. It makes **no claim the sources cannot support**. The main
things it does not have are the mean-threshold line, a volume filter, multi-candle blocks and breaker blocks.

## 7. Open questions for the operator (nothing is changed by this doc)

1. Should the **mean threshold (50% of body)** be shown on the chart and in the AI read? This is a display change.
2. Should order blocks made by the **09:15 opening candle** be flagged or excluded, given the auction gap (§5.1)?
3. Is a **volume check** wanted, now that we know NSE volume is meaningful (§5.4)? It would need its own measurement.
4. Before any promotion from advisory: run the measurement already planned in the 2026-11-19 design. That means pairing
   graded suggestions with the order-block read at or before entry, with no lookahead.

---

## Sources

Order-block definitions (all secondary — no primary ICT text exists online that we could find)
- [S1] priceactionlover.com — Order block: https://priceactionlover.com/learn/order-block
- [S2] ictkillzone.com — ICT order block / ICT concepts glossary: https://www.ictkillzone.com/ict-order-block , https://www.ictkillzone.com/ict-concepts
- [S3] ictradingconcepts.com — Order Block (OB): https://ictradingconcepts.com/ict/ict-order-block/
- [S4] thebacktestinglab.com — What is an order block: https://thebacktestinglab.com/g/what-is-an-order-block/
- [S5] theinnercircletraders.com (third-party, not ICT) — https://www.theinnercircletraders.com/ict-order-block/

Code-level definitions
- [S6] LuxAlgo — Smart Money Concepts (TradingView, open source) and Order Block Detector: https://www.tradingview.com/script/CnB3fSph-Smart-Money-Concepts-LUX/ , https://www.tradingview.com/script/KvGhxGxY-Order-Block-Detector-LuxAlgo
- [S7] `smartmoneyconcepts` Python library, `ob()` in `smartmoneyconcepts/smc.py` (source read 2026-11-30): https://github.com/joshyattridge/smart-money-concepts — maintainer notes it follows Flux Charts' "Volumized Order Blocks": https://github.com/joshyattridge/smart-money-concepts/issues/14
- [S8] LuxAlgo — Mitigation Block concept: https://www.luxalgo.com/library/concept/mitigation-block/

Evidence
- [S10] indicatoredge.io — Does SMC work? (vendor): https://indicatoredge.io/smart-money , https://indicatoredge.io/smart-money-research
- [S11] StatOasis — ICT backtest, what survives (vendor): https://statoasis.com/overfit/research/ict-backtest-what-survives
- [S12] Osler, C. (2000) "Support for Resistance: Technical Analysis and Intraday Exchange Rates", FRBNY Economic Policy Review 6(2): https://www.newyorkfed.org/research/epr/00v06n2/0007osle
- [S13] Osler, C. (2001) FRBNY Staff Report 125: https://www.newyorkfed.org/medialibrary/media/research/staff_reports/sr125.pdf

NSE / SEBI (primary where marked "read")
- [S14] NSE — Equity market pre-open: https://www.nseindia.com/static/products-services/equity-market-pre-open
- [S15] Zerodha support — pre-market / post-market sessions: https://support.zerodha.com/category/trading-and-markets/trading-faqs/market-sessions/articles/what-are-pre-market-and-post-market-sessions-and-orders
- [S16] NSE/FAOP/71649 (05 Dec 2025), mock + F&O pre-open live from 08 Dec 2025, "applicable for December month futures contracts (FUTIDX & FUTSTK)" — **read**: https://nsearchives.nseindia.com/content/circulars/FAOP71649.pdf
- [S17] Angel One — Pre-open session introduced in F&O: https://www.angelone.in/announcements/market/pre-open-session-introduced-in-equity-derivatives-fo
- [S18] NSE/CMTR/67133 (13 Mar 2025) tick-size revision — **read**: https://nsearchives.nseindia.com/content/circulars/CMTR67133.pdf
- [S19] Zerodha — Explainer on price band rules for F&O stocks: https://zerodha.com/z-connect/business-updates/explainer-on-new-price-band-rules-for-stocks-trading-in-the-fo-segment
- [S20] NSE circular FAOP64995 (dynamic price bands): https://nsearchives.nseindia.com/content/circulars/FAOP64995.pdf
- [S21] NSE surveillance circular, price bands effective 07 Aug 2025 (via SMIFS copy): https://www.smifs.com/files/downloads/638901088021170819_Changes%20in%20price%20bands%20from%20August%2007,%202025.pdf
- [S22] NSE/CMTR/71394 (20 Nov 2025) block trading session update — **read**: https://nsearchives.nseindia.com/content/circulars/CMTR71394.pdf
- [S23] SEBI — study on equity derivatives segment, Jul 2025: https://www.sebi.gov.in/sebi_data/attachdocs/jul-2025/1751900271726.pdf
