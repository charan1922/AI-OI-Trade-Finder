'use client';

/**
 * /auto-trade — operator console for the AI execution layer (lib/auto-trade).
 * Admin-only page (lib/auth/rbac.ts). Top: mode/broker/AI selectors + kill
 * switch + caps. Middle: pending approvals (approve/reject) and open/closed
 * trades. Bottom: the append-only decision audit.
 */

import { AlertTriangle, LineChart, Loader2, Play, RefreshCw, ShieldAlert, ShieldCheck, Zap } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { RichText } from '@/components/rich-text';

interface Settings {
  mode: 'off' | 'paper' | 'approval' | 'live';
  broker: 'fyers' | 'dhan';
  aiProvider: 'azure' | 'mimo';
  mimoModel: 'mimo-v2.6-pro' | 'mimo-v2.6-flash';
  killSwitch: boolean;
  maxTradesPerDay: number;
  maxOpenLots: number;
  maxCapitalRupees: number;
  /** Premium stop width (% of the option fill) and the ₹ ceiling one lot may
   *  risk at that stop — both enforced in code (settings.ts + risk/gates.ts). */
  optionStopPct: number;
  maxRiskPerLotRupees: number;
  dailyLossHaltRupees: number;
  profitTargetMode: 'per_trade' | 'per_lot' | 'off';
  profitTargetRupees: number;
  approvalTtlMin: number;
  /** Entry window + forced square-off, IST minutes from midnight (clamped server-side). */
  entryStartMin: number;
  entryEndMin: number;
  squareOffMin: number;
}
interface TradeRow {
  id: number;
  symbol: string;
  direction: string;
  optionType: string;
  strike: number;
  expiryDate: string;
  lotSize: number;
  lots: number;
  broker: string;
  mode: string;
  status: string;
  entrySpot: number;
  slSpot: number | null;
  targetSpot: number | null;
  entryPremium: number;
  slPremium: number;
  targetPremium: number;
  entryFillPremium: number | null;
  exitFillPremium: number | null;
  exitReason: string | null;
  aiReasonEntry: string;
  aiReasonExit: string | null;
  realizedPnlRupees: number | null;
  /** Would-have figures for failed entries (backfilled from real candles) —
   *  hypothetical, shown separately, never part of realized P&L. */
  shadowEntryPremium: number | null;
  shadowExitPremium: number | null;
  shadowExitReason: string | null;
  shadowPnlRupees: number | null;
  proposedAt: string;
  livePnl?: LivePnl | null;
  orders?: OrderRow[];
}
interface LivePnl {
  ltp: number | null;
  bid: number | null;
  ask: number | null;
  executablePnlRupees: number | null;
  markToBestBidPnlRupees: number | null;
  ltpPnlRupees: number | null;
  targetPnlRupees: number | null;
  updatedAt: string | null;
  fresh: boolean;
}
interface OrderRow {
  id: number;
  side: string;
  status: string;
  brokerOrderId: string | null;
  correlationId: string | null;
  avgFillPrice: number | null;
  error: string | null;
  createdAt: string;
}
interface DecisionRow {
  id: number;
  at: string;
  pass: string;
  provider: string | null;
  model: string | null;
  summary: string;
}
interface ApiResponse {
  success: boolean;
  error?: string;
  date?: string;
  nowIST?: string;
  settings?: Settings;
  liveEnvEnabled?: boolean;
  entryWindow?: { opensAt: string; closesAt: string; active: boolean };
  today?: {
    entriesUsed: number;
    openLots: number;
    deployedRupees: number;
    realizedPnlRupees: number;
    /** The VENUE's own P&L, for comparison against ours. Account-wide, so a
     *  manual order shows up here too — a delta means LOOK, not BUG. */
    broker?:
      | {
          available: true;
          realizedPnlRupees: number;
          unrealizedPnlRupees: number | null;
          deltaRupees: number;
          checkedAt: string;
        }
      | { available: false; reason: string; checkedAt: string };
  };
  trades?: TradeRow[];
  pending?: TradeRow[];
  decisions?: DecisionRow[];
  riskLatch?: {
    blocked: boolean;
    reasons: { key: string; detail: string; at: string }[];
    activatedAt: string | null;
  };
  pnlStream?: {
    connected: boolean;
    connecting: boolean;
    trackedTrades: number;
    executablePnlRupees: number | null;
    markToBestBidPnlRupees: number | null;
    ltpPnlRupees: number | null;
    executablePricedTrades: number;
    lastMessageAt: string | null;
    lastError: string | null;
    reconnectAttempts: number;
    nextReconnectAt: string | null;
  };
}

// Local API refresh only; broker ticks arrive continuously at the server.
const POLL_MS = 5_000;

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      });
}

const MODE_DESCRIPTIONS: Record<Settings['mode'], string> = {
  off: 'Dormant — no passes run.',
  paper: 'Simulated fills at real live quotes. Zero risk; full pipeline.',
  approval: 'AI proposes real orders — each one waits for your Approve below.',
  live: 'Fully autonomous real orders. Needs AUTO_TRADE_LIVE_ENABLED=true in env too.',
};

function SelectorRow<T extends string>({
  label,
  value,
  options,
  disabledOptions = [],
  busy,
  onSelect,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  disabledOptions?: T[];
  busy: boolean;
  onSelect: (v: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-24 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</span>
      <div className="flex flex-wrap gap-1">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            disabled={busy || disabledOptions.includes(o.value)}
            onClick={() => onSelect(o.value)}
            className={`rounded border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              o.value === value
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border bg-background text-foreground hover:bg-muted'
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * One editable risk cap. Commits on blur / Enter (only when changed), so the
 * budget follows your actual account — set it to your Dhan balance and the
 * scanner picks 1-lot contracts that fit while the auto-trader caps deployed
 * premium here. Server-side validation (settings.ts) is the real guard; min/max
 * are UI hints. /auto-trade is admin-only (rbac ADMIN_ONLY_PAGES), so no extra
 * role gate is needed.
 */
function CapField({
  label,
  value,
  min,
  max,
  step,
  unit = '',
  busy,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  busy: boolean;
  onCommit: (v: string) => void;
}) {
  // Sync the server value into the draft on change WITHOUT an effect (React's
  // "adjust state during render" pattern): a background poll re-sync mid-edit is
  // avoided because `synced` only trips when the committed value actually moves.
  const [draft, setDraft] = useState(String(value));
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    setDraft(String(value));
  }
  const commit = () => {
    const n = Math.round(Number(draft));
    if (Number.isFinite(n) && n >= min && n <= max && n !== value) onCommit(String(n));
    else setDraft(String(value)); // out-of-range / unchanged → snap back
  };
  return (
    <label
      className="flex items-center gap-1 text-[11px] text-muted-foreground"
      title={`${label}: ${min.toLocaleString('en-IN')}–${max.toLocaleString('en-IN')}`}
    >
      <span>{label}</span>
      {unit && <span>{unit}</span>}
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={step}
        value={draft}
        disabled={busy}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
        className="w-20 rounded border border-border bg-background px-1.5 py-0.5 text-right text-foreground tabular-nums focus:border-primary focus:outline-none disabled:opacity-50"
      />
    </label>
  );
}

/** IST minutes-from-midnight → "HH:MM" (display only — the clock is edited on /config). */
const toHHMM = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function Cap({ label, used, max, unit = '' }: { label: string; used: number; max: number; unit?: string }) {
  const danger = used >= max;
  return (
    <div className="rounded-md border border-border bg-card px-3 py-2">
      <div className="text-[10px] tracking-wide text-muted-foreground uppercase">{label}</div>
      <div
        className={`text-sm font-bold tabular-nums ${danger ? 'text-red-600 dark:text-red-400' : 'text-foreground'}`}
      >
        {unit}
        {used.toLocaleString('en-IN')}{' '}
        <span className="font-normal text-muted-foreground">
          / {unit}
          {max.toLocaleString('en-IN')}
        </span>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const cls =
    status === 'open'
      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
      : status === 'placing'
        ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
        : status === 'closed'
          ? 'bg-slate-100 text-slate-700 dark:bg-slate-500/15 dark:text-slate-300'
          : status === 'pending_approval'
            ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
            : 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300';
  return (
    <span className={`rounded px-1.5 py-px text-[10px] font-bold uppercase ${cls}`}>{status.replace('_', ' ')}</span>
  );
}

function TradeCard({
  trade,
  onAction,
  busy,
}: {
  trade: TradeRow;
  onAction: (action: string, id: number) => void;
  busy: boolean;
}) {
  const livePnl = trade.status === 'open' && trade.livePnl?.fresh ? trade.livePnl : null;
  const pnl = trade.realizedPnlRupees ?? livePnl?.executablePnlRupees ?? null;
  const isLivePnl = trade.realizedPnlRupees == null && livePnl?.executablePnlRupees != null;
  return (
    <div className="rounded-md border border-border bg-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm font-bold">{trade.symbol}</span>
        <span className="text-xs text-muted-foreground">
          {trade.strike} {trade.optionType} · exp {trade.expiryDate} · {trade.lots} lot × {trade.lotSize}
        </span>
        <StatusBadge status={trade.status} />
        <span className="rounded border border-border px-1.5 py-px text-[10px] text-muted-foreground uppercase">
          {trade.broker} · {trade.mode}
        </span>
        {pnl != null && (
          <span
            className={`ml-auto text-sm font-bold tabular-nums ${pnl >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}
          >
            {isLivePnl ? 'LIVE ' : ''}
            {pnl >= 0 ? '+' : ''}₹{pnl.toLocaleString('en-IN')}
          </span>
        )}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        <span>
          spot: entry <b className="text-foreground">{trade.entrySpot}</b> · SL{' '}
          <b className="text-red-600 dark:text-red-400">{trade.slSpot ?? '—'}</b> · target{' '}
          <b className="text-emerald-600 dark:text-emerald-400">{trade.targetSpot ?? '—'}</b>
        </span>
        <span>
          premium: in ₹{trade.entryFillPremium ?? trade.entryPremium}
          {trade.exitFillPremium != null
            ? ` · out ₹${trade.exitFillPremium}`
            : ` · stop ₹${trade.slPremium} · target ${trade.targetPremium > 1_000_000 ? 'off (uncapped)' : `₹${trade.targetPremium}`}`}
        </span>
        {livePnl && (
          <span>
            stream: bid <b className="text-foreground">₹{livePnl.bid ?? '—'}</b> · LTP ₹{livePnl.ltp ?? '—'} · target
            P&amp;L {livePnl.targetPnlRupees == null ? 'off (uncapped)' : `₹${livePnl.targetPnlRupees.toLocaleString('en-IN')}`}
          </span>
        )}
      </div>
      <RichText content={trade.aiReasonEntry} className="mt-1.5 space-y-1 text-xs text-foreground/90" />
      {trade.exitReason && <div className="mt-0.5 text-[11px] text-muted-foreground">exit: {trade.exitReason}</div>}
      {trade.status === 'failed' && trade.shadowPnlRupees != null && (
        <div className="mt-2 rounded border border-dashed border-border bg-muted/40 p-2 text-[11px]">
          <span className="mr-2 rounded bg-slate-200 px-1.5 py-px text-[9px] font-bold tracking-wide uppercase dark:bg-slate-600/40">
            Would-have (paper)
          </span>
          entry ₹{trade.shadowEntryPremium} → exit ₹{trade.shadowExitPremium} ·{' '}
          <b
            className={`tabular-nums ${trade.shadowPnlRupees >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}
          >
            {trade.shadowPnlRupees >= 0 ? '+' : ''}₹{trade.shadowPnlRupees.toLocaleString('en-IN')}
          </b>{' '}
          <span className="text-muted-foreground">
            — {trade.shadowExitReason}. Hypothetical (replayed from real candles); not in realized P&L.
          </span>
        </div>
      )}
      {trade.status === 'placing' && (
        <div className="mt-2 rounded border border-amber-500/50 bg-amber-500/10 p-2 text-[11px] text-amber-700 dark:text-amber-300">
          Broker acknowledgement or fill is unresolved. Do not retry, void, or place a manual opposite order; verify the
          correlation ID in the order log and broker before intervening.
        </div>
      )}
      {trade.orders && trade.orders.length > 0 && (
        <div className="mt-2 rounded border border-border/60 bg-muted/40 p-2 font-mono text-[10.5px] leading-relaxed text-muted-foreground">
          <div className="mb-0.5 font-sans text-[9px] font-semibold tracking-wide text-muted-foreground/80 uppercase">
            Order log
          </div>
          {trade.orders.map((o) => (
            <div key={o.id} className="flex flex-wrap gap-x-2">
              <span className="text-foreground/80">{fmtTime(o.createdAt)}</span>
              <span
                className={o.side === 'BUY' ? 'text-sky-600 dark:text-sky-400' : 'text-amber-600 dark:text-amber-400'}
              >
                {o.side}
              </span>
              <span
                className={
                  o.status === 'filled'
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : o.status === 'rejected' || o.status === 'cancelled'
                      ? 'text-red-600 dark:text-red-400'
                      : ''
                }
              >
                {o.status}
              </span>
              {o.brokerOrderId && <span>#{o.brokerOrderId}</span>}
              {o.correlationId && <span>corr:{o.correlationId}</span>}
              {o.avgFillPrice != null && <span>@₹{o.avgFillPrice}</span>}
              {o.error && <span className="w-full text-red-600 dark:text-red-400">↳ {o.error}</span>}
            </div>
          ))}
        </div>
      )}
      <div className="mt-2 flex gap-2">
        {trade.status === 'pending_approval' && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={() => onAction('approve', trade.id)}
              className="rounded bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              Approve — place real order
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => onAction('reject', trade.id)}
              className="rounded border border-border px-3 py-1 text-xs font-semibold hover:bg-muted disabled:opacity-50"
            >
              Reject
            </button>
          </>
        )}
        {trade.status === 'open' && trade.entryFillPremium != null && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onAction('exit', trade.id)}
            className="rounded border border-red-500/60 px-3 py-1 text-xs font-semibold text-red-600 hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"
          >
            Exit now at market
          </button>
        )}
      </div>
    </div>
  );
}

export default function AutoTradePage() {
  const [data, setData] = useState<ApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/auto-trade', { cache: 'no-store' });
      setData((await res.json()) as ApiResponse);
    } catch (err) {
      setData({ success: false, error: (err as Error).message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let stopped = false;
    const kick = setTimeout(() => {
      if (!stopped) void load();
    }, 0);
    const t = setInterval(() => {
      if (!stopped) void load();
    }, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(kick);
      clearInterval(t);
    };
  }, [load]);

  const setSetting = useCallback(
    async (key: string, value: string) => {
      setBusy(true);
      setNotice(null);
      try {
        const res = await fetch('/api/auto-trade/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, value }),
        });
        const out = (await res.json()) as { success: boolean; error?: string };
        if (!out.success) setNotice(out.error ?? 'setting update failed');
        await load();
      } finally {
        setBusy(false);
      }
    },
    [load]
  );

  const doAction = useCallback(
    async (action: string, tradeId?: number) => {
      if (action === 'exit' && !window.confirm('Exit this position at market now?')) return;
      if (action === 'approve' && !window.confirm('Approve and place a REAL order at the broker?')) return;
      if (
        action === 'order-smoke' &&
        !window.confirm(
          'Broker order test: places ONE unfillable ₹1 limit order at the selected broker and cancels it immediately. ₹0 cost, no position. Run it?'
        )
      )
        return;
      setBusy(true);
      setNotice(null);
      try {
        const res = await fetch('/api/auto-trade/action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, tradeId }),
        });
        const out = (await res.json()) as {
          success: boolean;
          message?: string;
          error?: string;
          aiSummary?: string;
        };
        setNotice(out.message ?? out.aiSummary ?? out.error ?? (out.success ? 'done' : 'failed'));
        await load();
      } finally {
        setBusy(false);
      }
    },
    [load]
  );

  const s = data?.settings;
  const today = data?.today;
  const openTrades = (data?.trades ?? []).filter((t) => t.status === 'open' || t.status === 'placing');
  const doneTrades = (data?.trades ?? []).filter(
    (t) => t.status !== 'open' && t.status !== 'placing' && t.status !== 'pending_approval'
  );

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4">
      <div className="flex items-center gap-2">
        <Zap className="size-5" />
        <h1 className="text-lg font-bold">Auto Trade</h1>
        <span className="text-xs text-muted-foreground">
          AI executes the scanner&apos;s picks — gates in code, audit below.
          {data?.entryWindow && (
            <>
              {' '}
              Entry window {data.entryWindow.opensAt}–{data.entryWindow.closesAt}
              {data.entryWindow.active ? ' · ACTIVE' : ''}
            </>
          )}
        </span>
        <Link
          href="/auto-trade/history"
          className="ml-auto inline-flex items-center gap-1.5 rounded border border-border px-2 py-1.5 text-xs hover:bg-muted"
          title="Multi-day performance history"
        >
          <LineChart className="size-4" />
          History
        </Link>
        <button
          type="button"
          onClick={() => void load()}
          className="rounded border border-border p-1.5 hover:bg-muted"
          title="Refresh"
        >
          {loading ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
        </button>
      </div>

      {data && !data.success && (
        <div className="rounded-md border border-red-500/50 bg-red-500/10 p-3 text-sm text-red-700 dark:text-red-300">
          {data.error}
        </div>
      )}
      {notice && <div className="rounded-md border border-border bg-muted/50 p-2 text-xs">{notice}</div>}

      {data?.riskLatch?.blocked && (
        <div className="space-y-2 rounded-md border border-red-500/60 bg-red-500/10 p-3 text-sm text-red-700 dark:text-red-300">
          <div className="flex items-center gap-2 font-semibold">
            <AlertTriangle className="size-4" /> RISK LATCH ACTIVE — all new entries are blocked (exits still run)
          </div>
          <ul className="list-disc space-y-1 pl-6 text-xs">
            {data.riskLatch.reasons.map((r) => (
              <li key={r.key}>
                <span className="font-mono font-semibold">{r.key}</span> — {r.detail} ({fmtTime(r.at)})
              </li>
            ))}
          </ul>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  'Clear the risk latch? Only do this AFTER verifying the broker account matches the console. An unresolved condition will re-latch on the next pass.'
                )
              )
                void doAction('clear-risk-latch');
            }}
            className="rounded border border-red-500/60 px-3 py-1 text-xs font-semibold hover:bg-red-500/20 disabled:opacity-50"
          >
            I verified the broker — clear the latch
          </button>
        </div>
      )}

      {s && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-4">
          <SelectorRow
            label="Mode"
            value={s.mode}
            busy={busy}
            options={[
              { value: 'off', label: 'Off' },
              { value: 'paper', label: 'Paper' },
              { value: 'approval', label: 'Approval' },
              { value: 'live', label: 'Live' },
            ]}
            onSelect={(v) => void setSetting('mode', v)}
          />
          <p className="pl-26 text-[11px] text-muted-foreground">
            {MODE_DESCRIPTIONS[s.mode]}
            {s.mode === 'live' && !data?.liveEnvEnabled && (
              <span className="ml-1 inline-flex items-center gap-1 font-semibold text-amber-600 dark:text-amber-400">
                <AlertTriangle className="size-3" /> AUTO_TRADE_LIVE_ENABLED is not set — live orders stay blocked.
              </span>
            )}
          </p>
          <SelectorRow
            label="Broker"
            value={s.broker}
            busy={busy}
            options={[
              { value: 'fyers', label: 'Fyers' },
              { value: 'dhan', label: 'Dhan' },
            ]}
            onSelect={(v) => void setSetting('broker', v)}
          />
          <SelectorRow
            label="Decision AI"
            value={s.aiProvider}
            busy={busy}
            options={[
              { value: 'azure', label: 'Azure OpenAI' },
              { value: 'mimo', label: 'MiMo' },
            ]}
            onSelect={(v) => void setSetting('aiProvider', v)}
          />
          <SelectorRow
            label="MiMo model"
            value={s.mimoModel}
            busy={busy}
            options={[
              { value: 'mimo-v2.6-pro', label: '2.6 Pro · latest flagship' },
              { value: 'mimo-v2.6-flash', label: '2.6 Flash · lower cost' },
            ]}
            onSelect={(v) => void setSetting('mimoModel', v)}
          />
          <SelectorRow
            label="Target basis"
            value={s.profitTargetMode}
            busy={busy}
            options={[
              { value: 'per_trade', label: 'Per trade' },
              { value: 'per_lot', label: 'Per lot' },
              { value: 'off', label: 'Off (uncapped)' },
            ]}
            onSelect={(v) => void setSetting('profitTargetMode', v)}
          />
          <div className="flex flex-wrap items-center gap-3 border-t border-border pt-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void setSetting('killSwitch', s.killSwitch ? '0' : '1')}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-bold ${
                s.killSwitch
                  ? 'bg-red-600 text-white hover:bg-red-700'
                  : 'border border-red-500/60 text-red-600 hover:bg-red-500/10 dark:text-red-400'
              }`}
            >
              <ShieldAlert className="size-3.5" />
              {s.killSwitch ? 'KILL SWITCH ON — click to resume' : 'Kill switch'}
            </button>
            <button
              type="button"
              disabled={busy || s.mode === 'off'}
              onClick={() => void doAction('run-pass')}
              className="inline-flex items-center gap-1.5 rounded border border-border px-3 py-1.5 text-xs font-semibold hover:bg-muted disabled:opacity-50"
            >
              <Play className="size-3.5" /> Run a pass now
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void doAction('order-smoke')}
              title="Places ONE unfillable ₹1 limit order at the selected broker (Fyers or Dhan) and cancels it immediately — proves the broker accepts our orders. On Dhan it also reports the token and the whitelisted static IP. ₹0 cost, no position, market hours only."
              className="inline-flex items-center gap-1.5 rounded border border-emerald-500/60 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-500/10 disabled:opacity-50 dark:text-emerald-400"
            >
              <ShieldCheck className="size-3.5" /> Test broker order (₹0)
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-3">
            <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Caps</span>
            <CapField
              label="Trades/day"
              value={s.maxTradesPerDay}
              min={1}
              max={4}
              step={1}
              busy={busy}
              onCommit={(v) => void setSetting('maxTradesPerDay', v)}
            />
            <CapField
              label="Max lots"
              value={s.maxOpenLots}
              min={1}
              max={4}
              step={1}
              busy={busy}
              onCommit={(v) => void setSetting('maxOpenLots', v)}
            />
            <CapField
              label="Budget"
              unit="₹"
              value={s.maxCapitalRupees}
              min={10_000}
              max={200_000}
              step={5_000}
              busy={busy}
              onCommit={(v) => void setSetting('maxCapitalRupees', v)}
            />
            <CapField
              label="Stop width"
              unit="%"
              value={s.optionStopPct}
              min={10}
              max={40}
              step={1}
              busy={busy}
              onCommit={(v) => void setSetting('optionStopPct', v)}
            />
            <CapField
              label="Max risk/lot"
              unit="₹"
              value={s.maxRiskPerLotRupees}
              min={1_000}
              max={10_000}
              step={500}
              busy={busy}
              onCommit={(v) => void setSetting('maxRiskPerLotRupees', v)}
            />
            <CapField
              label="Loss halt"
              unit="₹"
              value={s.dailyLossHaltRupees}
              min={500}
              max={20_000}
              step={500}
              busy={busy}
              onCommit={(v) => void setSetting('dailyLossHaltRupees', v)}
            />
            <CapField
              label="Profit target"
              unit="₹"
              value={s.profitTargetRupees}
              min={500}
              max={20_000}
              step={100}
              busy={busy}
              onCommit={(v) => void setSetting('profitTargetRupees', v)}
            />
          </div>
          <p className="text-[11px] text-muted-foreground">
            Set <b>Budget</b> to your account balance — the scanner only picks 1-lot contracts that fit it, and the
            auto-trader caps deployed premium here. Each trade is <b>2 lots</b> when both together cost ₹55,000 or less and
            fit the budget, otherwise <b>1 lot</b>; <b>Max lots</b> is how many can be open at once. Lots under ₹18,000
            are not bought. The{' '}
            <b>₹{s.profitTargetRupees.toLocaleString('en-IN')} profit target</b> is{' '}
            {s.profitTargetMode === 'off' ? 'OFF — winners uncapped (experiment)' : s.profitTargetMode === 'per_trade' ? 'fixed for the entire trade' : 'multiplied by the number of lots'} and
            is locked into each trade before its order is placed. Existing open/pending trades do not move when this
            setting changes. Entry window{' '}
            <b>
              {toHHMM(s.entryStartMin)}–{toHHMM(s.entryEndMin)}
            </b>{' '}
            and square-off <b>{toHHMM(s.squareOffMin)}</b> are edited on{' '}
            <a href="/config" className="underline underline-offset-2 hover:text-foreground">
              /config → Entry &amp; Exit Times
            </a>{' '}
            (one place for every clock; still enforced in code — brokers penalty-square intraday ~15:26, we act first).
          </p>
          <p className="text-[11px] text-muted-foreground">
            <b>Max risk/lot</b> is what one lot may lose if the stock reaches its <b>chart stop</b> (the spot stop from
            the plan) — the option is priced at that stop from the live ask, a <i>planned</i> figure before exit
            slippage, fees and taxes. The entry gate <b>refuses an over-sized contract</b> instead of narrowing the
            stop. <b>Stop width</b> is the <i>minimum</i> premium backstop, as a % of the fill: the backstop is set
            wider when the chart stop needs it (1.5× the option&apos;s modelled drop at that stop), so it only fires if
            the option falls far faster than the chart explains.
            {s.dailyLossHaltRupees <= s.maxRiskPerLotRupees && (
              <span className="ml-1 inline-flex items-center gap-1 font-semibold text-amber-600 dark:text-amber-400">
                <AlertTriangle className="size-3" /> Daily loss halt (₹{s.dailyLossHaltRupees.toLocaleString('en-IN')})
                is at or below max risk/lot — one full-stop loss would halt the day. Raise the halt above it.
              </span>
            )}
          </p>
        </div>
      )}

      {today && s && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          <Cap label="Entries today" used={today.entriesUsed} max={s.maxTradesPerDay} />
          <Cap label="Open lots" used={today.openLots} max={s.maxOpenLots} />
          <Cap label="Deployed" used={today.deployedRupees} max={s.maxCapitalRupees} unit="₹" />
          <div className="rounded-md border border-border bg-card px-3 py-2">
            <div className="text-[10px] tracking-wide text-muted-foreground uppercase">Realized P&L</div>
            <div
              className={`text-sm font-bold tabular-nums ${today.realizedPnlRupees >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}
            >
              {today.realizedPnlRupees >= 0 ? '+' : ''}₹{today.realizedPnlRupees.toLocaleString('en-IN')}
            </div>
            {/* Broker truth, under our own figure so a disagreement is seen by
                the person who can act on it. Silent when the two agree; silent
                in paper mode (no venue to disagree with). */}
            {today.broker?.available === true && today.broker.deltaRupees !== 0 && (
              <div
                className="mt-1 text-[10px] leading-tight text-amber-600 dark:text-amber-400"
                title={`Broker realized ₹${today.broker.realizedPnlRupees.toLocaleString('en-IN')} vs our books ₹${today.realizedPnlRupees.toLocaleString('en-IN')}. Read at ${new Date(today.broker.checkedAt).toLocaleTimeString('en-IN')}. The venue counts every fill on the account — a manual order you placed yourself lands here too, so a difference is a prompt to check, not proof of a bug.`}
              >
                ⚠ broker says {today.broker.realizedPnlRupees >= 0 ? '+' : ''}₹
                {today.broker.realizedPnlRupees.toLocaleString('en-IN')} ({today.broker.deltaRupees >= 0 ? '+' : ''}₹
                {today.broker.deltaRupees.toLocaleString('en-IN')})
              </div>
            )}
            {today.broker?.available === true && today.broker.deltaRupees === 0 && (
              <div className="mt-1 text-[10px] leading-tight text-muted-foreground" title="Our book matches the venue.">
                ✓ matches broker
              </div>
            )}
            {today.broker?.available === false && (
              <div
                className="mt-1 text-[10px] leading-tight text-muted-foreground"
                title={`Cross-check unavailable: ${today.broker.reason}. This is NOT a claim that P&L is zero — the venue simply could not be read.`}
              >
                broker check unavailable
              </div>
            )}
          </div>
          {/* The HEADING follows the number. When the best bid cannot cover the
              whole position the figure is a mark, not an exit, so the card is
              retitled rather than showing an indicative value under the word
              "executable" — and the colour follows the shown number, so a
              negative mark can never render green (PR#16 re-review). */}
          {(() => {
            const stream = data?.pnlStream;
            const showingMark = stream?.executablePnlRupees == null && stream?.markToBestBidPnlRupees != null;
            const shownPnl = stream?.executablePnlRupees ?? stream?.markToBestBidPnlRupees ?? null;
            return (
              <div className="rounded-md border border-border bg-card px-3 py-2">
                <div className="text-[10px] tracking-wide text-muted-foreground uppercase">
                  {showingMark ? 'Live best-bid mark' : 'Live executable P&L'}
                </div>
                <div
                  className={`text-sm font-bold tabular-nums ${
                    (shownPnl ?? 0) >= 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {shownPnl == null
                    ? stream?.connecting
                      ? 'connecting…'
                      : '—'
                    : `${showingMark ? '~' : shownPnl >= 0 ? '+' : ''}₹${shownPnl.toLocaleString('en-IN')}`}
                </div>
                <div className="text-[9px] text-muted-foreground">
                  {showingMark
                    ? 'best bid too small for full size — indicative only'
                    : stream?.connected
                      ? 'FYERS stream · bid based'
                      : stream?.nextReconnectAt
                        ? `FYERS reconnect ${stream.reconnectAttempts} scheduled · 5s REST guard active`
                        : '5s REST guard active'}
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {(data?.pending?.length ?? 0) > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-bold text-amber-600 dark:text-amber-400">Waiting for your approval</h2>
          {data?.pending?.map((t) => (
            <TradeCard key={t.id} trade={t} onAction={(a, id) => void doAction(a, id)} busy={busy} />
          ))}
        </section>
      )}

      {openTrades.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-bold">Open positions and unresolved submissions</h2>
          {openTrades.map((t) => (
            <TradeCard key={t.id} trade={t} onAction={(a, id) => void doAction(a, id)} busy={busy} />
          ))}
        </section>
      )}

      {doneTrades.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-bold">Today&apos;s completed</h2>
          {doneTrades.map((t) => (
            <TradeCard key={t.id} trade={t} onAction={(a, id) => void doAction(a, id)} busy={busy} />
          ))}
        </section>
      )}

      <section className="space-y-2">
        <h2 className="text-sm font-bold">Decision log</h2>
        {(data?.decisions?.length ?? 0) === 0 && (
          <p className="text-xs text-muted-foreground">No passes recorded today.</p>
        )}
        {data?.decisions?.map((d) => (
          <div key={d.id} className="rounded-md border border-border bg-card p-2.5">
            <div className="flex flex-wrap items-center gap-2 text-[10px] tracking-wide text-muted-foreground uppercase">
              <span>{fmtTime(d.at)}</span>
              <span className="rounded border border-border px-1 py-px font-bold">{d.pass}</span>
              {d.provider && (
                <span>
                  {d.provider}
                  {d.model ? ` · ${d.model}` : ''}
                </span>
              )}
            </div>
            <RichText content={d.summary} className="mt-1 space-y-1 text-xs text-foreground/90" />
          </div>
        ))}
      </section>
    </div>
  );
}
