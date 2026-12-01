/** Display helpers shared by the order-block components. All times are shown in IST. */

/** Seconds east of UTC for IST. lightweight-charts has no time-zone support, so bar times are shifted by this. */
export const IST_OFFSET_SEC = 19_800;

/** Epoch ms → lightweight-charts time (seconds, shifted so the axis reads IST). */
export const toChartTimeSec = (ms: number): number => Math.floor(ms / 1000) + IST_OFFSET_SEC;

/** lightweight-charts time (IST-shifted seconds) → epoch ms. */
export const fromChartTimeSec = (sec: number): number => (sec - IST_OFFSET_SEC) * 1000;

/** Epoch ms → "HH:MM" in IST. */
export const fmtIstTime = (ms: number): string =>
  new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });

/** "YYYY-MM-DD HH:MM:SS" (IST, as commentary rows store it) or ISO → epoch ms; NaN if unparseable. */
export const parseIstOrIso = (raw: string): number => Date.parse(raw.includes('T') ? raw : `${raw.replace(' ', 'T')}+05:30`);

/** A zone's price range for a chart label, e.g. "50,720–50,870" or "5,096.5–5,101.6" (Indian grouping, no ₹). */
export const zoneRange = (low: number, high: number): string => {
  const f = (n: number) => n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  return `${f(low)}–${f(high)}`;
};

/** ₹ with Indian digit grouping and exactly two decimals. */
export const rupee = (n: number): string =>
  `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
