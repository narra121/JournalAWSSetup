import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseImport } from '../../import/service';
import type { NormalizedTrade } from '../../import/types';
import { closedItemToTrade, connectionRefOf, fillItemToFill, heldIdOf, ItemError, toStoredTrade } from '../ingest';

const REAL_SAMPLE = 'C:/Users/narpra1/Work/Personal/.unlazy/tradequt-import-fix/samples/mt5_xlsx_history_lalit8786/ReportHistory-25858699.xlsx';

/** What an MT5 add-on sends for a position the file import already parsed. */
const asClosedItem = (t: NormalizedTrade) => ({
  kind: 'closed', ref: t.externalId, positionId: t.externalId.replace(/^mt5:/, ''), symbol: t.symbol, side: t.side, volume: t.quantity,
  contractSize: t.contractMultiplier, entryPrice: t.entryPrice, exitPrice: t.exitPrice, openTime: t.openDate, closeTime: t.closeDate,
  grossProfit: t.grossPnl, commission: -t.fees, swap: 0, fee: 0, stopLoss: t.stopLoss, takeProfit: t.takeProfit,
});

const fileTrades = (path: string) => parseImport({ source: 'mt5', fileName: 'r.xlsx', contentBase64: readFileSync(path).toString('base64') }).trades;

describe('closedItemToTrade parity with the file import', () => {
  const sources = [
    ['the MT5 fixture', join(__dirname, '../../import/fixtures/mt5.xlsx')],
    ...(existsSync(REAL_SAMPLE) ? [['the real MT5 history report', REAL_SAMPLE]] : []),
  ] as [string, string][];

  it.each(sources)('every position of %s converts to the same trade, the same key and the same numbers', (_n, path) => {
    const parsed = fileTrades(path);
    expect(parsed.length).toBeGreaterThan(0);
    for (const t of parsed) {
      const got = closedItemToTrade(asClosedItem(t), 'mt5');
      expect(got).toEqual(t);
    }
  });

  it('the stored item carries the file import\'s idempotency key form, numbers and import fields', () => {
    const [t] = fileTrades(join(__dirname, '../../import/fixtures/mt5.xlsx'));
    const item = toStoredTrade('u1', 'acc1', t, `imp|acc1|mt5|${t.externalId}`, new Date('2026-12-01T00:00:00Z'));
    expect(item).toMatchObject({
      userId: 'u1', accountId: 'acc1', symbol: t.symbol, side: t.side, quantity: t.quantity, pnl: t.pnl, fees: t.fees, grossPnl: t.grossPnl,
      externalId: t.externalId, importSource: 'mt5', idempotencyKey: `imp|acc1|mt5|${t.externalId}-acc1`, openDate: t.openDate, closeDate: t.closeDate,
    });
  });
});

describe('closedItemToTrade', () => {
  const item = { positionId: '123', symbol: 'EURUSD.m', side: 'BUY', volume: 0.1, entryPrice: 1.0812, exitPrice: 1.085, openTime: '2026-12-01T09:00:00Z', closeTime: '2026-12-01T11:30:00Z', grossProfit: 38, commission: -0.7, swap: -0.1, fee: -0.2 };

  it('maps the contract fields: symbol suffix stripped, fees = -(commission+swap+fee), times as ISO instants', () => {
    const t = closedItemToTrade(item, 'mt5');
    expect(t).toMatchObject({ symbol: 'EURUSD', externalId: 'mt5:123', importSource: 'mt5', quantity: 0.1, openDate: '2026-12-01T09:00:00.000Z', grossPnl: 38, assetClass: 'forex', contractMultiplier: 100000 });
    expect(t.fees).toBeCloseTo(1.0);
    expect(t.pnl).toBeCloseTo(37);
  });

  it('cTrader positions use the cTrader source', () => {
    expect(closedItemToTrade(item, 'ctrader')).toMatchObject({ externalId: 'ctrader:123', importSource: 'ctrader' });
  });

  it.each([
    ['a missing position id', { positionId: undefined }],
    ['a bad side', { side: 'LONG' }],
    ['zero volume', { volume: 0 }],
    ['a string price', { entryPrice: '1.1' }],
    ['a bad time', { closeTime: 'yesterday' }],
    ['no gross profit', { grossProfit: undefined }],
  ])('rejects %s', (_n, patch) => {
    expect(() => closedItemToTrade({ ...item, ...patch }, 'mt5')).toThrow(ItemError);
  });
});

describe('fillItemToFill', () => {
  const fill = { fillId: 'EXEC1', orderId: 'O1', symbol: 'NIFTY25DEC24000CE', exchange: 'NFO', side: 'BUY', quantity: 75, price: 102.5, time: '2026-12-01T04:00:00Z', fee: 20, assetClass: 'options', contractMultiplier: 1, underlying: 'NIFTY', optionType: 'call', strike: 24000, expiry: '2026-12-25' };

  it('maps a FillItem; the fee is the fill\'s listed charge', () => {
    expect(fillItemToFill(fill)).toMatchObject({ tradeId: 'EXEC1', orderId: 'O1', side: 'BUY', quantity: 75, price: 102.5, time: '2026-12-01T04:00:00.000Z', optionType: 'call', strike: 24000, charges: { other: 20, brokerage: 0 } });
  });

  it.each([['absent', undefined], ['zero', 0]])('a fill whose fee is %s has no listed charges, so the broker plan estimate applies', (_n, fee) => {
    expect(fillItemToFill({ ...fill, fee }).charges).toBeUndefined();
  });

  it.each([['an unknown asset class', { assetClass: 'bond' }], ['a negative fee', { fee: -1 }], ['no fill id', { fillId: '' }], ['a bad option type', { optionType: 'x' }]])('rejects %s', (_n, patch) => {
    expect(() => fillItemToFill({ ...fill, ...patch })).toThrow(ItemError);
  });
});

describe('ids', () => {
  it('connectionRef is c_ + the first 20 hex of sha256(platform|lower(server)|account), case-insensitive on the server', () => {
    const a = connectionRefOf('mt5', 'ICMarketsSC-Live07', '5012345');
    expect(a).toMatch(/^c_[0-9a-f]{20}$/);
    expect(connectionRefOf('mt5', 'icmarketssc-live07', '5012345')).toBe(a);
    expect(connectionRefOf('mt5', 'ICMarketsSC-Live07', '5012346')).not.toBe(a);
  });

  it('heldId is the first 20 hex of sha256 of the primary key', () => {
    expect(heldIdOf('imp|a|mt5|mt5:1')).toMatch(/^[0-9a-f]{20}$/);
    expect(heldIdOf('imp|a|mt5|mt5:1')).toBe(heldIdOf('imp|a|mt5|mt5:1'));
  });
});
