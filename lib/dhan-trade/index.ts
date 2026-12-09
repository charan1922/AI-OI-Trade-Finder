/**
 * dhan-trade — a self-contained Dhan V2 TRADING library (auth, orders,
 * positions, funds, static IP, consent login, order smoke test).
 *
 * INDEPENDENCE RULE: files in this folder import only Node built-ins, `otpauth`
 * and each other — never `@/…`, never lib/auto-trade, never lib/dhan. The
 * app's broker adapter (lib/auto-trade/brokers/dhan-adapter.ts) is the ONLY
 * bridge. CI enforces this (scripts/verify-dhan-trade.ts), so the folder can be
 * lifted into its own package unchanged.
 *
 * Data APIs (quotes, candles, option chain) are deliberately NOT here.
 */

export * from './auth';
export * from './consent';
export * from './credentials';
export * from './errors';
export { BASE_URL, dhanRequest } from './http';
export * from './orders';
export * from './portfolio';
export * from './smoke';
export * from './static-ip';
export type * from './types';
