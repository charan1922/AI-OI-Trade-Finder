/**
 * An answer must never claim an action it did not prepare.
 *
 * Seen 2026-12-01 10:48 IST: AI v2 wrote "Exiting ADANIGREEN 1200 PE now … (Auto; result appears below)" but its
 * steps show no propose_action call — nothing was sent. Five minutes later it said HOLD; the trade then stopped
 * out at −₹4,800. Its HAL exit four minutes earlier did call propose_action ("Prepare action · HAL") and ran.
 *
 * Pure: finds sentences that claim an exit or a stop move is happening NOW (progressive verb + "now" / "(Auto" /
 * "running now" / "result appears below" / "at market") and checks a proposal of that kind backs each one —
 * naming one of the proposed symbols when the sentence names a symbol at all. Conditional or negated wording
 * ("exit if spot closes above…", "I'm not exiting") is not a claim.
 */
import type { ActionKind } from './types';

type Claimable = Extract<ActionKind, 'exit' | 'move_stop'>;

const NOW = /\bnow\b|\(auto\b|running now|result appears below|\bat market\b/i;
const CLAIMS: Record<Claimable, RegExp> = {
  exit: /\b(exiting|closing|selling|squaring off)\b/i,
  move_stop: /\b(tightening|moving|raising|trailing|lifting|lowering)\b[^.\n]{0,40}\bstop\b/i,
};
const NEGATED = /\b(not|n't|no longer|never|won't)\s+(?:\w+\s+){0,2}(exiting|closing|selling|squaring|tightening|moving|raising|trailing|lifting|lowering)\b/i;

/** Pure: the action kinds the answer claims are happening now without a matching prepared action. */
export function unbackedActionClaims(
  answer: string,
  proposals: readonly { kind: string; symbol?: string }[]
): Claimable[] {
  const sentences = answer.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const out = new Set<Claimable>();
  for (const kind of Object.keys(CLAIMS) as Claimable[]) {
    const backing = proposals.filter((p) => p.kind === kind);
    const symbols = backing.map((p) => p.symbol).filter((s): s is string => !!s);
    for (const s of sentences) {
      if (!CLAIMS[kind].test(s) || !NOW.test(s) || NEGATED.test(s)) continue;
      if (backing.length === 0) {
        out.add(kind);
        continue;
      }
      // Proposals of this kind exist: a claim sentence must name one of their symbols (or name none at all).
      const namesProposed = symbols.some((sym) => new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(s));
      const namesAnySymbol = /\b[A-Z][A-Z0-9&-]{3,}\b/.test(s.replace(/\b(HOLD|EXIT|TIGHTEN|AUTO|BOS|CHOCH|VWAP|NIFTY)\b/g, ''));
      if (!namesProposed && namesAnySymbol) out.add(kind);
    }
  }
  return [...out];
}

const LABEL: Record<Claimable, string> = { exit: 'exit', move_stop: 'stop move' };

/** The visible correction appended when the model still claims an action it did not prepare. */
export function unbackedClaimNote(kinds: readonly Claimable[]): string {
  return `_Note from the app: no ${kinds.map((k) => LABEL[k]).join(' or ')} was actually sent — nothing changed._`;
}
