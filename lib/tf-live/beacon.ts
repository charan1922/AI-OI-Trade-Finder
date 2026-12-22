/**
 * TF breakout beacons for one session, read from the stored market_pulse
 * captures. FAIL CLOSED: no capture → an empty map → every name fails the
 * selector's beacon check (operator, 2026-10-08: our ORB AND TF's beacon).
 */
import { parseBeacons, type TfBeacon } from '@/lib/tf-live/parse';
import { getTfLiveCaptureForDate } from '@/lib/tf-live/store';

/** Beacons from the last market_pulse capture on `date` (IST) at or before `atOrBeforeIso`. */
/** A beacon older than this vs the board it judges is stale evidence. */
export const TF_BEACON_MAX_AGE_MIN = 15;

export async function getTfBeaconsAt(date: string, atOrBeforeIso?: string): Promise<Map<string, TfBeacon>> {
  const capture = await getTfLiveCaptureForDate('market_pulse', date, atOrBeforeIso);
  if (!capture) return new Map();
  // Age gate (audit 2026-12-22): an hours-old beacon capture used to pass
  // names on evidence from a different market. Fail closed = empty map.
  const refMs = atOrBeforeIso ? Date.parse(atOrBeforeIso) : Date.now();
  const ageMin = (refMs - Date.parse(capture.capturedAt)) / 60_000;
  if (!Number.isFinite(ageMin) || ageMin > TF_BEACON_MAX_AGE_MIN || ageMin < -1) return new Map();
  return parseBeacons(capture.payload);
}
