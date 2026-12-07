import { createHash } from 'node:crypto';
import { v4 as uuid } from 'uuid';
import { buildItem } from '../../shared/tradeItem';
import { contractSize } from '../import/parsers/mt';
import { closedToTrade, importKey } from '../import/service';
import { mtAssetClass, normalizeMtSymbol } from '../import/symbols';
import type { AssetClass, ClosedTrade, Fill, NormalizedTrade, SourceId } from '../import/types';
import { isPullPlatform, type PullPlatform } from './pull/types';

export const PLATFORMS = ['mt5', 'mt4', 'ctrader', 'quantower', 'ninjatrader'] as const;
export type Platform = (typeof PLATFORMS)[number];
/** Add-on platforms (`PLATFORMS`) plus the server-pull ones; only `PLATFORMS` is accepted on /v1/ingest. */
export type ConnPlatform = Platform | PullPlatform;
export const CLOSED_PLATFORMS: readonly Platform[] = ['mt5', 'mt4', 'ctrader'];

/** A problem with one item; the item is answered `rejected` and the rest of the request goes on. */
export class ItemError extends Error {}

const ASSET_CLASSES: AssetClass[] = ['stock', 'forex', 'futures', 'options', 'crypto', 'cfd', 'commodity'];

const fail = (msg: string): never => {
  throw new ItemError(msg);
};
const text = (v: unknown, name: string, max = 100): string => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : fail(`${name} is required (up to ${max} characters)`));
const optText = (v: unknown, name: string, max = 100): string | undefined => (v == null || v === '' ? undefined : text(v, name, max));
const finite = (v: unknown, name: string): number => (typeof v === 'number' && Number.isFinite(v) ? v : fail(`${name} must be a number`));
const positive = (v: unknown, name: string): number => (finite(v, name) > 0 ? (v as number) : fail(`${name} must be above 0`));
const optNum = (v: unknown, name: string, dflt?: number): number | undefined => (v == null ? dflt : finite(v, name));
const instant = (v: unknown, name: string): string => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? fail(`${name} must be a UTC time like 2026-12-01T09:00:00Z`) : new Date(ms).toISOString();
};
const side = (v: unknown): 'BUY' | 'SELL' => (v === 'BUY' || v === 'SELL' ? v : fail('side must be BUY or SELL'));

export const connectionRefOf = (platform: string, brokerServer: string, brokerAccount: string): string =>
  `c_${createHash('sha256').update(`${platform}|${brokerServer.toLowerCase()}|${brokerAccount}`).digest('hex').slice(0, 20)}`;

/** CONTRACT §6: first 20 hex characters of the sha256 of the primary ledger key. */
export const heldIdOf = (primaryKey: string): string => createHash('sha256').update(primaryKey).digest('hex').slice(0, 20);

/** CONTRACT §4 ClosedItem → the NormalizedTrade file import would produce for the same position. Pull connectors send their own symbol and asset class. */
export function closedItemToTrade(raw: Record<string, any>, platform: ConnPlatform): NormalizedTrade {
  const pulled = isPullPlatform(platform);
  const symbol = pulled ? text(raw.symbol, 'symbol', 50).toUpperCase() : normalizeMtSymbol(text(raw.symbol, 'symbol', 50));
  const costs = (optNum(raw.commission, 'commission', 0) ?? 0) + (optNum(raw.swap, 'swap', 0) ?? 0) + (optNum(raw.fee, 'fee', 0) ?? 0);
  const sl = raw.stopLoss == null ? null : finite(raw.stopLoss, 'stopLoss');
  const tp = raw.takeProfit == null ? null : finite(raw.takeProfit, 'takeProfit');
  const contract = raw.contractSize == null ? contractSize(symbol) : positive(raw.contractSize, 'contractSize');
  const closed: ClosedTrade = {
    symbol,
    assetClass: pulled && ASSET_CLASSES.includes(raw.assetClass) ? raw.assetClass : mtAssetClass(symbol),
    contractMultiplier: contract,
    side: side(raw.side),
    quantity: positive(raw.volume, 'volume'),
    entryPrice: finite(raw.entryPrice, 'entryPrice'),
    exitPrice: finite(raw.exitPrice, 'exitPrice'),
    openTime: instant(raw.openTime, 'openTime'),
    closeTime: instant(raw.closeTime, 'closeTime'),
    externalId: text(raw.positionId, 'positionId', 64),
    grossProfit: finite(raw.grossProfit, 'grossProfit'),
    fees: -costs,
    stopLoss: sl && sl > 0 ? sl : null,
    takeProfit: tp && tp > 0 ? tp : null,
  };
  return closedToTrade(closed, platform as SourceId);
}

/** CONTRACT §4 FillItem → a Fill for the round-trip builder; `fee` becomes the fill's listed charge. */
export function fillItemToFill(raw: Record<string, any>): Fill {
  const assetClass = ASSET_CLASSES.includes(raw.assetClass) ? (raw.assetClass as AssetClass) : fail(`assetClass must be one of ${ASSET_CLASSES.join(', ')}`);
  const fee = optNum(raw.fee, 'fee');
  if (fee != null && fee < 0) fail('fee must not be negative');
  const optionType = raw.optionType == null ? undefined : raw.optionType === 'call' || raw.optionType === 'put' ? raw.optionType : fail('optionType must be call or put');
  const strike = optNum(raw.strike, 'strike');
  const multiplier = raw.contractMultiplier == null ? undefined : positive(raw.contractMultiplier, 'contractMultiplier');
  const expiry = optText(raw.expiry, 'expiry', 10);
  if (expiry && !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) fail('expiry must be YYYY-MM-DD');
  return {
    symbol: text(raw.symbol, 'symbol', 100),
    assetClass,
    ...(optText(raw.exchange, 'exchange', 20) ? { exchange: optText(raw.exchange, 'exchange', 20) } : {}),
    ...(multiplier ? { contractMultiplier: multiplier } : {}),
    ...(optText(raw.underlying, 'underlying', 50) ? { underlying: optText(raw.underlying, 'underlying', 50) } : {}),
    ...(optionType ? { optionType } : {}),
    ...(strike != null ? { strike } : {}),
    ...(expiry ? { expiry } : {}),
    side: side(raw.side),
    quantity: positive(raw.quantity, 'quantity'),
    price: finite(raw.price, 'price'),
    time: instant(raw.time, 'time'),
    tradeId: text(raw.fillId, 'fillId', 64),
    ...(optText(raw.orderId, 'orderId', 64) ? { orderId: optText(raw.orderId, 'orderId', 64) } : {}),
    ...(fee ? { charges: { brokerage: 0, stt: 0, exchange: 0, sebi: 0, stamp: 0, gst: 0, other: fee } } : {}),
  };
}

/** The Trades item for a normalized trade, shaped like the bulk save writes it (`idempotencyKey` is stored as `<key>-<accountId>`). */
export function toStoredTrade(userId: string, accountId: string, t: NormalizedTrade, primaryKey: string, now: Date = new Date()): Record<string, any> {
  return buildItem(
    userId,
    {
      symbol: t.symbol, side: t.side, quantity: t.quantity, entryPrice: t.entryPrice, exitPrice: t.exitPrice, openDate: t.openDate, closeDate: t.closeDate,
      outcome: t.outcome, pnl: t.pnl, stopLoss: t.stopLoss, takeProfit: t.takeProfit, tags: t.tags, assetClass: t.assetClass, fees: t.fees, grossPnl: t.grossPnl,
      contractMultiplier: t.contractMultiplier, underlying: t.underlying, optionType: t.optionType, strike: t.strike, expiry: t.expiry,
      externalId: t.externalId, importSource: t.importSource,
    },
    { tradeId: uuid(), accountId, images: [], now: now.toISOString(), idempotencyKey: primaryKey },
  );
}

export { importKey };
