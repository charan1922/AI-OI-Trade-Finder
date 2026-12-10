'use client';

/**
 * A label (usually the stock name) that pops up its order-block chart on HOVER on a PC. On touch devices
 * it renders as plain text — pair it with a tap-to-expand <OrderBlockChart> in the row (see the /live
 * TF Climbers card), because phones have no hover.
 *
 *   <OrderBlockPeek symbol="TCS" date="2026-11-09" direction="bearish" className="font-bold" />
 */
import { HoverCard } from 'radix-ui';
import type { ReactNode } from 'react';
import type { ObDirection } from '@/lib/order-blocks/api';
import { cn } from '@/lib/utils';
import { OrderBlockChart } from './order-block-chart';
import { useCanHover } from './use-can-hover';

export interface OrderBlockPeekProps {
  symbol: string;
  date: string;
  direction?: ObDirection;
  /** Replay point for past views; omitted = latest. */
  asOf?: string;
  /** Re-fetch while the popup is open (live views). */
  refreshMs?: number;
  /** Chart height inside the popup (default 220). */
  height?: number;
  /** What to show as the trigger; defaults to the symbol. */
  children?: ReactNode;
  className?: string;
}

export function OrderBlockPeek({ symbol, date, direction, asOf, refreshMs, height = 220, children, className }: OrderBlockPeekProps) {
  const canHover = useCanHover();
  const label = children ?? symbol;
  if (!canHover) return <span className={className}>{label}</span>;
  return (
    <HoverCard.Root openDelay={250} closeDelay={150}>
      <HoverCard.Trigger asChild>
        <span className={cn(className, 'cursor-help underline decoration-dotted underline-offset-2')}>{label}</span>
      </HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          // React events bubble through portals: without this, clicking a zone in the chart would also
          // trigger whatever the trigger sits inside (e.g. a row's expand <button>).
          onClick={(e) => e.stopPropagation()}
          className="z-50 w-[min(560px,calc(100vw-24px))] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {/* No explanatory text under the hover chart (operator, 2026-12-10) — same as the tap-to-open charts. */}
          <OrderBlockChart
            symbol={symbol}
            date={date}
            direction={direction}
            asOf={asOf}
            refreshMs={refreshMs}
            height={height}
            showFootnote={false}
            showSummary={false}
          />
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  );
}
