/** Shapes of the Dhan V2 REST objects this library reads or sends. Field names are Dhan's own. */

export type DhanOrderStatus =
  | 'TRANSIT'
  | 'PENDING'
  | 'REJECTED'
  | 'CANCELLED'
  | 'PART_TRADED'
  | 'TRADED'
  | 'EXPIRED'
  | 'MODIFIED'
  | 'TRIGGERED'
  | 'INACTIVE'
  | (string & {}); // Dhan adds statuses; unknown ones must still parse

export type DhanSide = 'BUY' | 'SELL';
export type DhanSegment = 'NSE_EQ' | 'NSE_FNO' | 'NSE_COMM' | 'BSE_EQ' | 'BSE_FNO' | 'MCX_COMM';
export type DhanProduct = 'CNC' | 'INTRADAY' | 'MARGIN' | 'MTF';
export type DhanOrderType = 'LIMIT' | 'MARKET' | 'STOP_LOSS' | 'STOP_LOSS_MARKET';

export interface PlaceOrderInput {
  /** Max 30 chars, [a-zA-Z0-9-_] — the recovery key if the response is lost. */
  correlationId: string;
  transactionType: DhanSide;
  exchangeSegment: DhanSegment;
  productType: DhanProduct;
  orderType: DhanOrderType;
  securityId: string;
  quantity: number;
  /** Required for LIMIT; 0 for MARKET. */
  price?: number;
  validity?: 'DAY' | 'IOC';
}

export interface PlaceOrderResult {
  orderId: string;
  orderStatus: DhanOrderStatus;
}

/** A parsed order-book row; every numeric field is null when Dhan omitted/garbled it. */
export interface DhanOrder {
  orderId: string;
  correlationId: string | null;
  orderStatus: DhanOrderStatus;
  transactionType: DhanSide | null;
  securityId: string | null;
  tradingSymbol: string | null;
  quantity: number | null;
  remainingQuantity: number | null;
  filledQty: number | null;
  averageTradedPrice: number | null;
  omsErrorCode: string | null;
  omsErrorDescription: string | null;
}

export interface DhanPosition {
  securityId: string | null;
  tradingSymbol: string | null;
  exchangeSegment: string | null;
  productType: string | null;
  /** Strictly parsed; null = the row had no parseable netQty. */
  netQty: number | null;
  sellAvg: number | null;
  realizedProfit: number | null;
  unrealizedProfit: number | null;
}

export interface DhanFunds {
  /** Dhan spells it `availabelBalance`; null when absent or non-numeric. */
  available: number | null;
}

export interface DhanStaticIps {
  primaryIP: string | null;
  secondaryIP: string | null;
  /** Date from which the IP may be changed again (Dhan locks a set IP for 7 days). */
  modifyDatePrimary: string | null;
  modifyDateSecondary: string | null;
}

export interface DhanTokenInfo {
  token: string;
  /** ms epoch */
  expiresAt: number;
}
