'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { istTime, latestAtp, staleInfo, vwapSeries, type ChartBar } from '@/app/live/_lib/chart-math';

interface Resp { success: boolean; instrument: string; candles: ChartBar[]; previousClose: number | null; sessionContext: { openRangeHigh: number | null; openRangeLow: number | null; openRangeComplete: boolean }; note?: string }

export function LiveChart({ initialSymbol }: { initialSymbol: string }) {
  const [symbol, setSymbol] = useState(initialSymbol.toUpperCase());
  const [input, setInput] = useState(initialSymbol.toUpperCase());
  const [data, setData] = useState<Resp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async (sym: string) => {
    setErr(null);
    try {
      let r = await fetch(`/api/live/candles?symbol=${encodeURIComponent(sym)}&instrument=EQ`).then((x) => x.json()) as Resp;
      if (!r.candles?.length) { // EQ missing early -> FUT fallback, labelled
        const f = await fetch(`/api/live/candles?symbol=${encodeURIComponent(sym)}&instrument=FUT`).then((x) => x.json()) as Resp;
        if (f.candles?.length) r = f;
      }
      setData(r);
    } catch (e) { setErr((e as Error).message); }
  }, []);
  useEffect(() => { void load(symbol); const id = setInterval(() => void load(symbol), 60000); return () => clearInterval(id); }, [symbol, load]);

  const bars = useMemo(() => data?.candles ?? [], [data]);
  const vw = useMemo(() => vwapSeries(bars), [bars]);
  const stale = staleInfo(bars, Date.now());
  const atp = latestAtp(bars);
  const W = 960, H = 420, VH = 70, pad = 8;
  const levels = [data?.previousClose, data?.sessionContext.openRangeHigh, data?.sessionContext.openRangeLow].filter((v): v is number => v != null && v > 0);
  const hi = Math.max(...bars.map((b) => b.high), ...levels, 0), lo = Math.min(...bars.map((b) => b.low), ...levels, Infinity);
  const y = (p: number) => pad + ((hi - p) / Math.max(hi - lo, 1e-9)) * (H - VH - 2 * pad);
  const step = bars.length ? (W - 2 * pad) / bars.length : W;
  const vmax = Math.max(...bars.map((b) => b.volume), 1);
  const line = (pts: (number | null)[]) => pts.map((p, i) => p == null ? '' : `${i === 0 || pts[i - 1] == null ? 'M' : 'L'}${pad + step * (i + 0.5)},${y(p)}`).join(' ');
  const hline = (p: number | null | undefined, color: string, label: string) => p != null && p > 0 ? (
    <g key={label}><line x1={pad} x2={W - pad} y1={y(p)} y2={y(p)} stroke={color} strokeDasharray="5 4" strokeWidth="1" />
    <text x={W - pad - 2} y={y(p) - 3} textAnchor="end" fontSize="11" fill={color}>{label} {p.toFixed(2)}</text></g>) : null;

  return (
    <div className="flex flex-col gap-2">
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); setSymbol(input.trim().toUpperCase()); }}>
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Symbol e.g. RELIANCE" className="rounded bg-muted px-2 py-1.5 text-sm uppercase" />
        <button className="rounded bg-foreground px-3 py-1.5 text-sm text-background">Load</button>
        <span className="text-xs text-muted-foreground">{symbol} · 5-min · {data?.instrument ?? '—'}{data?.instrument === 'FUT' ? ' (EQ bars missing, future fallback)' : ''}</span>
        <a className="text-xs underline" target="_blank" rel="noreferrer" href={`https://in.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(symbol)}&interval=5`}>TradingView (15-min delayed)</a>
      </form>
      {err && <p className="text-sm text-red-500">{err}</p>}
      {!bars.length ? <p className="text-sm text-muted-foreground">{data?.note ?? 'No recorded bars yet for this symbol today — enrolled, backfills within one 5-min cycle.'}</p> : (
        <>
          <p className={`text-xs ${stale.stale ? 'font-semibold text-amber-500' : 'text-muted-foreground'}`}>
            Last bar {stale.lastBarTs ? istTime(stale.lastBarTs) : '—'} IST{stale.stale ? ` · STALE (${stale.ageMin?.toFixed(0)} min old)` : ''} · VWAP {vw.at(-1) != null ? vw.at(-1)!.toFixed(2) : atp != null ? `${atp.toFixed(2)} (ATP)` : 'unavailable (no volume/ATP)'} · ORB {data!.sessionContext.openRangeComplete ? 'complete' : 'partial'}
          </p>
          <svg viewBox={`0 0 ${W} ${H}`} className="w-full rounded border border-border bg-card" role="img" aria-label={`${symbol} 5 minute chart`}>
            {hline(data?.previousClose, '#888', 'Prev close')}
            {hline(data?.sessionContext.openRangeHigh, '#f59e0b', 'ORB high')}
            {hline(data?.sessionContext.openRangeLow, '#f59e0b', 'ORB low')}
            {bars.map((b, i) => { const x = pad + step * i, up = b.close >= b.open, c = up ? '#16a34a' : '#dc2626'; return (
              <g key={b.bucketTs}>
                <line x1={x + step / 2} x2={x + step / 2} y1={y(b.high)} y2={y(b.low)} stroke={c} />
                <rect x={x + step * 0.15} width={Math.max(step * 0.7, 1)} y={y(Math.max(b.open, b.close))} height={Math.max(Math.abs(y(b.open) - y(b.close)), 1)} fill={c} />
                <rect x={x + step * 0.15} width={Math.max(step * 0.7, 1)} y={H - (b.volume / vmax) * VH} height={(b.volume / vmax) * VH} fill={c} opacity="0.45" />
                {i % 6 === 0 && <text x={x} y={H - VH - 2} fontSize="10" fill="#888">{istTime(b.bucketTs)}</text>}
              </g>); })}
            <path d={line(vw)} fill="none" stroke="#7c3aed" strokeWidth="1.6" />
          </svg>
          <p className="text-[11px] text-muted-foreground">Purple = VWAP from recorded volume. Amber dashed = opening range 9:15–9:45. Grey = previous session close. Source: Fyers recorder bars in AI-OI (not TradingView).</p>
        </>)}
    </div>
  );
}
