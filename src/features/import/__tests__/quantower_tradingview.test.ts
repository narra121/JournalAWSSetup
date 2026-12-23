import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseImport } from '../service';

// Real exports (fixtures/quantower, fixtures/tradingview; both from demo or paper accounts).
const FIX = join(__dirname, '..', 'fixtures');
const raw = (path: string) => readFileSync(join(FIX, path), 'utf8');
const run = (path: string, extra: object = {}, text = raw(path)) => parseImport({ source: 'auto', fileName: path, contentBase64: Buffer.from(text, 'utf8').toString('base64'), ...extra });
const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

describe('quantower trades export', () => {
  it('6 fills pair into 3 trades; gross, fee and net equal the file\'s Gross P/L, Fee and Net P/L columns', () => {
    const r = run('quantower/trades.csv');
    expect(r.detectedSource).toBe('quantower');
    expect(r.trades).toHaveLength(3);
    expect(r.skipped).toBe(0);
    expect(sum(r.trades.map((t) => t.grossPnl))).toBe(26.25); // 3.75 + 0 + 7.5 + 0 + 15 + 0
    expect(sum(r.trades.map((t) => t.fees))).toBe(0);
    expect(sum(r.trades.map((t) => t.pnl))).toBe(26.25);
    expect(r.warnings.join(' ')).not.toMatch(/no opening fill|still open/);
  });

  it('the Trade ID is the fill id and the point value comes from Trade value / (Quantity × Price)', () => {
    const r = run('quantower/trades.csv', { accountId: 'acc1' });
    const t = r.trades.find((x) => x.entryPrice === 7554.5)!;
    expect(t).toMatchObject({ symbol: 'MESU26', side: 'SELL', quantity: 1, exitPrice: 7551.5, contractMultiplier: 5, assetClass: 'futures' });
    expect(t.externalId).toBe('quantower:0155050d-7827-4963-8b09-c3e59d880778:44696606-0bb4-4831-9c89-b55bc649ba01');
    expect(t.fillKeys).toEqual(['fill|acc1|quantower|2026-07-05|0155050d-7827-4963-8b09-c3e59d880778', 'fill|acc1|quantower|2026-07-05|44696606-0bb4-4831-9c89-b55bc649ba01']);
  });

  it('the file has no zone: the chosen zone applies, else the offset', () => {
    const first = (extra: object) => run('quantower/trades.csv', extra).trades[0].openDate;
    expect(first({})).toBe('2026-07-05T17:04:32.000Z');
    expect(first({ timeZone: 'America/Chicago' })).toBe('2026-07-05T22:04:32.000Z');
  });
});

describe('tradingview paper order history', () => {
  const BALANCE = raw('tradingview/paper_balance_history.csv')
    .split('\n')
    .slice(1)
    .map((l) => /^([^,]+),[^,]*,[^,]*,([^,]+),/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ time: m[1], pnl: +m[2] }));

  it('detected as TradingView; only Filled orders are fills', () => {
    const r = run('tradingview/paper_order_history.csv');
    expect(r.detectedSource).toBe('tradingview');
    expect(r.warnings.join(' ')).toMatch(/Cancelled orders were skipped|not filled/);
  });

  it('every close from 2026-06-17 14:14 on equals the paper account\'s own Realized PnL (time and value)', () => {
    const closes = run('tradingview/paper_order_history.csv').trades
      .filter((t) => t.closeDate >= '2026-06-17T14:14:00')
      .map((t) => ({ time: t.closeDate.slice(0, 19).replace('T', ' '), pnl: t.grossPnl }))
      .sort((a, b) => a.time.localeCompare(b.time));
    const printed = BALANCE.filter((b) => b.time >= '2026-06-17 14:14').sort((a, b) => a.time.localeCompare(b.time));
    expect(closes).toEqual(printed);
    expect(sum(closes.map((c) => c.pnl))).toBe(86.5);
  });

  it('the order id is the fill id; micro contract point values come from the file\'s own balance history', () => {
    const r = run('tradingview/paper_order_history.csv');
    expect(r.trades.find((t) => t.symbol === 'MCL1!')).toMatchObject({ contractMultiplier: 100, assetClass: 'futures' });
    expect(r.trades.find((t) => t.symbol === 'MES1!')).toMatchObject({ contractMultiplier: 5 });
    expect(r.trades.find((t) => t.externalId.endsWith(':3246850422'))).toBeDefined();
  });
});
