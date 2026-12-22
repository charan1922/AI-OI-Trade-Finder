/**
 * Structured self-check validation for AI entry decisions (2026-12-22).
 * The model must state confidence, invalidation and why-not-chase before an
 * entry; malformed/low-effort decisions are rejected in code, not narrated.
 * Confidence is logged for calibration (predicted vs outcome) — it is not a
 * gate threshold yet: any cutoff would be an unmeasured guess.
 */
export interface PickSelfCheck {
  confidence: number; // 0..100
  invalidation: string;
  whyNotChase: string;
}

export function validatePickSelfCheck(args: Record<string, unknown>): { ok: true; check: PickSelfCheck } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const confidence = args.confidence;
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 100)
    reasons.push('confidence must be a number 0-100 (your honest win probability for this entry)');
  const invalidation = typeof args.invalidation === 'string' ? args.invalidation.trim() : '';
  if (invalidation.length < 12) reasons.push('invalidation required: the concrete level/event that proves this trade wrong');
  const whyNotChase = typeof args.whyNotChase === 'string' ? args.whyNotChase.trim() : '';
  if (whyNotChase.length < 12) reasons.push('whyNotChase required: why this entry is not chasing an extended move');
  if (reasons.length > 0) return { ok: false, reasons };
  return { ok: true, check: { confidence: confidence as number, invalidation, whyNotChase } };
}
