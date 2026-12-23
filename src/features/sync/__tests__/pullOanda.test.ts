import { describe, expect, it } from 'vitest';
import { oandaAccounts, oandaConnector, oandaSummary } from '../pull/oanda';
import { TokenError, TransientError, type PullState } from '../pull/types';
import { ACCOUNT, ACCOUNTS, CLOSE_GOLD, CLOSE_LONG, GOLD_TRADE, OPEN_LONG, OPEN_SHORT, REDUCE_SHORT, SUMMARY } from './fixtures/oanda';
import { depsAt, mockFetch } from './pullHelpers';

const NOW = '2026-12-02T10:00:00Z';
const state = (extra: Partial<PullState> = {}): PullState => ({ accountId: 'a1', brokerAccount: ACCOUNT, backfillFrom: null, tokenExpiresAt: null, cursor: { lastTxId: '6429' }, ...extra });
const cred = { token: 'oanda-secret', environment: 'practice' as const, accountId: ACCOUNT };
const SINCE = /transactions\/sinceid/;
const TRADE = /\/trades\//;

const batches = (...pages: unknown[][]) => [SINCE, (n: number) => ({ body: { transactions: pages[n] ?? [], lastTransactionID: '9999' } })] as [RegExp, (n: number) => { body: unknown }];

describe('oandaConnector.poll', () => {
  it('asks the practice host after the cursor with the bearer token', async () => {
    const m = mockFetch([batches([])]);
    await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toBe(`https://api-fxpractice.oanda.com/v3/accounts/${ACCOUNT}/transactions/sinceid?id=6429&type=ORDER_FILL`);
    expect(m.calls[0].headers).toMatchObject({ Authorization: 'Bearer oanda-secret', 'Accept-Datetime-Format': 'RFC3339' });
  });

  it('asks the live host for a live credential', async () => {
    const m = mockFetch([batches([])]);
    await oandaConnector.poll({ state: state(), credential: { ...cred, environment: 'live' }, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toMatch(/^https:\/\/api-fxtrade\.oanda\.com\/v3\/accounts\//);
  });

  it('turns a full close into one closed position with OANDA\'s own P&L, in lots for forex', async () => {
    const m = mockFetch([batches([OPEN_LONG, CLOSE_LONG])]);
    const r = await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.kind).toBe('closed');
    expect(r.items).toEqual([
      {
        kind: 'closed', ref: '6430-6440', positionId: '6430-6440', symbol: 'EURUSD', side: 'BUY', volume: 0.1, contractSize: 100000, assetClass: 'forex', entryPrice: 1.0812, exitPrice: 1.085,
        openTime: '2026-12-01T09:00:00.123Z', closeTime: '2026-12-01T11:30:00.000Z', grossProfit: 38, commission: 0, swap: -0.12, fee: 0, stopLoss: null, takeProfit: null,
      },
    ]);
    expect(m.calls.some((c) => TRADE.test(c.url))).toBe(false);
    expect(r.more).toBe(true);
    expect(r.cursor).toEqual({ lastTxId: '6440' });
  });

  it('turns a partial close into a closed position for the reduced units, with a share of the commission', async () => {
    const m = mockFetch([batches([OPEN_SHORT, REDUCE_SHORT])]);
    const r = await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ ref: '6441-6444', symbol: 'GBPUSD', side: 'SELL', volume: 0.1, entryPrice: 1.27, exitPrice: 1.265, grossProfit: 50, commission: -0.4 });
  });

  it('reads the opening of a trade from OANDA when its open fill is not in the batch', async () => {
    const m = mockFetch([batches([CLOSE_GOLD]), [TRADE, { body: GOLD_TRADE }]]);
    const r = await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls.find((c) => TRADE.test(c.url))!.url).toBe(`https://api-fxpractice.oanda.com/v3/accounts/${ACCOUNT}/trades/6300`);
    expect(r.items[0]).toMatchObject({ symbol: 'XAUUSD', side: 'BUY', volume: 2, contractSize: 1, assetClass: 'commodity', entryPrice: 2045.5, exitPrice: 2050.5, openTime: '2026-11-20T10:00:00.000Z', grossProfit: 10 });
  });

  it('skips a close whose opening cannot be read and says so', async () => {
    const m = mockFetch([batches([CLOSE_GOLD]), [TRADE, { status: 404, body: {} }]]);
    const r = await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.items).toEqual([]);
    expect(r.warning).toMatch(/6300/);
    expect(r.cursor).toEqual({ lastTxId: '6450' });
  });

  it('ignores transactions that are not order fills even when the filter is not applied', async () => {
    const m = mockFetch([batches([{ id: '6431', type: 'DAILY_FINANCING', time: '2026-12-01T22:00:00Z' }])]);
    const r = await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.items).toEqual([]);
    expect(r.cursor).toEqual({ lastTxId: '6431' });
  });

  it('is finished and due in 15 minutes when nothing is new', async () => {
    const m = mockFetch([batches([])]);
    const r = await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.more).toBeFalsy();
    expect(r.cursor).toEqual({ lastTxId: '6429' });
    expect(r.nextPollAt).toBe('2026-12-02T10:15:00.000Z');
  });

  it('sweeps a backfill from the first transaction, keeps only closes since backfillFrom, then hands over to the normal cursor', async () => {
    const m = mockFetch([batches([OPEN_LONG, CLOSE_LONG, OPEN_SHORT, REDUCE_SHORT])]);
    const first = await oandaConnector.poll({ state: state({ backfillFrom: '2026-12-01T12:00:00Z', cursor: null }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toContain('sinceid?id=1&');
    expect(first.items.map((i) => i.ref)).toEqual(['6441-6444']);
    expect(first.cursor).toEqual({ sweepId: '6444' });
    expect(first.more).toBe(true);
  });

  it('finishes a sweep with an empty page and keeps the cursor it reached', async () => {
    const m = mockFetch([batches([])]);
    const r = await oandaConnector.poll({ state: state({ backfillFrom: '2026-12-01T12:00:00Z', cursor: { sweepId: '6444', lastTxId: '6429' } }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.backfillDone).toBe(true);
    expect(r.cursor).toEqual({ lastTxId: '6444' });
  });

  it('raises TokenError on 401 and 403, TransientError on 429 and 503, never echoing the token', async () => {
    for (const [status, cls] of [[401, TokenError], [403, TokenError], [429, TransientError], [503, TransientError]] as const) {
      const m = mockFetch([[SINCE, { status, body: { errorMessage: 'x' } }]]);
      const err = await oandaConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) }).catch((e) => e);
      expect(err).toBeInstanceOf(cls);
      expect(String(err.message)).not.toContain('oanda-secret');
    }
  });
});

describe('oanda account lookups', () => {
  it('lists the account ids a token can use', async () => {
    const m = mockFetch([[/\/v3\/accounts$/, { body: ACCOUNTS }]]);
    expect(await oandaAccounts('t', 'live', depsAt(NOW, m.fetch))).toEqual([ACCOUNT]);
    expect(m.calls[0].url).toBe('https://api-fxtrade.oanda.com/v3/accounts');
  });
  it('reads the currency and alias of an account', async () => {
    const m = mockFetch([[/summary$/, { body: SUMMARY }]]);
    expect(await oandaSummary(cred, depsAt(NOW, m.fetch))).toEqual({ currency: 'USD', alias: 'Primary' });
  });
  it('raises TokenError for a bad token', async () => {
    const m = mockFetch([[/\/v3\/accounts$/, { status: 401, body: {} }]]);
    await expect(oandaAccounts('t', 'practice', depsAt(NOW, m.fetch))).rejects.toBeInstanceOf(TokenError);
  });
});
