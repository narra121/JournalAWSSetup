import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeRithmic, sec, type FakeFill, type FakeRithmic } from './fakeRithmic';
import { contractOf, rithmicConnector } from '../pull/rithmic/connector';
import { nextRithmicPoll } from '../pull/rithmic/schedule';
import { TEMPLATE } from '../pull/rithmic/session';
import { connectionRefOf } from '../ingest';
import { TransientError, type PollResult, type PullDeps, type PullState, type RithmicCredential } from '../pull/types';

let fake: FakeRithmic;
const NOW = new Date('2026-12-02T10:00:00Z');
const CRED: RithmicCredential = { username: 'u', password: 'p', systemName: 'Rithmic Test', gateway: 'test' };
const deps = (extra: Partial<PullDeps> = {}): PullDeps => ({ fetch, now: () => NOW, rithmicUrl: () => fake.url, ...extra });
const state = (extra: Partial<PullState> = {}): PullState => ({ accountId: 'acc', brokerAccount: 'ACC1', backfillFrom: null, tokenExpiresAt: null, cursor: null, ...extra });
const poll = (s: Partial<PullState> = {}, d: Partial<PullDeps> = {}): Promise<PollResult> => rithmicConnector.poll({ state: state(s), credential: CRED, deps: deps(d) });
const fill = (n: number, extra: Partial<FakeFill> = {}): FakeFill => ({ account: 'ACC1', basket: `B${n}`, fillId: `F${n}`, symbol: 'ESZ6', side: 'BUY', size: 1, price: 5000, ssboe: sec('2026-12-01T15:00:00Z') + n, ...extra });
const requestsOf = (t: number) => fake.requests.filter((r) => r.template_id === t);

beforeEach(async () => {
  fake = await startFakeRithmic();
});
afterEach(async () => {
  await fake.close();
});

describe('contractOf', () => {
  it.each([
    ['ESZ6', '2026-12-01T00:00:00Z', 'ES', 'ES 12-26'],
    ['MNQH7', '2026-12-01T00:00:00Z', 'MNQ', 'MNQ 03-27'],
    ['6EZ6', '2026-12-01T00:00:00Z', '6E', '6E 12-26'],
    ['ESZ4', '2024-11-20T00:00:00Z', 'ES', 'ES 12-24'],
    ['CLF7', '2026-12-01T00:00:00Z', 'CL', 'CL 01-27'],
  ])('%s → %s', (symbol, at, root, shown) => {
    expect(contractOf(symbol, Date.parse(at))).toEqual({ root, symbol: shown });
  });
  it('is null for a symbol that is not root + month + year', () => expect(contractOf('ESZ6-ESH7', 0)).toBeNull());
});

describe('fill mapping', () => {
  it('maps history rows to FillItems in the NinjaTrader symbol form with the point value and the RMS commission', async () => {
    fake.fills = [fill(2, { side: 'SELL', price: 5010, size: 2, usecs: 250_000 }), fill(1, { side: 'BUY', size: 2 })];
    const res = await poll();
    expect(res.kind).toBe('fills');
    expect(res.items).toEqual([
      { kind: 'fill', ref: 'B1:F1', fillId: 'B1:F1', orderId: 'B1', symbol: 'ES 12-26', exchange: 'CME', assetClass: 'futures', side: 'BUY', quantity: 2, price: 5000, time: '2026-12-01T15:00:01.000Z', contractMultiplier: 50, fee: 5 },
      { kind: 'fill', ref: 'B2:F2', fillId: 'B2:F2', orderId: 'B2', symbol: 'ES 12-26', exchange: 'CME', assetClass: 'futures', side: 'SELL', quantity: 2, price: 5010, time: '2026-12-01T15:00:02.250Z', contractMultiplier: 50, fee: 5 },
    ]);
    expect(requestsOf(TEMPLATE.FILL_HISTORY)[0]).toMatchObject({ account_id: 'ACC1', fcm_id: 'FCM1', ib_id: 'IB1', index_format: 'ssboe', max_record_count: 10000 });
  });

  it.each([['B'], ['BUY'], ['1']])('reads buy as %s', async (side) => {
    fake.fills = [fill(1, { side })];
    expect((await poll()).items[0].side).toBe('BUY');
  });
  it.each([['S'], ['SELL'], ['SS'], ['2'], ['3']])('reads sell as %s', async (side) => {
    fake.fills = [fill(1, { side })];
    expect((await poll()).items[0].side).toBe('SELL');
  });

  it('asks the RMS for fees of the account and omits the fee for a product it does not list', async () => {
    fake.fills = [fill(1), fill(2, { symbol: 'MESZ6' })];
    const res = await poll();
    expect(requestsOf(TEMPLATE.PRODUCT_RMS)[0]).toMatchObject({ account_id: 'ACC1' });
    expect(res.items[0].fee).toBe(2.5);
    expect(res.items[1]).not.toHaveProperty('fee');
  });

  it('a failed RMS request is a warning and the fills still come, with no fee', async () => {
    fake.rates = null;
    fake.fills = [fill(1)];
    const res = await poll();
    expect(res.warning).toBe('Rithmic commission rates were unavailable.');
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).not.toHaveProperty('fee');
  });

  it('marks a fill of a root with no point value for rejection, with the text the user sees', async () => {
    fake.fills = [fill(1, { symbol: 'ZNZ6' }), fill(2, { symbol: 'ESZ6-ESH7' })];
    const res = await poll();
    expect(res.items.map((i) => i.rejectReason)).toEqual(['Unknown futures contract ZN: its point value is missing.', 'Unknown futures contract ESZ6-ESH7: its point value is missing.']);
  });

  it('does not duplicate a fill that two windows both return', async () => {
    const edge = sec('2026-11-25T10:00:00Z');
    fake.fills = [fill(1, { ssboe: edge })];
    const res = await poll({ backfillFrom: '2026-10-26T10:00:00Z' });
    expect(res.items).toHaveLength(1);
  });

  it('skips fills of another account', async () => {
    fake.fills = [fill(1, { account: 'OTHER' })];
    expect((await poll()).items).toEqual([]);
  });

  it('fails when the account is not on the login', async () => {
    await expect(poll({ brokerAccount: 'GONE' })).rejects.toThrow('Rithmic account GONE is not on this login.');
  });
});

describe('reference data', () => {
  const future = (productCode: string, pointValue: number) => ({ product_code: productCode, instrument_type: 'Future', single_point_value: pointValue, min_qprice_change: 0.1 });

  it('asks once per contract and prices a product missing from the built-in table with the point value Rithmic sends', async () => {
    fake.reference = { MGCZ6: future('MGC', 10) };
    fake.fills = [fill(1, { symbol: 'MGCZ6', exchange: 'COMEX' }), fill(2, { symbol: 'MGCZ6', exchange: 'COMEX', side: 'SELL', price: 4010 })];
    const res = await poll();
    expect(requestsOf(TEMPLATE.REFERENCE_DATA).map((r) => [r.symbol, r.exchange])).toEqual([['MGCZ6', 'COMEX']]);
    expect(res.items.map((i) => [i.symbol, i.assetClass, i.contractMultiplier, i.rejectReason])).toEqual([
      ['MGC 12-26', 'futures', 10, undefined],
      ['MGC 12-26', 'futures', 10, undefined],
    ]);
  });

  it("prices each contract with its own answer although Rithmic sends every answer twice", async () => {
    fake.reference = { MESZ6: future('MES', 5), MGCZ6: future('MGC', 10) };
    fake.fills = [fill(1, { symbol: 'MESZ6' }), fill(2, { symbol: 'MGCZ6', exchange: 'COMEX' })];
    const res = await poll();
    expect(res.items.map((i) => [i.symbol, i.contractMultiplier])).toEqual([
      ['MES 12-26', 5],
      ['MGC 12-26', 10],
    ]);
  });

  it('uses the point value Rithmic sends over the built-in table', async () => {
    fake.reference = { ESZ6: future('ES', 49) };
    fake.fills = [fill(1)];
    expect((await poll()).items[0].contractMultiplier).toBe(49);
  });

  it('gives a month Rithmic does not answer for the point value of another month of the same product', async () => {
    fake.reference = { MGCZ6: future('MGC', 10) };
    fake.fills = [fill(1, { symbol: 'MGCQ6' }), fill(2, { symbol: 'MGCZ6' })];
    const res = await poll();
    expect(res.items.map((i) => [i.symbol, i.contractMultiplier])).toEqual([
      ['MGC 08-26', 10],
      ['MGC 12-26', 10],
    ]);
  });

  it('falls back to the built-in table when Rithmic refuses, and still rejects a product neither knows', async () => {
    fake.fills = [fill(1), fill(2), fill(3, { symbol: 'ZNZ6' })];
    const res = await poll();
    expect(requestsOf(TEMPLATE.REFERENCE_DATA).map((r) => r.symbol)).toEqual(['ESZ6', 'ZNZ6']);
    expect(res.items.map((i) => i.contractMultiplier ?? i.rejectReason)).toEqual([50, 50, 'Unknown futures contract ZN: its point value is missing.']);
  });

  it('stops asking after a lookup fails and keeps the fills with the built-in values', async () => {
    fake.dropOn = TEMPLATE.REFERENCE_DATA;
    fake.fills = [fill(1), fill(2, { symbol: 'NQZ6' })];
    const res = await poll();
    expect(requestsOf(TEMPLATE.REFERENCE_DATA)).toHaveLength(1);
    expect(res.items.map((i) => i.contractMultiplier)).toEqual([50, 20]);
  });

  it('rejects options, spreads and equities by the instrument type of the reference data or of the fill', async () => {
    fake.reference = { 'ESZ6 C6000': { product_code: 'ES', instrument_type: 'Future Option', single_point_value: 50 }, 'ESZ6-ESH7': { product_code: 'ES', instrument_type: 'Future Strategy', single_point_value: 50 } };
    fake.fills = [fill(1, { symbol: 'ESZ6 C6000' }), fill(2, { symbol: 'ESZ6-ESH7' }), fill(3, { symbol: 'AAPL', instrumentType: 'Equity' }), fill(4, { instrumentType: 'Future' })];
    const res = await poll();
    expect(res.items.map((i) => i.rejectReason ?? i.contractMultiplier)).toEqual([
      'Rithmic Future Option fills are not imported; only futures are.',
      'Rithmic Future Strategy fills are not imported; only futures are.',
      'Rithmic Equity fills are not imported; only futures are.',
      50,
    ]);
  });
});

describe('10 000 row windows', () => {
  it('halves a window that returns a full page and reads both halves', async () => {
    const base = sec('2026-12-01T00:00:00Z');
    fake.fills = Array.from({ length: 10_500 }, (_, i) => fill(i, { ssboe: base + (i % 50_000) * 2 }));
    const res = await poll();
    expect(res.items).toHaveLength(10_500);
    expect(new Set(res.items.map((i) => i.ref)).size).toBe(10_500);
    expect(requestsOf(TEMPLATE.FILL_HISTORY).length).toBeGreaterThan(1);
  }, 30_000);
});

describe('order-history fallback', () => {
  it('reads FILL notifications for order-history days inside windows with no fill history, and nothing outside them', async () => {
    fake.orderDays = {
      '20261201': [fill(1, { side: 'BUY' }), fill(2, { side: 'SELL', price: 5010 })],
      '20260101': [fill(3)],
    };
    const res = await poll();
    expect(requestsOf(TEMPLATE.ORDER_DATES)).toHaveLength(1);
    expect(requestsOf(TEMPLATE.ORDER_SUMMARY).map((r) => r.date)).toEqual(['20261201']);
    expect(res.items.map((i) => [i.ref, i.side, i.quantity, i.price, i.contractMultiplier])).toEqual([
      ['B1:F1', 'BUY', 1, 5000, 50],
      ['B2:F2', 'SELL', 1, 5010, 50],
    ]);
  });

  it('is not used when fill history has rows', async () => {
    fake.fills = [fill(1)];
    fake.orderDays = { '20261201': [fill(9)] };
    await poll();
    expect(requestsOf(TEMPLATE.ORDER_DATES)).toHaveLength(0);
  });
});

describe('window range, cursor, backfill, more', () => {
  const day = 86_400_000;
  const startOf = () => requestsOf(TEMPLATE.FILL_HISTORY)[0].start_index;

  it('a new connection with no cursor and no backfill starts 7 days back and ends at now', async () => {
    const res = await poll();
    expect(startOf()).toBe(sec(new Date(NOW.getTime() - 7 * day).toISOString()));
    expect(requestsOf(TEMPLATE.FILL_HISTORY)[0].finish_index).toBe(sec(NOW.toISOString()));
    expect(res.cursor).toEqual({ through: NOW.toISOString() });
    expect(res.more).toBeUndefined();
    expect(res.backfillDone).toBeUndefined();
  });

  it('a polled connection reads from 3 days before the cursor', async () => {
    await poll({ cursor: { through: '2026-12-01T00:00:00.000Z' } });
    expect(startOf()).toBe(sec('2026-11-28T00:00:00Z'));
  });

  it('a backfill reads 30-day windows from backfillFrom to now and reports backfillDone', async () => {
    fake.fills = [fill(1, { ssboe: sec('2026-10-15T12:00:00Z') }), fill(2, { ssboe: sec('2026-11-20T12:00:00Z') })];
    const res = await poll({ backfillFrom: '2026-10-01T00:00:00Z', cursor: { through: '2026-11-30T00:00:00.000Z' } });
    expect(requestsOf(TEMPLATE.FILL_HISTORY).map((r) => [r.start_index, r.finish_index - r.start_index])).toEqual([
      [sec('2026-10-01T00:00:00Z'), 30 * 86_400],
      [sec('2026-10-31T00:00:00Z'), 30 * 86_400],
      [sec('2026-11-30T00:00:00Z'), sec(NOW.toISOString()) - sec('2026-11-30T00:00:00Z')],
    ]);
    expect(res.items).toHaveLength(2);
    expect(res.backfillDone).toBe(true);
    expect(res.more).toBeUndefined();
    expect(res.cursor).toEqual({ through: NOW.toISOString() });
  });

  it('stops starting windows when the invocation runs low, returns more and resumes from the finished window', async () => {
    fake.fills = [fill(1, { ssboe: sec('2026-10-15T12:00:00Z') }), fill(2, { ssboe: sec('2026-11-20T12:00:00Z') })];
    const first = await poll({ backfillFrom: '2026-10-01T00:00:00Z', cursor: { through: '2026-11-30T00:00:00.000Z' } }, { msLeft: () => 1000 });
    expect(requestsOf(TEMPLATE.FILL_HISTORY)).toHaveLength(1);
    expect(first.more).toBe(true);
    expect(first.backfillDone).toBeUndefined();
    expect(first.cursor).toEqual({ through: '2026-11-30T00:00:00.000Z', sweep: '2026-10-31T00:00:00.000Z' });
    expect(first.items.map((i) => i.ref)).toEqual(['B1:F1']);
    expect(first.nextPollAt).toBe(NOW.toISOString());

    fake.requests.length = 0;
    const second = await poll({ backfillFrom: '2026-10-01T00:00:00Z', cursor: first.cursor });
    expect(startOf()).toBe(sec('2026-10-31T00:00:00Z'));
    expect(second.backfillDone).toBe(true);
    expect(second.items.map((i) => i.ref)).toEqual(['B2:F2']);
  });

  it('schedules the next poll at the next Chicago 16:15 slot of the connection', async () => {
    const res = await poll();
    expect(res.nextPollAt).toBe(nextRithmicPoll(NOW, connectionRefOf('rithmic', 'rithmic', 'ACC1')).toISOString());
  });
});

describe('history floor for a backfill from 1970', () => {
  const all = { backfillFrom: '1970-01-01T00:00:00Z' };
  const starts = () => requestsOf(TEMPLATE.FILL_HISTORY).map((r) => r.start_index);

  it('starts at the account creation time and never earlier', async () => {
    fake.accounts = [{ id: 'ACC1', created: sec('2026-11-20T08:00:00Z') }];
    const res = await poll(all);
    expect(starts()).toEqual([sec('2026-11-20T08:00:00Z')]);
    expect(res.backfillDone).toBe(true);
    expect(requestsOf(TEMPLATE.ORDER_DATES).length).toBeLessThanOrEqual(1);
  });

  it('without a creation time starts at the earliest order-history day', async () => {
    fake.orderDays = { '20261105': [], '20261120': [] };
    await poll(all);
    expect(starts()[0]).toBe(sec('2026-11-05T00:00:00Z'));
  });

  it('without a creation time or order-history days starts 400 days back', async () => {
    await poll(all);
    expect(starts()[0]).toBe(sec(NOW.toISOString()) - 400 * 86_400);
    expect(starts().length).toBeLessThan(16);
  });

  it('does not clamp a backfill that is already recent, and asks nothing extra', async () => {
    await poll({ backfillFrom: '2026-11-01T00:00:00Z' });
    expect(starts()[0]).toBe(sec('2026-11-01T00:00:00Z'));
    expect(requestsOf(TEMPLATE.ORDER_DATES)).toHaveLength(1);
  });
});

describe('failures', () => {
  it('a ForcedLogout during fill history is transient and leaves nothing half-read', async () => {
    fake.forceLogoutOn = TEMPLATE.FILL_HISTORY;
    const err = await poll().catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.message).toMatch(/Another login with this username/);
  });
});
