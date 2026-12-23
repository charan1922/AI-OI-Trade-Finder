'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { barIndexAtMs, dayHighLow, emaSeries, istTime, latestAtp, sanePrevLevels, staleInfo, vwapSeries, type ChartBar } from '@/app/live/_lib/chart-math';

interface Sug { optionType: string; entry: number; stop: number | null; target: number | null; suggestedAt: string }
interface Resp { success: boolean; instrument: string; date?: string; candles: ChartBar[]; previousClose: number | null; previousHigh?: number | null; previousLow?: number | null; previousSessionDate?: string | null; previousLevelsSource?: string | null; suggestion?: Sug | null; sessionContext: { openRangeHigh: number | null; openRangeLow: number | null; openRangeComplete: boolean }; note?: string }
interface Ob { id: string; side: 'bullish' | 'bearish'; zoneLow: number; zoneHigh: number; originStartMs: number; state: string }
interface Bos { kind: string; side: string; price: number; fromMs: number; toMs: number }
interface ObResp { success: boolean; data?: { blocks: Ob[]; variantBlocks?: Ob[]; bos?: Bos[]; atrReady: boolean; label: string } }

const TOGGLES = ['VWAP', 'EMA', 'ORB', 'Order blocks', 'Prev day', 'Day H/L', 'Suggestion'] as const;
type Toggle = typeof TOGGLES[number];

export function LiveChart({ initialSymbol }: { initialSymbol: string }) {
  const [symbol, setSymbol] = useState(initialSymbol.toUpperCase());
  const [input, setInput] = useState(initialSymbol.toUpperCase());
  const [data, setData] = useState<Resp | null>(null);
  const [ob, setOb] = useState<ObResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hover, setHover] = useState<number | null>(null);
  const [recent, setRecent] = useState<string[]>([]);
  const [climbers, setClimbers] = useState<string[]>([]);
  const [on, setOn] = useState<Record<Toggle, boolean>>({ VWAP: true, EMA: true, ORB: true, 'Order blocks': true, 'Prev day': true, 'Day H/L': true, Suggestion: true });
  const [now, setNow] = useState(0);
  const svgRef = useRef<SVGSVGElement>(null);
  // The chart is drawn at the box's real pixel size so it fills the space left
  // on screen (no page scroll) and its text stays the same size at any width.
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    if (!box) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(box);
    return () => ro.disconnect();
  }, [box]);

  useEffect(() => {
    // Deferred a tick per the repo's set-state-in-effect pattern (login page).
    const kick = setTimeout(() => { try { setRecent(JSON.parse(localStorage.getItem('chart-recent') ?? '[]')); } catch { /* ignore */ } }, 0);
    fetch('/api/tf/race', { cache: 'no-store' }).then((r) => r.json()).then((j) => {
      const rows = j?.board ?? j?.climbed ?? [];
      if (Array.isArray(rows)) setClimbers(rows.map((r: { symbol?: string }) => r.symbol).filter(Boolean).slice(0, 8) as string[]);
    }).catch(() => {});
    return () => clearTimeout(kick);
  }, []);

  const pick = useCallback((sym: string) => { const s = sym.trim().toUpperCase(); if (!s) return; setSymbol(s); setInput(s); setHover(null); setLoading(true);
    setRecent((prev) => { const next = [s, ...prev.filter((x) => x !== s)].slice(0, 6); try { localStorage.setItem('chart-recent', JSON.stringify(next)); } catch { /* ignore */ } return next; });
    window.history.replaceState(null, '', `/chart?symbol=${encodeURIComponent(s)}`); }, []);

  const load = useCallback(async (sym: string) => {
    try {
      let r = await fetch(`/api/live/candles?symbol=${encodeURIComponent(sym)}&instrument=EQ`, { cache: 'no-store' }).then((x) => x.json()) as Resp;
      if (!r.candles?.length) { const f = await fetch(`/api/live/candles?symbol=${encodeURIComponent(sym)}&instrument=FUT`, { cache: 'no-store' }).then((x) => x.json()) as Resp; if (f.candles?.length) r = f; }
      setData(r); setErr(null);
      const date = r.date ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      setOb(await fetch(`/api/order-blocks?symbol=${encodeURIComponent(sym)}&date=${date}`, { cache: 'no-store' }).then((x) => x.json()).catch(() => null));
    } catch (e) { setErr((e as Error).message); } finally { setLoading(false); setNow(Date.now()); }
  }, []);
  useEffect(() => {
    // Deferred a tick per the repo's set-state-in-effect pattern (login page):
    // load() settles state in finally, which the rule traces into the effect.
    const kick = setTimeout(() => void load(symbol), 0);
    const id = setInterval(() => void load(symbol), 60000);
    return () => { clearTimeout(kick); clearInterval(id); };
  }, [symbol, load]);

  const bars = useMemo(() => data?.candles ?? [], [data]);
  const vw = useMemo(() => vwapSeries(bars), [bars]);
  const ema9 = useMemo(() => emaSeries(bars, 9), [bars]);
  const ema21 = useMemo(() => emaSeries(bars, 21), [bars]);
  const stale = staleInfo(bars, now); const atp = latestAtp(bars); const dhl = dayHighLow(bars);
  const blocks = [...(ob?.data?.blocks ?? []), ...(ob?.data?.variantBlocks ?? [])].filter((b) => b.state !== 'invalidated' && b.state !== 'expired');
  const prev = sanePrevLevels(bars, { previousClose: data?.previousClose ?? null, previousHigh: data?.previousHigh ?? null, previousLow: data?.previousLow ?? null });
  const last = bars.at(-1); const pct = last && prev.previousClose ? ((last.close - prev.previousClose) / prev.previousClose) * 100 : null;

  const W = size.w || 960, H = size.h || 440, VH = Math.min(64, Math.round(H * 0.15)), padL = 8, padR = 64, padT = 26, axisH = 18; // padT leaves room for the hover readout
  const plotH = H - VH - axisH - padT;
  const levels = [prev.previousClose, on['Prev day'] ? prev.previousHigh : null, on['Prev day'] ? prev.previousLow : null,
    on.ORB ? data?.sessionContext.openRangeHigh : null, on.ORB ? data?.sessionContext.openRangeLow : null,
    on['Day H/L'] ? dhl.high : null, on['Day H/L'] ? dhl.low : null,
    on.Suggestion ? data?.suggestion?.entry : null, on.Suggestion ? data?.suggestion?.stop : null, on.Suggestion ? data?.suggestion?.target : null,
    ...(on['Order blocks'] ? blocks.flatMap((b) => [b.zoneLow, b.zoneHigh]) : [])].filter((v): v is number => v != null && v > 0);
  const hi = Math.max(...bars.map((b) => b.high), ...levels, 0), lo = Math.min(...bars.map((b) => b.low), ...levels, Infinity);
  const y = (p: number) => padT + ((hi - p) / Math.max(hi - lo, 1e-9)) * plotH;
  const step = bars.length ? (W - padL - padR) / bars.length : W;
  const x = (i: number) => padL + step * (i + 0.5);
  const vmax = Math.max(...bars.map((b) => b.volume), 1);
  const line = (pts: (number | null)[]) => pts.map((p, i) => p == null ? '' : `${i === 0 || pts[i - 1] == null ? 'M' : 'L'}${x(i)},${y(p)}`).join(' ');
  const hline = (p: number | null | undefined, color: string, label: string, dash = '5 4') => p != null && p > 0 ? (
    <g key={label}><line x1={padL} x2={W - padR} y1={y(p)} y2={y(p)} stroke={color} strokeDasharray={dash} strokeWidth="1" />
    <text x={W - padR + 4} y={y(p) + 3} fontSize="10" fill={color}>{label} {p.toFixed(2)}</text></g>) : null;
  const ticks = bars.length && hi > lo ? Array.from({ length: 6 }, (_, i) => lo + ((hi - lo) * i) / 5) : [];
  const hb = hover != null ? bars[hover] : null;

  const onMove = (e: React.PointerEvent) => { const rect = svgRef.current?.getBoundingClientRect(); if (!rect || !bars.length) return;
    const px = ((e.clientX - rect.left) / rect.width) * W; const i = Math.floor((px - padL) / step); setHover(Math.max(0, Math.min(bars.length - 1, i))); };

  const chip = (s: string) => <button key={s} onClick={() => pick(s)} className={`rounded-full border px-2.5 py-1 text-xs ${s === symbol ? 'bg-foreground text-background' : 'border-border'}`}>{s}</button>;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); pick(input); }}>
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Search symbol e.g. RELIANCE" aria-label="Symbol search" className="min-w-44 flex-1 rounded bg-muted px-3 py-2 text-sm uppercase sm:flex-none" />
        <button className="rounded bg-foreground px-4 py-2 text-sm text-background">Load</button>
        <span className="text-sm font-semibold">{symbol} {last ? last.close.toFixed(2) : ''} {pct != null && <span className={pct >= 0 ? 'text-green-500' : 'text-red-500'}>{pct >= 0 ? '+' : ''}{pct.toFixed(2)}%</span>}{prev.unadjusted && <span className="ml-1 text-xs font-normal text-amber-500">prev day unadjusted — extreme levels/% hidden</span>}{data?.previousSessionDate && <span className="ml-1 text-xs font-normal text-muted-foreground">prev {data.previousSessionDate}{data.previousLevelsSource === 'recorded' ? ' (recorded bars)' : ''}</span>}</span>
        <span className="text-xs text-muted-foreground">5-min · {data?.instrument ?? '—'}{data?.instrument === 'FUT' ? ' (EQ missing, FUT fallback)' : ''}</span>
        <a className="text-xs underline" target="_blank" rel="noreferrer" href={`https://in.tradingview.com/chart/?symbol=NSE%3A${encodeURIComponent(symbol)}&interval=5`}>TradingView (15-min delayed)</a>
      </form>
      {(climbers.length > 0 || recent.length > 0) && <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        {climbers.length > 0 && <><span>Top climbers:</span>{climbers.map(chip)}</>}
        {recent.length > 0 && <><span className="ml-2">Recent:</span>{recent.map(chip)}</>}
      </div>}
      <div className="flex flex-wrap gap-1.5">{TOGGLES.map((t) => <button key={t} aria-pressed={on[t]} onClick={() => setOn((p) => ({ ...p, [t]: !p[t] }))}
        className={`rounded-full px-2.5 py-1 text-xs ${on[t] ? 'bg-foreground text-background' : 'border border-border text-muted-foreground'}`}>{t}</button>)}</div>
      {err && <p className="rounded border border-red-500/40 p-2 text-sm text-red-500">Error: {err}</p>}
      {loading && !bars.length ? <p className="p-6 text-center text-sm text-muted-foreground">Loading {symbol} chart…</p>
      : !bars.length ? <p className="rounded border border-border p-4 text-sm text-muted-foreground">{data?.note ?? `No recorded bars yet for ${symbol} today — enrolled, backfills within one 5-min cycle.`}</p>
      : (<>
          <p className={`text-xs ${stale.stale ? 'font-semibold text-amber-500' : 'text-muted-foreground'}`}>
            Last bar {stale.lastBarTs ? istTime(stale.lastBarTs) : '—'} IST{stale.stale ? ` · STALE (${stale.ageMin?.toFixed(0)} min old)` : ' · live'} · VWAP {vw.at(-1) != null ? vw.at(-1)!.toFixed(2) : atp != null ? `${atp.toFixed(2)} (ATP)` : 'unavailable'} · EMA9 {ema9.at(-1)?.toFixed(2) ?? '—'} · EMA21 {ema21.at(-1)?.toFixed(2) ?? '—'} · ORB {data!.sessionContext.openRangeComplete ? 'complete' : 'partial'} · Order blocks {blocks.length}{ob?.data && !ob.data.atrReady ? ' (ATR warming up)' : ''}
          </p>
          <div ref={setBox} className="relative min-h-[220px] flex-1 overflow-hidden rounded border border-border bg-card">
          <div className="pointer-events-none absolute left-2 top-1 z-10 rounded bg-card/85 px-1.5 py-0.5 text-xs tabular-nums">{hb ? `${istTime(hb.bucketTs)} IST · O ${hb.open.toFixed(2)} H ${hb.high.toFixed(2)} L ${hb.low.toFixed(2)} C ${hb.close.toFixed(2)} · Vol ${hb.volume.toLocaleString('en-IN')} · VWAP ${vw[hover!]?.toFixed(2) ?? '—'} · EMA9 ${ema9[hover!]?.toFixed(2) ?? '—'} EMA21 ${ema21[hover!]?.toFixed(2) ?? '—'}` : 'Hover / tap chart for OHLCV + VWAP'}</div>
          <svg ref={svgRef} width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="absolute inset-0 touch-pan-y" role="img" aria-label={`${symbol} 5 minute chart`}
            onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)}>
            {ticks.map((p) => <g key={p}><line x1={padL} x2={W - padR} y1={y(p)} y2={y(p)} stroke="#888" strokeOpacity="0.15" /><text x={W - padR + 4} y={y(p) + 3} fontSize="10" fill="#888">{p.toFixed(2)}</text></g>)}
            {on['Order blocks'] && blocks.map((b) => { const i0 = barIndexAtMs(bars, b.originStartMs); const bull = b.side === 'bullish'; return (
              <g key={b.id}><rect x={padL + step * i0} width={W - padR - padL - step * i0} y={y(b.zoneHigh)} height={Math.max(y(b.zoneLow) - y(b.zoneHigh), 2)} fill={bull ? '#16a34a' : '#dc2626'} opacity="0.14" />
              <text x={padL + step * i0 + 3} y={y(b.zoneHigh) - 3} fontSize="10" fill={bull ? '#16a34a' : '#dc2626'}>{bull ? 'Bull OB' : 'Bear OB'} {b.state === 'retested' ? '(retested)' : ''}</text></g>); })}
            {on['Order blocks'] && (ob?.data?.bos ?? []).map((b, i) => <g key={i}><line x1={x(barIndexAtMs(bars, b.fromMs))} x2={x(barIndexAtMs(bars, b.toMs))} y1={y(b.price)} y2={y(b.price)} stroke={b.side === 'bullish' ? '#16a34a' : '#dc2626'} strokeWidth="1.4" />
              <text x={x(barIndexAtMs(bars, b.toMs))} y={y(b.price) - 3} fontSize="9" fill={b.side === 'bullish' ? '#16a34a' : '#dc2626'}>{b.kind}</text></g>)}
            {hline(prev.previousClose, '#888', 'Prev close')}
            {on['Prev day'] && hline(prev.previousHigh, '#0ea5e9', 'Prev high')}
            {on['Prev day'] && hline(prev.previousLow, '#0ea5e9', 'Prev low')}
            {on.ORB && hline(data?.sessionContext.openRangeHigh, '#f59e0b', 'ORB high')}
            {on.ORB && hline(data?.sessionContext.openRangeLow, '#f59e0b', 'ORB low')}
            {on['Day H/L'] && hline(dhl.high, '#a3a3a3', 'Day high', '2 3')}
            {on['Day H/L'] && hline(dhl.low, '#a3a3a3', 'Day low', '2 3')}
            {on.Suggestion && data?.suggestion && <>{hline(data.suggestion.entry, '#2563eb', `Entry ${data.suggestion.optionType}`, '8 3')}{hline(data.suggestion.stop, '#dc2626', 'Stop', '8 3')}{hline(data.suggestion.target, '#16a34a', 'Target', '8 3')}</>}
            {bars.map((b, i) => { const bx = padL + step * i, up = b.close >= b.open, c = up ? '#16a34a' : '#dc2626'; return (
              <g key={b.bucketTs}>
                <line x1={x(i)} x2={x(i)} y1={y(b.high)} y2={y(b.low)} stroke={c} />
                <rect x={bx + step * 0.15} width={Math.max(step * 0.7, 1)} y={y(Math.max(b.open, b.close))} height={Math.max(Math.abs(y(b.open) - y(b.close)), 1)} fill={c} />
                <rect x={bx + step * 0.15} width={Math.max(step * 0.7, 1)} y={H - axisH - (b.volume / vmax) * VH} height={(b.volume / vmax) * VH} fill={c} opacity="0.45" />
                {i % 6 === 0 && <text x={bx} y={H - 4} fontSize="10" fill="#888">{istTime(b.bucketTs)}</text>}
              </g>); })}
            {on.VWAP && <path d={line(vw)} fill="none" stroke="#7c3aed" strokeWidth="1.6" />}
            {on.EMA && <><path d={line(ema9)} fill="none" stroke="#2563eb" strokeWidth="1.2" /><path d={line(ema21)} fill="none" stroke="#ea580c" strokeWidth="1.2" /></>}
            {last && hline(last.close, last.close >= (prev.previousClose ?? last.close) ? '#16a34a' : '#dc2626', 'Last', '1 0')}
            {hover != null && hb && <g><line x1={x(hover)} x2={x(hover)} y1={padT} y2={H - axisH} stroke="#888" strokeDasharray="3 3" /><circle cx={x(hover)} cy={y(hb.close)} r="3.5" fill="none" stroke="#888" /></g>}
          </svg>
          </div>
          <p className="truncate text-[11px] text-muted-foreground" title="Purple VWAP · blue EMA9 · orange EMA21 · amber ORB 9:15–9:45 · shaded zones = order blocks (existing OB engine, EQ bars) with BOS/CHoCH · sky = prev-day high/low S/R · grey dotted = day high/low. Source: recorded Fyers bars, refresh 60s. Not TradingView.">Purple VWAP · blue EMA9 · orange EMA21 · amber ORB 9:15–9:45 · shaded zones = order blocks (existing OB engine, EQ bars) with BOS/CHoCH · sky = prev-day high/low S/R · grey dotted = day high/low. Source: recorded Fyers bars, refresh 60s. Not TradingView.</p>
        </>)}
    </div>
  );
}
