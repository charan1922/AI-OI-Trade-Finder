import { LiveChart } from './_components/live-chart';

export const dynamic = 'force-dynamic';

/** Dedicated full-screen live 5-min chart (Fyers recorder bars, not delayed
 * TradingView). /live cards link here as /chart?symbol=X. */
export default async function ChartPage({ searchParams }: { searchParams: Promise<{ symbol?: string }> }) {
  const { symbol } = await searchParams;
  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-2 p-3">
      <h1 className="text-base font-bold text-foreground">Live 5-min chart</h1>
      <p className="text-xs text-muted-foreground">Recorded Fyers bars · VWAP · EMA 9/21 · ORB · order blocks · prev-day S/R · stale warning. TradingView link is secondary and 15-min delayed.</p>
      <LiveChart initialSymbol={(symbol ?? 'RELIANCE').toUpperCase()} />
    </div>
  );
}
