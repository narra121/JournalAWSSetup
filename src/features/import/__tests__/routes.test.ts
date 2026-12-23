import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeQuota, memoryStore, post, tradeSource, withUser } from '../../__tests__/helpers';
import { brokerage, estimateCharges, ratesFor, totalCharges } from '../charges/india';
import { buildEpisodes } from '../roundtrip';
import { importApp, REPARSE_WINDOW_MS } from '../routes';
import { importKey } from '../service';
import type { Fill } from '../types';

const file = (n: string) => readFileSync(join(__dirname, '..', 'fixtures', n)).toString('base64');

function setup(opts: { limit?: number; imported?: string[]; clock?: { t: number } } = {}) {
  const clock = opts.clock ?? { t: Date.parse('2026-11-11T10:00:00Z') };
  const store = memoryStore();
  const q = fakeQuota({ broker_import: opts.limit ?? 3 });
  const app = withUser(importApp({ store, trades: tradeSource([], opts.imported), now: () => new Date(clock.t) }), 'u1', q.quota);
  return { app, q, store, clock };
}
const body = (name: string, extra: object = {}) => ({ source: 'auto', fileName: name, contentBase64: file(name), ...extra });

describe('GET /sources', () => {
  it('lists every source with export instructions', async () => {
    const { app } = setup();
    const { data } = (await (await app.request('/sources')).json()) as any;
    const ids = data.sources.map((s: any) => s.id);
    expect(ids).toEqual(expect.arrayContaining(['zerodha', 'dhan', 'upstox', 'angelone', 'groww', 'mt4', 'mt5', 'generic_csv', 'zerodha_pnl']));
    expect(data.sources.every((s: any) => s.howToExport && s.fileTypes.length && s.sampleColumns.length)).toBe(true);
  });
});

describe('POST /parse', () => {
  it('parses, wraps in the envelope and uses one import unit', async () => {
    const { app, q } = setup();
    const res = await post(app, '/parse', body('zerodha.csv'));
    expect(res.status).toBe(200);
    const j = (await res.json()) as any;
    expect(j.success).toBe(true);
    expect(j.data.detectedSource).toBe('zerodha');
    expect(j.data.trades).toHaveLength(3);
    expect(j.data.fileHash).toBeUndefined();
    expect(q.used.broker_import).toBe(1);
  });

  it('costs nothing when the file is unknown or yields no trades', async () => {
    const { app, q } = setup();
    const res = await post(app, '/parse', { source: 'auto', fileName: 'x.csv', contentBase64: Buffer.from('a,b\n1,2\n').toString('base64') });
    expect(((await res.json()) as any).data).toMatchObject({ detectedSource: 'unknown', trades: [] });
    expect(q.calls).toHaveLength(0);
  });

  it('402 with the contract shape and no trades when the quota is used up', async () => {
    const { app } = setup({ limit: 0 });
    const res = await post(app, '/parse', body('dhan.csv'));
    expect(res.status).toBe(402);
    const j = (await res.json()) as any;
    expect(j).toMatchObject({ success: false, errorCode: 'QUOTA_EXCEEDED', error: { feature: 'broker_import', limit: 0 } });
    expect(j.data).toBeUndefined();
  });

  it('BE-R13: the same file re-parsed within 30 minutes (other account/mapping) is free; after the window it costs again', async () => {
    const { app, q, clock } = setup();
    await post(app, '/parse', body('upstox.csv', { accountId: 'acc1' }));
    clock.t += REPARSE_WINDOW_MS - 1000;
    const again = await post(app, '/parse', body('upstox.csv', { accountId: 'acc2', utcOffsetMinutes: 330 }));
    expect(again.status).toBe(200);
    expect(q.used.broker_import).toBe(1);
    clock.t += 2000;
    await post(app, '/parse', body('upstox.csv', { accountId: 'acc1' }));
    expect(q.used.broker_import).toBe(2);
    await post(app, '/parse', body('dhan.csv'));
    expect(q.used.broker_import).toBe(3);
  });

  it('a different user does not share the free re-parse', async () => {
    const a = setup({ limit: 3 });
    await post(a.app, '/parse', body('mt4.html'));
    const b = fakeQuota({ broker_import: 3 });
    const app2 = withUser(importApp({ store: a.store, trades: tradeSource([]), now: () => new Date('2026-11-11T10:05:00Z') }), 'u2', b.quota);
    await post(app2, '/parse', body('mt4.html'));
    expect(b.used.broker_import).toBe(1);
  });

  it('marks trades already imported into the account', async () => {
    const first = await post(setup().app, '/parse', body('angelone.csv'));
    const trades = ((await first.json()) as any).data.trades;
    const { app } = setup({ imported: [importKey('acc1', trades[0])] });
    const j = (await (await post(app, '/parse', body('angelone.csv', { accountId: 'acc1' }))).json()) as any;
    expect(j.data.duplicates).toBe(1);
    expect(j.data.trades.filter((t: any) => t.duplicate)).toHaveLength(1);
    expect(j.data.warnings.join(' ')).toMatch(/already imported/);
    expect(importKey('acc1', trades[0])).toBe(`imp|acc1|angelone|${trades[0].externalId}`);
  });

  it('a file whose trades are all already in the account costs no import (BE-055); one new trade does', async () => {
    const first = setup();
    const r1 = (await (await post(first.app, '/parse', body('zerodha.csv', { accountId: 'acc1' }))).json()) as any;
    const keys = r1.data.trades.map((t: any) => importKey('acc1', t));

    const all = setup({ imported: keys });
    const j = (await (await post(all.app, '/parse', body('zerodha.csv', { accountId: 'acc1' }))).json()) as any;
    expect(j.data.duplicates).toBe(3);
    expect(all.q.calls).toHaveLength(0);
    expect(all.store.items.size).toBe(0);

    const some = setup({ imported: keys.slice(0, 2) });
    const k = (await (await post(some.app, '/parse', body('zerodha.csv', { accountId: 'acc1' }))).json()) as any;
    expect(k.data.duplicates).toBe(2);
    expect(some.q.used.broker_import).toBe(1);
  });

  it('without an accountId nothing is flagged as a duplicate and the unit is used', async () => {
    const { app, q } = setup({ imported: ['whatever'] });
    await post(app, '/parse', body('zerodha.csv'));
    expect(q.used.broker_import).toBe(1);
  });

  it('returns a mapping step for an unrecognised generic csv and no quota use', async () => {
    const { app, q } = setup();
    const csv = Buffer.from('Foo,Bar,Baz\n1,2,3\n').toString('base64');
    const j = (await (await post(app, '/parse', { source: 'generic_csv', fileName: 'g.csv', contentBase64: csv })).json()) as any;
    expect(j.data.columns.headers).toEqual(['Foo', 'Bar', 'Baz']);
    expect(j.data.trades).toEqual([]);
    expect(q.calls).toHaveLength(0);
  });

  it.each([
    [{ source: 'nope', fileName: 'a', contentBase64: 'QQ==' }],
    [{ source: 'auto', fileName: '', contentBase64: 'QQ==' }],
    [{ source: 'auto', fileName: 'a' }],
    [{ source: 'auto', fileName: 'a', contentBase64: 'QQ==', utcOffsetMinutes: 9999 }],
    [{ source: 'auto', fileName: 'a', contentBase64: 'QQ==', mapping: { evil: 'x' } }],
    [{ source: 'auto', fileName: 'a', contentBase64: 'QQ==', accountId: 5 }],
    [{ source: 'auto', fileName: 'a', contentBase64: 'QQ==', timeZone: 'Mars/Olympus' }],
    [{ source: 'auto', fileName: 'a', contentBase64: 'QQ==', timeZone: 42 }],
  ])('400 for invalid body %#', async (b) => {
    expect((await post(setup().app, '/parse', b)).status).toBe(400);
  });

  it('413 above the size limit', async () => {
    const res = await post(setup().app, '/parse', { source: 'auto', fileName: 'big.csv', contentBase64: 'A'.repeat(5_600_001) });
    expect(res.status).toBe(413);
  });
});

describe('India charges', () => {
  const f = (p: Partial<Fill> & Pick<Fill, 'side' | 'quantity' | 'price' | 'time'>): Fill => ({ symbol: 'NIFTY2641324000CE', assetClass: 'options', exchange: 'NSE', tradeId: p.time + p.side, orderId: p.time + p.side, ...p });
  const optionsTrade = (day: string) =>
    buildEpisodes([f({ side: 'BUY', quantity: 75, price: 100, time: `${day}T04:00:00.000Z` }), f({ side: 'SELL', quantity: 75, price: 120, time: `${day}T05:00:00.000Z` })]).episodes;

  it('uses the rates in force on the trade date (STT on options sell premium)', () => {
    const stt = (day: string) => estimateCharges(optionsTrade(day), 'zerodha')[0]!.stt;
    expect(stt('2024-09-20')).toBe(5.63); // 0.0625% × 9,000 = 5.625
    expect(stt('2024-10-15')).toBe(9); // 0.1% × 9,000
    expect(stt('2026-04-08')).toBe(13.5); // 0.15% × 9,000
    expect(ratesFor('2019-01-01').effectiveFrom).toBe('2020-07-01');
  });

  const futuresTrade = (day: string, exchange = 'NSE') =>
    buildEpisodes([
      f({ symbol: 'NIFTY26APRFUT', assetClass: 'futures', exchange, side: 'BUY', quantity: 75, price: 24000, time: `${day}T04:00:00.000Z` }),
      f({ symbol: 'NIFTY26APRFUT', assetClass: 'futures', exchange, side: 'SELL', quantity: 75, price: 24100, time: `${day}T05:00:00.000Z` }),
    ]).episodes;
  const opt = (day: string) => estimateCharges(optionsTrade(day), 'zerodha')[0]!;

  it('STT before 1 Apr 2023 is futures 0.01% and options 0.05% (FATAX56235)', () => {
    expect(opt('2023-03-31').stt).toBe(4.5); // 0.05% × 9,000
    expect(opt('2023-04-01').stt).toBe(5.63); // 0.0625% × 9,000
    expect(estimateCharges(futuresTrade('2023-03-31'), 'zerodha')[0]!.stt).toBe(180.75); // 0.01% × 18,07,500
    expect(estimateCharges(futuresTrade('2023-04-01'), 'zerodha')[0]!.stt).toBe(225.94); // 0.0125%
    expect(ratesFor('2020-07-01').stt.options.sell).toBe(0.0005);
  });

  it('NSE IPFT is charged both sides from 1 Apr 2023, cut to Rs 0.01 per crore from 1 Mar 2026, outside GST', () => {
    expect(opt('2023-03-31').other).toBe(0);
    expect(opt('2023-04-01').other).toBe(0.08); // Rs 50 per crore × 16,500
    expect(opt('2026-02-28').other).toBe(0.08);
    expect(opt('2026-03-01').other).toBe(0);
    expect(estimateCharges(futuresTrade('2024-10-15'), 'zerodha')[0]!.other).toBe(3.61); // Rs 10 per crore × 36,07,500
    expect(estimateCharges(futuresTrade('2024-10-15', 'BFO'), 'zerodha')[0]!.other).toBe(0);
    // GST = 18% of brokerage 40 + exchange + SEBI 0.0165; IPFT not in the base.
    expect(opt('2026-02-28').gst).toBe(8.24);
  });

  it('NSE transaction charge follows FA73061 from 1 Mar 2026', () => {
    expect(opt('2026-02-28').exchange).toBe(5.78); // 0.03503% × 16,500
    expect(opt('2026-03-01').exchange).toBe(5.86); // 0.0355299% × 16,500
    expect(opt('2026-03-01').gst).toBe(8.26);
    expect(estimateCharges(futuresTrade('2026-02-28'), 'zerodha')[0]!.exchange).toBe(62.41); // 0.00173% × 36,07,500
    expect(estimateCharges(futuresTrade('2026-03-01'), 'zerodha')[0]!.exchange).toBe(66.01); // 0.0018299%
  });

  it('NSE cash: IPFT Rs 10 per crore from 1 Apr 2023; transaction charge Rs 306.99 per crore from 1 Mar 2026', () => {
    expect(ratesFor('2023-03-31').ipft.intraday).toBe(0);
    expect(ratesFor('2023-04-01').ipft.delivery).toBe(0.000001);
    expect(ratesFor('2026-02-28').exchange.intraday.nse).toBe(0.0000297);
    expect(ratesFor('2026-03-01').exchange.intraday.nse).toBe(0.000030699);
  });

  it('exercise STT is 0.125% of intrinsic value, 0.15% from 1 Apr 2026 (FATAX73524)', () => {
    expect(ratesFor('2021-01-04').sttExercise).toBe(0.00125);
    expect(ratesFor('2026-03-31').sttExercise).toBe(0.00125);
    expect(ratesFor('2026-04-01').sttExercise).toBe(0.0015);
  });

  it('brokerage per order follows each plan', () => {
    expect(brokerage('zerodha', 'delivery', 100000)).toBe(0);
    expect(brokerage('zerodha', 'intraday', 100000)).toBe(20);
    expect(brokerage('zerodha', 'intraday', 10000)).toBeCloseTo(3, 10);
    expect(brokerage('zerodha', 'options', 5000)).toBe(20);
    expect(brokerage('upstox', 'delivery', 400)).toBe(10);
    expect(brokerage('groww', 'delivery', 100)).toBe(5);
  });

  it('orders split across fills are charged once per order, shared by turnover', () => {
    const eps = buildEpisodes([
      f({ side: 'BUY', quantity: 75, price: 100, time: '2026-04-08T04:00:00.000Z', orderId: 'O1', tradeId: 'a' }),
      f({ side: 'BUY', quantity: 75, price: 100, time: '2026-04-08T04:00:01.000Z', orderId: 'O1', tradeId: 'b' }),
      f({ side: 'SELL', quantity: 150, price: 110, time: '2026-04-08T05:00:00.000Z', orderId: 'O2', tradeId: 'c' }),
    ]).episodes;
    expect(estimateCharges(eps, 'zerodha')[0]!.brokerage).toBe(40);
  });

  it('returns null for segments it cannot estimate and totals add up', () => {
    const cds = buildEpisodes([f({ symbol: 'USDINR', assetClass: 'futures', exchange: 'CDS', side: 'BUY', quantity: 1000, price: 83, time: '2026-04-08T04:00:00.000Z' }), f({ symbol: 'USDINR', assetClass: 'futures', exchange: 'CDS', side: 'SELL', quantity: 1000, price: 83.1, time: '2026-04-08T05:00:00.000Z' })]).episodes;
    expect(estimateCharges(cds, 'zerodha')).toEqual([null]);
    const c = estimateCharges(optionsTrade('2026-04-08'), 'zerodha')[0]!;
    expect(totalCharges(c)).toBeCloseTo(c.brokerage + c.stt + c.exchange + c.sebi + c.stamp + c.gst, 2);
  });
});

describe('POST /parse with the ledger', () => {
  it('marks a trade the ledger holds as deleted earlier and counts it', async () => {
    const parsed = (await (await post(setup().app, '/parse', body('mt4.html'))).json()) as any;
    const first = parsed.data.trades[0];
    const key = importKey('acc1', first);
    const states = new Map([[key, { state: 'deleted' as const, tradeId: 'T9' }]]);
    const store = memoryStore();
    const app = withUser(
      importApp({ store, trades: tradeSource([]), now: () => new Date('2026-11-11T10:00:00Z'), ledger: { keyStates: async (_u, keys) => new Map(keys.filter((k) => states.has(k)).map((k) => [k, states.get(k)!])) } }),
      'u1',
      fakeQuota({ broker_import: 3 }).quota,
    );
    const res = (await (await post(app, '/parse', body('mt4.html', { accountId: 'acc1' }))).json()) as any;
    expect(res.data.deletedEarlier).toBe(1);
    expect(res.data.trades[0]).toMatchObject({ externalId: first.externalId, deletedEarlier: true });
    expect(res.data.trades.slice(1).every((t: any) => !t.deletedEarlier)).toBe(true);
  });
});
