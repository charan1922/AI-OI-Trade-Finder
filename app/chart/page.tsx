import { PageHeaderPortal } from '@/components/page-header-portal';
import { LiveChart } from './_components/live-chart';

export const dynamic = 'force-dynamic';

/** Dedicated full-screen live 5-min chart (Fyers recorder bars, not delayed
 * TradingView). /live cards link here as /chart?symbol=X. */
export default async function ChartPage({ searchParams }: { searchParams: Promise<{ symbol?: string }> }) {
  const { symbol } = await searchParams;
  return (
    // Fills the screen below the app header (h-12) minus <main>'s padding (p-3 / sm:p-6),
    // so the whole chart is visible without scrolling; the chart box takes what is left.
    <div className="mx-auto flex h-[calc(100dvh-4.5rem)] min-h-[480px] w-full max-w-7xl flex-col gap-2 sm:h-[calc(100dvh-6rem)]">
      <PageHeaderPortal>
        <h1 className="truncate text-sm font-semibold text-foreground">Live 5-min chart</h1>
      </PageHeaderPortal>
      <LiveChart initialSymbol={(symbol ?? 'RELIANCE').toUpperCase()} />
    </div>
  );
}
