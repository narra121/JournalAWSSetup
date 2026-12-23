import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeFile } from '../decode';
import { parserById } from '../registry';
import { parseImport } from '../service';
import type { ParserOutput } from '../types';

// Real NinjaTrader 8 exports (fixtures/ninjatrader/README.md). Expected figures were computed from the files with
// .unlazy/tradequt-import-fix/scratch/nt_oracle.py: Executions = Σ(sell − buy) × point value per flat instrument and
// the Commission column; Trades = the Profit, Commission and "Cum. net profit" columns.
const FIX = join(__dirname, '..', 'fixtures', 'ninjatrader');
const raw = (name: string) => readFileSync(join(FIX, name), 'utf8');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const run = (name: string, extra: object = {}, text = raw(name)) => parseImport({ source: 'auto', fileName: name, contentBase64: b64(text), ...extra });
const parseRaw = (name: string, text = raw(name)): ParserOutput =>
  parserById('ninjatrader')!.parse(decodeFile(b64(text), name), { utcOffsetMinutes: 0, warnings: [] });
const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

describe('ninjatrader executions export', () => {
  it('TradeFoundry: 404 fills, every position flat, gross and commission equal the file', () => {
    const out = parseRaw('tradefoundry_executions.csv');
    expect(out.kind === 'fills' && out.fills).toHaveLength(404);
    const r = run('tradefoundry_executions.csv');
    expect(r.detectedSource).toBe('ninjatrader');
    expect(r.skipped).toBe(0);
    expect(sum(r.trades.map((t) => t.grossPnl))).toBe(-1335);
    expect(sum(r.trades.map((t) => t.fees))).toBe(214.72);
    expect(r.trades.every((t) => t.chargesEstimated === false)).toBe(true);
    expect(r.warnings.join(' ')).not.toMatch(/no opening fill|still open/);
  });

  it('the Execution ID is the fill id and the symbol keeps the contract month', () => {
    const out = parseRaw('tradefoundry_executions.csv');
    expect(out.kind === 'fills' && out.fills[0]).toMatchObject({ symbol: 'MES 06-23', tradeId: '2f4fdf57e5d643e9a56503dfbbf109cd', orderId: 'eb6fd5baf1e54943acd66d9dd5d8fdcc', side: 'SELL', quantity: 1, price: 4169.25, assetClass: 'futures', contractMultiplier: 5 });
  });

  it('genesis backtest (newest first, many equal timestamps): each day nets to the same P&L as its Trades export', () => {
    const r = run('genesis_executions.csv');
    expect(r.trades).toHaveLength(60); // two entries held together close as one position; the Trades export lists them as 120 rows
    expect(sum(r.trades.map((t) => t.grossPnl))).toBe(-561.25);
    expect(sum(r.trades.map((t) => t.fees))).toBe(228);
    const sibling = run('genesis_trades.csv');
    expect(sibling.trades).toHaveLength(120);
    const byDay = (x: typeof r) => {
      const m = new Map<string, number>();
      for (const t of x.trades) m.set(t.closeDate.slice(0, 10), sum([m.get(t.closeDate.slice(0, 10)) ?? 0, t.pnl]));
      return [...m].sort();
    };
    expect(byDay(r)).toEqual(byDay(sibling));
    expect(sum(r.trades.map((t) => t.pnl))).toBe(-789.25);
  });

  it.each(['tradefoundry_executions.csv', 'genesis_executions.csv'])('%s: replaying the parsed fills reproduces the Position column on every row', (name) => {
    const out = parseRaw(name);
    const printed = new Map<string, number>();
    for (const r of raw(name).trim().split(String.fromCharCode(10)).slice(1)) {
      const c = r.replace(String.fromCharCode(13), '').split(',');
      printed.set(c[5], c[7] === '-' ? 0 : +c[7].split(' ')[0] * (c[7].endsWith('L') ? 1 : -1));
    }
    const net = new Map<string, number>();
    for (const f of out.kind === 'fills' ? out.fills : []) {
      const key = `${f.account}|${f.symbol}`;
      net.set(key, (net.get(key) ?? 0) + (f.side === 'BUY' ? f.quantity : -f.quantity));
      expect(net.get(key)).toBe(printed.get(f.tradeId));
    }
    expect(printed.size).toBe(out.kind === 'fills' ? out.fills.length : -1);
  });

  it('theTraderLog: no Position or Order ID values, five instruments, totals equal the file', () => {
    const r = run('thetraderlog_executions.csv');
    expect(r.detectedSource).toBe('ninjatrader');
    expect(new Set(r.trades.map((t) => t.symbol.split(' ')[0]))).toEqual(new Set(['NQ', 'MNQ', 'MES', 'ES', 'YM']));
    expect(sum(r.trades.map((t) => t.grossPnl))).toBe(10667);
    expect(sum(r.trades.map((t) => t.fees))).toBe(636.82);
    expect(r.warnings.join(' ')).not.toMatch(/no opening fill|still open/);
  });

  it('a file that starts mid-position drops the exit it cannot pair instead of opening a phantom position', () => {
    const lines = raw('tradefoundry_executions.csv').split(/\r?\n/);
    const cut = [lines[0], ...lines.slice(2)].join('\n');
    const full = run('tradefoundry_executions.csv');
    const r = run('tradefoundry_executions.csv', {}, cut);
    expect(r.trades).toHaveLength(full.trades.length - 1);
    expect(r.warnings.join(' ')).toMatch(/1 closing fills had no opening fill/);
    expect(r.warnings.join(' ')).not.toMatch(/still open/);
  });

  it('positions of different accounts stay apart and the file says so', () => {
    const r = run('tradefoundry_executions.csv');
    expect(r.warnings.join(' ')).toMatch(/2 accounts: Sim101, SimPaperEdge/);
  });

  it('times are the platform clock: the chosen zone applies, else the offset', () => {
    const first = (extra: object) => run('tradefoundry_executions.csv', extra).trades[0].openDate;
    expect(first({})).toBe('2023-05-23T14:16:59.000Z');
    expect(first({ timeZone: 'America/Chicago' })).toBe('2023-05-23T19:16:59.000Z');
    expect(first({ utcOffsetMinutes: 330 })).toBe('2023-05-23T08:46:59.000Z');
  });

  it('day-first dates (a non-US Windows region) are read from the file itself', () => {
    const swapped = raw('genesis_executions.csv').replace(/,(\d{1,2})\/(\d{1,2})\/(\d{4}) /g, ',$2/$1/$3 ');
    const a = run('genesis_executions.csv'), b = run('genesis_executions.csv', {}, swapped);
    expect(b.trades.map((t) => t.openDate)).toEqual(a.trades.map((t) => t.openDate));
  });

  it('an unknown contract root has no point value and the user is told P&L is in points', () => {
    const odd = raw('genesis_executions.csv').replace(/MES 09-26/g, 'ZZ 09-26');
    const r = run('genesis_executions.csv', {}, odd);
    expect(r.trades[0].contractMultiplier).toBeUndefined();
    expect(r.warnings.join(' ')).toMatch(/ZZ: point value unknown/);
  });
});

describe('ninjatrader trades export', () => {
  it('Monte Carlo: 267 trades, net profit, commission and Cum. net profit equal the file', () => {
    const out = parseRaw('montecarlo_trades.csv');
    expect(out.kind === 'closed' && out.trades).toHaveLength(267);
    const r = run('montecarlo_trades.csv');
    expect(r.detectedSource).toBe('ninjatrader');
    expect(r.trades).toHaveLength(267);
    expect(sum(r.trades.map((t) => t.pnl))).toBe(31942.08);
    expect(sum(r.trades.map((t) => t.fees))).toBe(1537.92);
    expect(r.trades[0]).toMatchObject({ symbol: 'NQ MAR26', side: 'SELL', quantity: 1, entryPrice: 22027.25, exitPrice: 21988.5, grossPnl: 775, fees: 5.76, pnl: 769.24, contractMultiplier: 20, assetClass: 'futures' });
  });

  it('Profit is net of commission: gross = Profit + Commission', () => {
    const r = run('genesis_trades.csv');
    expect(r.trades).toHaveLength(120);
    expect(sum(r.trades.map((t) => t.pnl))).toBe(-789.25);
    expect(sum(r.trades.map((t) => t.grossPnl))).toBe(-561.25);
  });

  it('ORB and analyzer samples total to their Cum. net profit', () => {
    expect(sum(run('orb_trades.csv').trades.map((t) => t.pnl))).toBe(11962.5);
    expect(sum(run('analyzer_trades.csv').trades.map((t) => t.pnl))).toBe(1415);
  });

  it('there is no id column: the id is built from the row, stable across re-parses and distinct per row', () => {
    const a = run('montecarlo_trades.csv'), b = run('montecarlo_trades.csv');
    expect(a.trades.map((t) => t.externalId)).toEqual(b.trades.map((t) => t.externalId));
    expect(new Set(a.trades.map((t) => t.externalId)).size).toBe(267);
    expect(a.trades[0].externalId).toMatch(/^ninjatrader:row:/);
  });

  it('the Trades export is closed trades and the Executions export is fills', () => {
    expect(parseRaw('orb_trades.csv').kind).toBe('closed');
    expect(parseRaw('genesis_executions.csv').kind).toBe('fills');
  });
});
