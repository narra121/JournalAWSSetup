import type { Row } from './csv';

export type AssetClass = 'stock' | 'forex' | 'futures' | 'options' | 'crypto' | 'cfd' | 'commodity';
export type SourceId = 'zerodha' | 'zerodha_pnl' | 'dhan' | 'upstox' | 'angelone' | 'groww' | 'mt4' | 'mt5' | 'ctrader' | 'quantower' | 'ninjatrader' | 'tradingview' | 'ibkr' | 'oanda' | 'rithmic' | 'generic_csv';
export type BrokerPlan = 'zerodha' | 'dhan' | 'upstox' | 'angelone' | 'groww';

/** Instrument fields shared by fills and trades (CONTRACT §6 names). */
export interface Instrument {
  symbol: string;
  assetClass: AssetClass;
  exchange?: string;
  isin?: string;
  underlying?: string;
  optionType?: 'call' | 'put';
  strike?: number;
  /** ISO date YYYY-MM-DD */
  expiry?: string;
  /** Lot size / contract size used for P&L; undefined = 1 (quantities are already in units). */
  contractMultiplier?: number;
}

/** One execution from a tradebook or broker API. */
export interface Fill extends Instrument {
  side: 'BUY' | 'SELL';
  /** units (shares / contracts × lot size), always > 0 */
  quantity: number;
  price: number;
  /** UTC ISO */
  time: string;
  /** broker trade id; dedupe key within a file */
  tradeId: string;
  /** order id; brokerage is charged per executed order */
  orderId?: string;
  /** charges the file itself lists for this fill's whole quantity; used instead of an estimate */
  charges?: Charges;
  /** Trading account named in the file; fills of different accounts never net against each other. */
  account?: string;
}

/** Charges breakdown in account currency (positive = cost). */
export interface Charges {
  brokerage: number;
  stt: number;
  exchange: number;
  sebi: number;
  stamp: number;
  gst: number;
  other: number;
}

/** Trade-create body (src/schemas/trade-create.schema.json) + CONTRACT §6 fields. */
export interface NormalizedTrade {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  openDate: string;
  closeDate: string;
  outcome: 'TP' | 'SL' | 'BREAKEVEN';
  /** NET of fees */
  pnl: number;
  stopLoss: number | null;
  takeProfit: number | null;
  tags: string[];
  assetClass: AssetClass;
  fees: number;
  grossPnl: number;
  contractMultiplier?: number;
  underlying?: string;
  optionType?: 'call' | 'put';
  strike?: number;
  expiry?: string;
  externalId: string;
  importSource: SourceId;
  /** Response-only: estimated or actual charge breakdown. */
  charges?: Charges;
  /** Response-only: whether `charges` are estimates. */
  chargesEstimated?: boolean;
  /** Response-only: executions combined into this trade. */
  fills?: number;
  /** Response-only: already imported into the requested account. */
  duplicate?: boolean;
  /** Response-only (fills sources, with an account): ledger keys of the fills; sent back on save (CONTRACT �7). */
  fillKeys?: string[];
  /** Response-only: the ledger holds this trade as deleted or discarded. */
  deletedEarlier?: true;
  /** Response-only: tradeId of a live trade in the account that looks like this one (CONTRACT �4 possible duplicate). */
  possibleDuplicateOf?: string;
}

/** A broker row that is already a closed position (MT4/MT5, P&L summaries, generic CSV with entry+exit). */
export interface ClosedTrade extends Instrument {
  side: 'BUY' | 'SELL';
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  openTime: string;
  closeTime: string;
  externalId: string;
  /** Broker-reported gross profit (before fees) when the file has it. */
  grossProfit?: number;
  /** Actual costs from the file (positive = cost). */
  fees?: number;
  charges?: Charges;
  stopLoss?: number | null;
  takeProfit?: number | null;
}

export interface Tabular {
  /** CSV → one sheet; XLSX → each sheet; HTML → all <tr> rows */
  sheets: { name: string; rows: Row[] }[];
  kind: 'csv' | 'xlsx' | 'html';
  fileName: string;
}

export interface ParseContext {
  utcOffsetMinutes: number;
  /** The user's IANA zone for files with no broker clock (generic CSV); when set it wins over `utcOffsetMinutes`. */
  timeZone?: string;
  mapping?: Partial<Record<CanonicalField, string>>;
  warnings: string[];
}

export type CanonicalField =
  | 'symbol' | 'side' | 'quantity' | 'price' | 'time' | 'date' | 'tradeId' | 'orderId'
  | 'entryPrice' | 'exitPrice' | 'openTime' | 'closeTime' | 'pnl' | 'fees' | 'stopLoss' | 'takeProfit';

export type ParserOutput =
  | { kind: 'fills'; fills: Fill[]; skipped: number; plan?: BrokerPlan }
  | { kind: 'closed'; trades: ClosedTrade[]; skipped: number }
  | { kind: 'needsMapping'; headers: string[]; suggested: Partial<Record<CanonicalField, string>> };

export interface ImportParser {
  id: SourceId;
  name: string;
  assetClasses: AssetClass[];
  fileTypes: string[];
  howToExport: string;
  sampleColumns: string[];
  /** Default wall-clock offset of the file's times (IST for Indian brokers). */
  defaultUtcOffsetMinutes: number;
  /** 0 = not this format; higher = more specific match. Pure, cheap. */
  detect(t: Tabular): number;
  parse(t: Tabular, ctx: ParseContext): ParserOutput;
}
