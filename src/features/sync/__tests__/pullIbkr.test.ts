import { describe, expect, it } from 'vitest';
import { ibkrConnector, nextIbkrPoll, parseFlexTrades, verifyIbkr } from '../pull/ibkr';
import { TokenError, TransientError, type PullState } from '../pull/types';
import { BOND, CANCEL, fail, FUT_BUY, IN_PROGRESS, INVALID_REQUEST, ORDER_LEVEL, OPT_BUY, OTHER_ACCOUNT, REBATE, SEND_OK, statement, STK_BUY, STK_SELL, TOKEN_EXPIRED, TOKEN_INVALID } from './fixtures/ibkr';
import { depsAt, mockFetch } from './pullHelpers';

const NOW = '2026-12-02T09:30:00Z';
const state = (extra: Partial<PullState> = {}): PullState => ({ accountId: 'a1', brokerAccount: 'U1234567', backfillFrom: null, tokenExpiresAt: null, cursor: null, ...extra });
const cred = { token: 'flex-secret-token', queryId: '555111' };
const SEND = /SendRequest/;
const GET = /GetStatement/;

describe('parseFlexTrades', () => {
  const parse = (rows: Record<string, string>[], account = 'U1234567') => parseFlexTrades(statement(rows), account);

  it('maps a stock execution: unsigned quantity, side from buySell, commission as a fee, time read as US Eastern', () => {
    expect(parse([STK_BUY]).items[0]).toEqual({
      kind: 'fill', ref: '9000000001', fillId: '9000000001', orderId: '777001', symbol: 'AAPL', exchange: 'NASDAQ', side: 'BUY', quantity: 100, price: 150.25,
      time: '2026-12-01T14:30:01.000Z', assetClass: 'stock', fee: 1,
    });
  });

  it('uses the multiplier for futures and the contract fields for options', () => {
    const [fut, opt] = parse([FUT_BUY, OPT_BUY]).items;
    expect(fut).toMatchObject({ symbol: 'ESZ6', assetClass: 'futures', contractMultiplier: 50, quantity: 2, fee: 4.2 });
    expect(opt).toMatchObject({ assetClass: 'options', underlying: 'AAPL', optionType: 'call', strike: 200, expiry: '2026-12-18', contractMultiplier: 100, symbol: 'AAPL 261218C00200000' });
  });

  it('keeps execution-level rows only, drops cancels, unsupported classes and other accounts, and reports them', () => {
    const r = parse([STK_BUY, STK_SELL, ORDER_LEVEL, CANCEL, BOND, OTHER_ACCOUNT]);
    expect(r.items.map((i) => i.fillId)).toEqual(['9000000001', '9000000002']);
    expect(r.skipped).toBe(2);
  });

  it('sends no fee for a commission rebate (a negative fee is rejected by ingest)', () => {
    expect(parse([REBATE]).items[0]).not.toHaveProperty('fee');
  });

  it('sorts by time and flags a statement that covers other accounts only', () => {
    expect(parse([STK_SELL, STK_BUY]).items.map((i) => i.fillId)).toEqual(['9000000001', '9000000002']);
    expect(parseFlexTrades(statement([OTHER_ACCOUNT], 'U7654321'), 'U1234567').accounts).toEqual(['U7654321']);
  });

  it('reads the ISO date and time layout too', () => {
    const r = parse([{ ...STK_BUY, dateTime: '2026-12-01;09:30:01' }]);
    expect(r.items[0].time).toBe('2026-12-01T14:30:01.000Z');
  });
});

describe('nextIbkrPoll', () => {
  it('is daily at 09:30 UTC', () => {
    expect(nextIbkrPoll(new Date('2026-12-02T09:30:00Z'))).toBe('2026-12-03T09:30:00.000Z');
    expect(nextIbkrPoll(new Date('2026-12-02T03:00:00Z'))).toBe('2026-12-02T09:30:00.000Z');
  });
});

describe('ibkrConnector.poll', () => {
  const ok = (rows = [STK_BUY, STK_SELL]) => mockFetch([[SEND, { text: SEND_OK }], [GET, { text: statement(rows) }]]);

  it('requests the statement with a date override and reads it', async () => {
    const m = ok();
    const r = await ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toBe('https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest?t=flex-secret-token&q=555111&v=3&fd=20261125&td=20261202');
    expect(m.calls[0].headers['User-Agent']).toMatch(/TradeQut/);
    expect(m.calls[1].url).toBe('https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement?t=flex-secret-token&q=1234567890&v=3');
    expect(r.items.map((i) => i.fillId)).toEqual(['9000000001', '9000000002']);
    expect(r.cursor).toEqual({ from: '2026-12-02' });
    expect(r.nextPollAt).toBe('2026-12-03T09:30:00.000Z');
  });

  it('starts one day before the cursor day', async () => {
    const m = ok([]);
    await ibkrConnector.poll({ state: state({ cursor: { from: '2026-12-01' } }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toContain('fd=20261130&td=20261202');
  });

  it('keeps the reference code and returns later while the statement is still generating', async () => {
    const m = mockFetch([[SEND, { text: SEND_OK }], [GET, { text: IN_PROGRESS }]]);
    const r = await ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.items).toEqual([]);
    expect(r.cursor).toMatchObject({ pending: { code: '1234567890', from: '2026-11-25', to: '2026-12-02' } });
    expect(r.nextPollAt).toBe('2026-12-02T09:35:00.000Z');
  });

  it('fetches a pending statement by its code without a new request', async () => {
    const m = mockFetch([[GET, { text: statement([STK_BUY]) }]]);
    const pending = { code: '1234567890', from: '2026-11-25', to: '2026-12-02', at: '2026-12-02T09:20:00.000Z' };
    const r = await ibkrConnector.poll({ state: state({ cursor: { pending } }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls).toHaveLength(1);
    expect(r.items).toHaveLength(1);
    expect(r.cursor).toEqual({ from: '2026-12-02' });
  });

  it('drops a pending code older than 30 minutes and asks again', async () => {
    const m = ok([STK_BUY]);
    const pending = { code: 'old', from: '2026-11-25', to: '2026-12-02', at: '2026-12-02T08:00:00.000Z' };
    await ibkrConnector.poll({ state: state({ cursor: { pending } }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toMatch(/SendRequest/);
  });

  it.each([[TOKEN_EXPIRED], [TOKEN_INVALID], [fail(1013, 'IP restriction.')], [fail(1014, 'Query is invalid.')]])('raises TokenError on a refused credential (%s)', async (body) => {
    const m = mockFetch([[SEND, { text: body }]]);
    await expect(ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) })).rejects.toBeInstanceOf(TokenError);
  });

  it('retries a poll answered 1020: the stored token already passed connect', async () => {
    const m = mockFetch([[SEND, { text: INVALID_REQUEST }]]);
    await expect(ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) })).rejects.toBeInstanceOf(TransientError);
  });

  it('refuses a token answered 1020 on connect, token update and test', async () => {
    const m = mockFetch([[SEND, { text: INVALID_REQUEST }]]);
    await expect(verifyIbkr(cred, depsAt(NOW, m.fetch))).rejects.toBeInstanceOf(TokenError);
  });

  it('raises TransientError on the rate limit and never puts the token in the message', async () => {
    const m = mockFetch([[SEND, { text: fail(1018, 'Too many requests have been made from this token. Please try again shortly.') }]]);
    const err = await ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) }).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.message).not.toContain('flex-secret-token');
  });

  it('keeps the token out of the error when the network fails', async () => {
    const err = await ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, (async () => { throw new Error('connect ECONNRESET https://x?t=flex-secret-token'); }) as any) }).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.message).not.toContain('flex-secret-token');
  });

  it('warns when the statement belongs to another account', async () => {
    const m = mockFetch([[SEND, { text: SEND_OK }], [GET, { text: statement([OTHER_ACCOUNT], 'U7654321') }]]);
    const r = await ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.items).toEqual([]);
    expect(r.warning).toMatch(/U7654321/);
  });

  it('sweeps a backfill in 31-day statements, clamped to 365 days, and ends at the present', async () => {
    const m = ok([]);
    const first = await ibkrConnector.poll({ state: state({ backfillFrom: '1970-01-01T00:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toContain('fd=20251202&td=20260101');
    expect(first.more).toBe(true);
    expect(first.cursor).toEqual({ sweepFrom: '2026-01-02' });
    let s = first;
    let guard = 0;
    while (s.more && guard++ < 20) s = await ibkrConnector.poll({ state: state({ backfillFrom: '1970-01-01T00:00:00Z', cursor: s.cursor }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(s.backfillDone).toBe(true);
    expect(s.cursor).toEqual({ from: '2026-12-02' });
  });
});

describe('verifyIbkr', () => {
  it('accepts a token and query that SendRequest takes', async () => {
    const m = mockFetch([[SEND, { text: SEND_OK }]]);
    await expect(verifyIbkr(cred, depsAt(NOW, m.fetch))).resolves.toBeUndefined();
    expect(m.calls).toHaveLength(1);
  });
  it('raises TokenError for a bad token', async () => {
    const m = mockFetch([[SEND, { text: TOKEN_INVALID }]]);
    await expect(verifyIbkr(cred, depsAt(NOW, m.fetch))).rejects.toBeInstanceOf(TokenError);
  });
});

describe('ibkrConnector: an outage is not an empty statement', () => {
  const run = (statementReply: { status?: number; text: string }) => ibkrConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, mockFetch([[SEND, { text: SEND_OK }], [GET, statementReply]]).fetch) });

  it.each([
    ['a 503 page', { status: 503, text: '<html><body>Service Unavailable</body></html>' }],
    ['a 200 HTML page', { text: '<html><body>Maintenance</body></html>' }],
    ['an empty body', { text: '' }],
    ['a send-request answer where the statement should be', { text: SEND_OK }],
  ])('%s is a TransientError and moves nothing', async (_name, reply) => {
    await expect(run(reply)).rejects.toBeInstanceOf(TransientError);
  });

  it('a statement with no trades is still an empty success', async () => {
    const r = await run({ text: statement([]) });
    expect(r.items).toEqual([]);
    expect(r.cursor).toEqual({ from: '2026-12-02' });
  });
});

describe('verifyIbkr on a stored token', () => {
  it('treats 1020 as a retry, not a refusal, when the token already passed connect', async () => {
    const m = mockFetch([[SEND, { text: INVALID_REQUEST }]]);
    await expect(verifyIbkr(cred, depsAt(NOW, m.fetch), false)).rejects.toBeInstanceOf(TransientError);
  });
  it('still refuses a revoked stored token', async () => {
    const m = mockFetch([[SEND, { text: TOKEN_INVALID }]]);
    await expect(verifyIbkr(cred, depsAt(NOW, m.fetch), false)).rejects.toBeInstanceOf(TokenError);
  });
});
