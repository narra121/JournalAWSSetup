import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseImport } from '../service';

// Real cTrader statements (fixtures/ctrader/README.md). Each Deals block ends with a row that prints the Commissions
// and Net totals; the expected figures below are those printed numbers.
const FIX = join(__dirname, '..', 'fixtures', 'ctrader');
const raw = (name: string) => readFileSync(join(FIX, name), 'utf8');
const run = (name: string, extra: object = {}, text = raw(name)) => parseImport({ source: 'auto', fileName: name, contentBase64: Buffer.from(text, 'utf8').toString('base64'), ...extra });
const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

const FILES: [string, number, number, number][] = [
  ['statement_sgd.csv', 284, -115.07, 1634.69],
  ['statement_usd_a.csv', 564, -1767.83, -19489.01],
  ['statement_usd_b.csv', 96, -22.2, 163.22],
  ['statement_usd_c.csv', 471, -2560.39, -6874.49],
];

describe('cTrader statement', () => {
  it.each(FILES)('%s: %i deals, Commissions and Net equal the printed totals', (name, count, commissions, net) => {
    const r = run(name);
    expect(r.detectedSource).toBe('ctrader');
    expect(r.trades).toHaveLength(count);
    expect(r.skipped).toBe(0);
    expect(sum(r.trades.map((t) => t.fees))).toBe(-commissions);
    expect(sum(r.trades.map((t) => t.pnl))).toBe(net);
  });

  it('a deal maps to one closed trade: the opening direction is the side, the Deal ID is the id, times use the header offset', () => {
    const t = run('statement_sgd.csv').trades.find((x) => x.externalId === 'ctrader:DID311884209')!;
    expect(t).toMatchObject({ symbol: 'VIX', side: 'SELL', quantity: 64.2, entryPrice: 19.12, exitPrice: 19.35, fees: 0, pnl: -19.03, grossPnl: -19.03, importSource: 'ctrader' });
    expect(t.openDate).toBe('2026-07-30T01:06:49.000Z'); // 09:06:49 in UTC+8; milliseconds are not kept
    expect(t.closeDate).toBe('2026-07-30T01:06:49.000Z');
  });

  it('commissions are costs and gross is Net plus them', () => {
    const t = run('statement_usd_a.csv').trades.find((x) => x.externalId === 'ctrader:DID321664817')!;
    expect(t).toMatchObject({ symbol: 'KO.US', side: 'BUY', quantity: 17, fees: 0.68, pnl: -18.06 });
    expect(t.grossPnl).toBe(-17.38);
  });

  it('a forex pair carries the standard lot size; other symbols leave the multiplier unset', () => {
    const r = run('statement_usd_a.csv');
    expect(r.trades.find((x) => x.symbol === 'SGDJPY')).toMatchObject({ assetClass: 'forex', contractMultiplier: 100000 });
    expect(r.trades.find((x) => x.symbol === 'KO.US')?.contractMultiplier).toBeUndefined();
  });

  it('the header names the statement time zone and the user offset does not change it', () => {
    const a = run('statement_sgd.csv').trades[0].openDate;
    expect(run('statement_sgd.csv', { utcOffsetMinutes: 330, timeZone: 'Asia/Kolkata' }).trades[0].openDate).toBe(a);
  });

  it('Positions, Orders, Transactions and Summary sections are not trades', () => {
    const r = run('statement_usd_c.csv');
    expect(r.trades.every((t) => /^ctrader:DID\d+$/.test(t.externalId))).toBe(true);
  });
});
