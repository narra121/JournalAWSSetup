import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

const { loadHarness } = await import('./harness');
const { connectionRefOf } = await import('../ingest');
const { softDeleteTrade } = await import('../../../shared/softDelete');
const h = await loadHarness(fake);

const Q = { platform: 'quantower', addonVersion: '1.0.0', brokerServer: 'zerodha', brokerAccount: 'AB1234' };
const REF = connectionRefOf('quantower', 'zerodha', 'AB1234');
const trades = () => fake.all(TABLES.TRADES_TABLE).filter((t) => !t.deletedAt);
const openRows = () => fake.all(TABLES.INGEST_TABLE).filter((i) => i.key.startsWith('OPENFILL#'));

const base = { kind: 'fill', exchange: 'NFO', assetClass: 'futures', symbol: 'NIFTY26DECFUT', contractMultiplier: 75, underlying: 'NIFTY', expiry: '2026-12-31', fee: 20 };
const fill = (id: string, side: 'BUY' | 'SELL', quantity: number, price: number, time: string, extra: object = {}) => ({ ...base, ref: id, fillId: id, orderId: `O${id}`, side, quantity, price, time, ...extra });
const send = (items: unknown[]) => h.addon('/trades', { platform: 'quantower', brokerServer: 'zerodha', brokerAccount: 'AB1234', items });
const st = (r: any) => r.body.data.results.map((x: any) => x.status);

const D1 = '2026-12-01T04:00:00Z';
const D1b = '2026-12-01T05:00:00Z';
const D2 = '2026-12-02T05:00:00Z';

beforeEach(async () => {
  fake.reset();
  fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: new Date(Date.now() + 86_400_000).toISOString() });
  await h.addon('/heartbeat', Q);
  h.putAccount('acc1', { name: 'Zerodha' });
  await h.user('POST', `/connections/${REF}/bind`, { accountId: 'acc1', history: 'all' });
});
afterEach(() => vi.useRealTimers());

describe('fills: pairing', () => {
  it('a round trip in one request becomes one trade with the fills as ledger keys, and a re-send is all duplicate', async () => {
    const r = await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D1b)]);
    expect(st(r)).toEqual(['created', 'created']);
    expect(trades()).toHaveLength(1);
    expect(trades()[0]).toMatchObject({ externalId: 'quantower:F1:F2', importSource: 'quantower', accountId: 'acc1', fees: 40 });
    expect(fake.ledger('u1', 'fill|acc1|zerodha|2026-12-01|F1')).toMatchObject({ state: 'active', channel: 'addon' });
    expect(trades()[0].ingestKeys).toEqual(['imp|acc1|quantower|quantower:F1:F2', 'fill|acc1|zerodha|2026-12-01|F1', 'fill|acc1|zerodha|2026-12-01|F2']);
    expect(st(await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D1b)]))).toEqual(['duplicate', 'duplicate']);
    expect(trades()).toHaveLength(1);
    expect(openRows()).toHaveLength(0);
  });

  it('Review 4: day 1 sends only the opening fill (open), day 2 sends the closing fill: one trade on day 2', async () => {
    expect(st(await send([fill('F1', 'BUY', 75, 100, D1)]))).toEqual(['open']);
    expect(openRows()).toHaveLength(1);
    expect(trades()).toHaveLength(0);

    expect(st(await send([fill('F2', 'SELL', 75, 110, D2)]))).toEqual(['created']);
    expect(trades()).toHaveLength(1);
    expect(trades()[0].externalId).toBe('quantower:F1:F2');
    expect(openRows()).toHaveLength(0);
    expect(st(await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D2)]))).toEqual(['duplicate', 'duplicate']);
    expect(trades()).toHaveLength(1);
  });

  it('a fill re-sent alone after its position closed is a duplicate: no orphan, no stale open row', async () => {
    await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D2)]);
    expect(st(await send([fill('F2', 'SELL', 75, 110, D2)]))).toEqual(['duplicate']);
    expect(st(await send([fill('F1', 'BUY', 75, 100, D1)]))).toEqual(['duplicate']);
    expect(openRows()).toHaveLength(0);
    expect(fake.all(TABLES.INGEST_TABLE).filter((i) => i.key.startsWith('HELD#'))).toHaveLength(0);
    expect(trades()).toHaveLength(1);
  });

  it('a closing fill re-sent alone after its trade was deleted answers deleted_earlier', async () => {
    await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D2)]);
    await softDeleteTrade('u1', trades()[0].tradeId);
    expect(st(await send([fill('F2', 'SELL', 75, 110, D2)]))).toEqual(['deleted_earlier']);
    expect(trades()).toHaveLength(0);
  });

  it('a window that re-sends the opening fill while the position is still open keeps one open row', async () => {
    await send([fill('F1', 'BUY', 75, 100, D1)]);
    expect(st(await send([fill('F1', 'BUY', 75, 100, D1)]))).toEqual(['open']);
    expect(openRows()).toHaveLength(1);
  });

  it('a fill that reverses the position belongs to two trades, each with its own keys', async () => {
    const items = [fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 150, 110, D1b), fill('F3', 'BUY', 75, 105, D2)];
    expect(st(await send(items))).toEqual(['created', 'created', 'created']);
    expect(trades()).toHaveLength(2);
    const keys = trades().flatMap((t) => t.ingestKeys).filter((k: string) => k.startsWith('fill|'));
    expect(keys.sort()).toEqual(['fill|acc1|zerodha|2026-12-01|F1', 'fill|acc1|zerodha|2026-12-01|F2', 'fill|acc1|zerodha|2026-12-01|F2~2', 'fill|acc1|zerodha|2026-12-02|F3']);
    expect(st(await send(items))).toEqual(['duplicate', 'duplicate', 'duplicate']);
    expect(trades()).toHaveLength(2);
  });

  it('a reversal sent in two requests still pairs the remainder with the later fill', async () => {
    expect(st(await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 150, 110, D1b)]))).toEqual(['created', 'created']);
    expect(openRows()).toHaveLength(2);
    expect(st(await send([fill('F3', 'BUY', 75, 105, D2)]))).toEqual(['created']);
    expect(trades()).toHaveLength(2);
    expect(trades().find((t) => t.externalId === 'quantower:F2:F3')).toMatchObject({ side: 'SELL', quantity: 75 });
    expect(openRows()).toHaveLength(0);
  });

  it('Review 3: after the user deletes a synced fills trade, the re-send answers deleted_earlier', async () => {
    const first = await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D1b)]);
    await softDeleteTrade('u1', first.body.data.results[0].tradeId);
    expect(st(await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D1b)]))).toEqual(['deleted_earlier', 'deleted_earlier']);
    expect(trades()).toHaveLength(0);
  });

  it('a fill missing its fillId or with a bad side is rejected and the rest pair', async () => {
    const r = await send([fill('F1', 'BUY', 75, 100, D1), { ...fill('', 'SELL', 75, 110, D1b), fillId: '' }, fill('F3', 'SELL', 75, 110, D1b)]);
    expect(st(r)).toEqual(['created', 'rejected', 'created']);
  });
});

describe('fills: charges', () => {
  const noFee = (id: string, side: 'BUY' | 'SELL', price: number, time: string) => ({ ...fill(id, side, 75, price, time), fee: 0 });

  it('a Zerodha connection with fee 0 gets the same estimated charges as the Zerodha file import', async () => {
    expect(st(await send([noFee('F1', 'BUY', 100, D1), noFee('F2', 'SELL', 110, D1b)]))).toEqual(['created', 'created']);
    const t = trades()[0];
    const { estimateCharges, totalCharges } = await import('../../import/charges/india');
    const { buildEpisodes } = await import('../../import/roundtrip');
    const fills = [noFee('F1', 'BUY', 100, D1), noFee('F2', 'SELL', 110, D1b)].map((f) => ({ symbol: f.symbol, assetClass: 'futures' as const, exchange: 'NFO', side: f.side, quantity: f.quantity, price: f.price, time: f.time, tradeId: f.fillId, orderId: f.orderId, contractMultiplier: 75, underlying: 'NIFTY', expiry: '2026-12-31' }));
    const expected = totalCharges(estimateCharges(buildEpisodes(fills).episodes, 'zerodha')[0]!);
    expect(expected).toBeGreaterThan(0);
    expect(t.fees).toBeCloseTo(expected, 2);
  });

  it('a positive fee on every fill is used as sent instead of an estimate', async () => {
    await send([fill('F1', 'BUY', 75, 100, D1), fill('F2', 'SELL', 75, 110, D1b)]);
    expect(trades()[0].fees).toBe(40);
  });

  it('a connection whose broker has no plan keeps fee 0 as 0', async () => {
    const R = { platform: 'ninjatrader', addonVersion: '1.0.0', brokerServer: 'rithmic', brokerAccount: 'SIM1' };
    await h.addon('/heartbeat', R);
    const ref = connectionRefOf('ninjatrader', 'rithmic', 'SIM1');
    h.putAccount('acc2', { name: 'NT' });
    await h.user('POST', `/connections/${ref}/bind`, { accountId: 'acc2', history: 'all' });
    const r = await h.addon('/trades', { platform: 'ninjatrader', brokerServer: 'rithmic', brokerAccount: 'SIM1', items: [noFee('N1', 'BUY', 100, D1), noFee('N2', 'SELL', 110, D1b)] });
    expect(st(r)).toEqual(['created', 'created']);
    expect(trades().find((t) => t.accountId === 'acc2')!.fees).toBe(0);
  });
});

describe('fills: orphans', () => {
  const orphan = fill('S1', 'SELL', 10, 500, D1, { symbol: 'TCS', assetClass: 'stock', exchange: 'NSE', contractMultiplier: undefined, underlying: undefined, expiry: undefined });

  it('a closing stock sale with no opening fill is an orphan after its day, listed in Needs review and never a half trade', async () => {
    expect(st(await send([orphan]))).toEqual(['orphan']);
    expect(trades()).toHaveLength(0);
    expect(openRows()).toHaveLength(0);
    const held = (await h.user('GET', '/held')).body.data.items;
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ reason: 'orphan', accountId: 'acc1', trade: { symbol: 'TCS', side: 'SELL' } });
    expect(st(await send([orphan]))).toEqual(['orphan']);
    expect((await h.user('GET', '/held')).body.data.items).toHaveLength(1);
    expect((await h.user('GET', '/connections')).body.data.heldCount).toBe(1);
  });

  it('an orphan cannot be kept; discarding it makes the re-send deleted_earlier', async () => {
    await send([orphan]);
    const [item] = (await h.user('GET', '/held')).body.data.items;
    const keep = await h.user('POST', `/held/${item.heldId}/keep`);
    expect([keep.status, keep.body.errorCode]).toEqual([409, 'NOT_KEEPABLE']);
    expect((await h.user('POST', `/held/${item.heldId}/discard`)).body.data).toEqual({ discarded: true });
    expect(st(await send([orphan]))).toEqual(['deleted_earlier']);
    expect((await h.user('GET', '/held')).body.data.items).toHaveLength(0);
  });

  it('a stock sale from today stays open: it may be an intraday short covered later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T09:00:00Z'));
    expect(st(await send([orphan]))).toEqual(['open']);
    expect(openRows()).toHaveLength(1);
    expect((await h.user('GET', '/held')).body.data.items).toHaveLength(0);
    expect(st(await send([fill('B1', 'BUY', 10, 490, '2026-12-01T06:00:00Z', { symbol: 'TCS', assetClass: 'stock', exchange: 'NSE', contractMultiplier: undefined, underlying: undefined, expiry: undefined })]))).toEqual(['created']);
    expect(trades()).toHaveLength(1);
    expect(openRows()).toHaveLength(0);
  });
});

describe('fills: overlap with a trade the ledger already holds', () => {
  it('some fill keys present: the episode is held as overlap, never saved silently; discard keeps the existing key active', async () => {
    fake.put(TABLES.INGEST_TABLE, { userId: 'u1', key: 'fill|acc1|zerodha|2026-12-01|F2', tradeId: 'T1', state: 'active', channel: 'file', firstSeenAt: 'x' });
    const r = await send([fill('F2', 'BUY', 75, 100, D1), fill('F3', 'SELL', 75, 110, D1b)]);
    expect(st(r)).toEqual(['held', 'held']);
    expect(trades()).toHaveLength(0);
    const [item] = (await h.user('GET', '/held')).body.data.items;
    expect(item).toMatchObject({ reason: 'overlap', candidateTradeId: 'T1' });
    await h.user('POST', `/held/${item.heldId}/discard`);
    expect(fake.ledger('u1', 'fill|acc1|zerodha|2026-12-01|F2')!.state).toBe('active');
    expect(fake.ledger('u1', 'fill|acc1|zerodha|2026-12-01|F3')!.state).toBe('discarded');
  });
});
