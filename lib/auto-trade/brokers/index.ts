/**
 * Broker factory — resolves the execution venue from the runtime settings.
 * paper/approval modes always execute on the paper venue until an order is
 * APPROVED (approval-mode orders, once approved, go to the real broker);
 * live mode goes straight to the configured broker.
 */

import type { AutoTradeSettings } from '../types';
import type { BrokerAdapter } from './adapter';
import { DhanAdapter } from './dhan-adapter';
import { FyersAdapter } from './fyers-adapter';
import { PaperAdapter } from './paper-adapter';

const paper = new PaperAdapter();
const fyers = new FyersAdapter();
const dhan = new DhanAdapter();

/** The venue for a NEW order given the mode it was created under. */
export function getExecutionAdapter(settings: AutoTradeSettings, mode: AutoTradeSettings['mode']): BrokerAdapter {
  if (mode === 'paper') return paper;
  // Fail CLOSED (audit 2026-12-22): 'off'/unknown used to fall back to the
  // real Fyers adapter — a config typo could route orders to a live venue.
  if (mode !== 'approval' && mode !== 'live') throw new Error(`no execution venue for mode '${mode}'`);
  if (settings.broker === 'dhan') return dhan;
  if (settings.broker === 'fyers') return fyers;
  throw new Error(`unknown broker '${String(settings.broker)}' — refusing to route orders`);
}

/** The venue a specific existing trade lives on (exits must go to the same
 *  venue the entry filled on, even if settings changed mid-day). */
export function getAdapterById(id: string): BrokerAdapter {
  if (id === 'paper') return paper;
  if (id === 'dhan') return dhan;
  if (id === 'fyers') return fyers;
  throw new Error(`unknown broker id '${id}' — refusing to guess the venue`);
}
