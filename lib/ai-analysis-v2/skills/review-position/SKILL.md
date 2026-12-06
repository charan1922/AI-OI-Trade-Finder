---
name: review-position
description: Use when the operator asks how an open position is doing, when a position watch fired, or on any check-in while a position is open. Decides HOLD, TIGHTEN or EXIT on the trade's idea, not only on its stop.
---

# Review an open position

## Why this exists

The auto-trader's guard exits at the stop, the target, the 15:12 square-off, and on a trend flip (a 5-min close
through the last swing against the trade after entry — BOS/CHoCH against; you never need to act on that). It does
not judge anything else about whether the idea is still alive. On 2026-10-30 INDIGO sat back inside its opening range for 40 minutes; the guard said HOLD every
pass and the loss grew. That judgement is your job.

The opposite mistake costs as much. On 2026-11-30 LUPIN's TradeFinder R-Factor rose 3.04 → 4.73 while this review read a
different (since removed) R-Factor as "money leaving", tightened the stop three times to 0.4% under price, and the trade
was shaken out at +₹1,084 two hours before the stock reached its target. A rising TF R-Factor means the money is still
there: do not tighten on a flow worry when `tf.rise30m` is positive.

## Workflow

1. `read_data` source `auto_trade_today` → the open trade: entry spot, spot stop, target, premium fill, `openedAtIST`,
   mode (paper / approval / live), and how it got in: `entryKind`, `entryZone` (`entryKindRead` says both in words).
   Quote `openedAtIST`; never convert a time yourself.
2. `get_symbol_snapshot` for the symbol → live spot, TradeFinder R-Factor (`tf`: now, rank, rise over 30 min), opening range, VWAP side. Supertrend is
   not used (removed 2026-11-30) — ignore it if the snapshot carries it. The same read carries `orderBlocks`: today's
   live order-block zones and the last two breaks of structure (`structure.latest` / `structure.previous`: BOS or
   CHoCH, up or down, the level closed through and the IST time).
3. Work out, from those two reads only:
   - R now = (spot − entry) ÷ |entry − stop|, sign by direction (a Put gains when spot falls);
   - distance to the stop in %;
   - is the entry idea still intact? Judge it by `entryKind`:
     - `"breakout"`: a long that broke the opening-range HIGH and is back below it has failed; a short that broke the
       LOW and is back above it has failed;
     - `"order-block"` or `"retest"`: the idea is the ZONE (`entryZone`). It has failed only when a 5-min candle CLOSES
       beyond the zone's far edge — below `zoneLow` for a Call, above `zoneHigh` for a Put. Price below the
       opening-range high (Call) or above the opening-range low (Put) is NOT a failure for these trades and does not
       count toward EXIT;
     - null: the kind was not recorded (opened before entry kinds were stored). Say it is unknown; price back through the opening
       range is a warning to weigh, not a certain failure;
   - Is TradeFinder's R-Factor still rising (`tf.rise30m` > 0)? Rising = money still arriving. Flat or null = say so.
   - What does structure say? The latest break the trade's way (up for a Call, down for a Put) — a BOS, or a CHoCH
     that just turned the trend the trade's way — supports holding. A CHoCH against the trade is a warning sign:
     weigh it with price and the stop, not alone. Context only (not validated); null `orderBlocks` = say so.
4. Decide one of:
   - **EXIT** — the entry idea failed (by its `entryKind`, step 3) AND one more thing agrees (TF R-Factor flat over 30 min, no
     progress since entry, a CHoCH against the trade). Propose `exit`.
   - **TIGHTEN** — the trade is working and a real level now sits behind price. Propose `move_stop` (tighten only;
     the gate refuses moves inside the 0.35% noise band).
   - **HOLD** — the idea is intact. Say what would change your mind.
5. Give the one reason that decides it first, then at most two supporting numbers.

## Rules

- Every number comes from step 1 or 2 of THIS turn.
- Say in rupees what the position is at now: (premium now − fill) × quantity, from the read.
- Exit and stop moves follow the operator's Auto / Ask switches (in Live context): say "exiting now" for Auto,
  "tap Confirm" for Ask. Never say it is done.
