import { describe, expect, it } from 'vitest';
import { dhanConnector, dhanTradeToFill, nextDhanPoll, tokenExpiryOf } from '../pull/dhan';
import { TokenError, TransientError, type PullState } from '../pull/types';
import { DH901, DH907, EQUITY_BUY, EQUITY_SELL, OPTION_BUY, RENEWED } from './fixtures/dhan';
import { depsAt, mockFetch } from './pullHelpers';

const NOW = '2026-12-01T05:00:00Z'; // Tuesday 10:30 IST
const state = (extra: Partial<PullState> = {}): PullState => ({ accountId: 'a1', brokerAccount: '1000000132', backfillFrom: null, tokenExpiresAt: '2026-12-02T04:00:00Z', cursor: null, ...extra });
const cred = { clientId: '1000000132', accessToken: 'tok-abc' };
const TRADES = /api\.dhan\.co\/v2\/trades\//;

describe('dhanTradeToFill', () => {
  it('maps an equity trade, reading exchangeTime as IST', () => {
    expect(dhanTradeToFill(EQUITY_BUY)).toEqual({
      kind: 'fill', ref: '50012345', fillId: '50012345', orderId: '112111182198', symbol: 'VODAFONE IDEA', exchange: 'NSE', side: 'BUY', quantity: 100, price: 12.97,
      time: '2026-11-13T03:45:03.000Z', assetClass: 'stock',
    });
  });

  it('builds an option contract from the derivative fields', () => {
    expect(dhanTradeToFill(OPTION_BUY)).toMatchObject({
      fillId: '60000001', symbol: 'NIFTY 25 DEC 2026 24000 CE', exchange: 'NFO', assetClass: 'options', underlying: 'NIFTY', optionType: 'call', strike: 24000, expiry: '2026-12-25', quantity: 75,
    });
  });

  it('sends no charges: the broker plan estimates them', () => {
    expect(dhanTradeToFill(EQUITY_BUY)).not.toHaveProperty('fee');
  });
});

describe('tokenExpiryOf', () => {
  it('reads exp from a JWT', () => {
    const payload = Buffer.from(JSON.stringify({ exp: Date.parse('2026-12-02T10:00:00Z') / 1000 })).toString('base64url');
    expect(tokenExpiryOf(`h.${payload}.s`, new Date(NOW))).toBe('2026-12-02T10:00:00.000Z');
  });
  it('falls back to 24 hours from now when the token is not a readable JWT', () => {
    expect(tokenExpiryOf('opaque', new Date(NOW))).toBe('2026-12-02T05:00:00.000Z');
  });
});

describe('nextDhanPoll', () => {
  const at = (iso: string, expires: string | null = null) => nextDhanPoll(new Date(iso), expires);
  it('polls every 15 minutes in market hours', () => expect(at('2026-12-01T05:00:00Z')).toBe('2026-12-01T05:15:00.000Z'));
  it('polls once after the close (15:45 IST)', () => {
    expect(at('2026-12-01T09:45:00Z')).toBe('2026-12-01T10:15:00.000Z'); // 15:15 IST -> 15:45 IST
    expect(at('2026-12-01T09:58:00Z')).toBe('2026-12-01T10:15:00.000Z'); // 15:28 IST
  });
  it('waits for the next trading morning after the after-close poll', () => expect(at('2026-12-01T10:16:00Z')).toBe('2026-12-02T03:45:00.000Z'));
  it('skips the weekend', () => expect(at('2026-12-04T10:16:00Z')).toBe('2026-12-07T03:45:00.000Z')); // Friday after close -> Monday 09:15 IST
  it('is due earlier when the token needs renewing before the next market slot', () => {
    expect(at('2026-12-04T10:16:00Z', '2026-12-05T01:00:00Z')).toBe('2026-12-04T13:00:00.000Z'); // expiry - 12 h
  });
  it('never schedules renewal sooner than 15 minutes out', () => expect(at('2026-12-04T10:16:00Z', '2026-12-04T12:00:00Z')).toBe('2026-12-04T10:31:00.000Z'));
});

describe('dhanConnector.poll', () => {
  it('fetches the last 7 days by default, with the access token, paging until an empty page', async () => {
    const m = mockFetch([[TRADES, (n) => ({ body: n === 0 ? [EQUITY_SELL, EQUITY_BUY] : n === 1 ? [OPTION_BUY] : [] })]]);
    const r = await dhanConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls.map((c) => c.url)).toEqual([
      'https://api.dhan.co/v2/trades/2026-11-24/2026-12-01/0',
      'https://api.dhan.co/v2/trades/2026-11-24/2026-12-01/1',
      'https://api.dhan.co/v2/trades/2026-11-24/2026-12-01/2',
    ]);
    expect(m.calls[0].headers['access-token']).toBe('tok-abc');
    expect(r.kind).toBe('fills');
    expect(r.items.map((i) => i.fillId)).toEqual(['50012345', '50012399', '60000001']);
    expect(r.cursor).toEqual({ from: '2026-12-01' });
    expect(r.more).toBeFalsy();
    expect(r.nextPollAt).toBe('2026-12-01T05:15:00.000Z');
  });

  it('continues from the cursor day', async () => {
    const m = mockFetch([[TRADES, { body: [] }]]);
    await dhanConnector.poll({ state: state({ cursor: { from: '2026-12-01' } }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toBe('https://api.dhan.co/v2/trades/2026-12-01/2026-12-01/0');
  });

  it('treats "no data" (DH-907) as an empty page', async () => {
    const m = mockFetch([[TRADES, { status: 400, body: DH907 }]]);
    const r = await dhanConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.items).toEqual([]);
  });

  it('raises TokenError on DH-901', async () => {
    const m = mockFetch([[TRADES, { status: 401, body: DH901 }]]);
    await expect(dhanConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) })).rejects.toBeInstanceOf(TokenError);
  });

  it('raises TransientError on a rate limit and on a server error, without the token in the message', async () => {
    for (const status of [429, 503]) {
      const m = mockFetch([[TRADES, { status, body: { errorCode: 'DH-904' } }]]);
      const err = await dhanConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) }).catch((e) => e);
      expect(err).toBeInstanceOf(TransientError);
      expect(String(err.message)).not.toContain('tok-abc');
    }
  });

  it('sweeps a backfill in slices and ends at the present', async () => {
    const m = mockFetch([[TRADES, { body: [] }]]);
    const first = await dhanConnector.poll({ state: state({ backfillFrom: '2026-09-01T00:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toContain('/trades/2026-09-01/');
    expect(first.backfillDone).toBe(true);
    expect(first.more).toBeFalsy();
    expect(first.cursor).toEqual({ from: '2026-12-01' });
  });

  it('stops a long backfill after a bounded number of slices and resumes from the cursor', async () => {
    const m = mockFetch([[TRADES, { body: [] }]]);
    const first = await dhanConnector.poll({ state: state({ backfillFrom: '2026-01-01T00:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(first.more).toBe(true);
    expect(first.backfillDone).toBeFalsy();
    const resumed = first.cursor!.sweepFrom as string;
    expect(resumed > '2026-01-01').toBe(true);
    const second = await dhanConnector.poll({ state: state({ backfillFrom: '2026-01-01T00:00:00Z', cursor: first.cursor }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls.at(-1)!.url).not.toContain('/trades/2026-01-01/');
    expect(second.backfillDone).toBe(true);
  });

  it('renews the token when under 12 hours remain and stores the new one', async () => {
    const m = mockFetch([[/RenewToken/, { body: RENEWED }], [TRADES, { body: [] }]]);
    const r = await dhanConnector.poll({ state: state({ tokenExpiresAt: '2026-12-01T10:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls[0].url).toBe('https://api.dhan.co/v2/RenewToken');
    expect(m.calls[0].headers).toMatchObject({ 'access-token': 'tok-abc', dhanClientId: '1000000132' });
    expect(m.calls[1].headers['access-token']).toBe('renewed-token-value');
    expect(r.credential).toEqual({ clientId: '1000000132', accessToken: 'renewed-token-value' });
    expect(r.tokenExpiresAt).toBe('2026-12-08T03:30:00.000Z'); // 09:00 IST
  });

  it('does not renew while more than 12 hours remain', async () => {
    const m = mockFetch([[TRADES, { body: [] }]]);
    await dhanConnector.poll({ state: state({ tokenExpiresAt: '2026-12-02T04:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(m.calls.some((c) => /RenewToken/.test(c.url))).toBe(false);
  });

  it('flags needsToken when renewal is refused but still fetches with the old token', async () => {
    const m = mockFetch([[/RenewToken/, { status: 401, body: DH901 }], [TRADES, { body: [EQUITY_BUY] }]]);
    const r = await dhanConnector.poll({ state: state({ tokenExpiresAt: '2026-12-01T10:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.needsToken).toBe(true);
    expect(r.items).toHaveLength(1);
    expect(r.credential).toBeUndefined();
  });

  it('keeps going when renewal fails for a transient reason', async () => {
    const m = mockFetch([[/RenewToken/, { status: 503, body: {} }], [TRADES, { body: [] }]]);
    const r = await dhanConnector.poll({ state: state({ tokenExpiresAt: '2026-12-01T10:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.needsToken).toBeFalsy();
    expect(r.nextPollAt).toBe('2026-12-01T05:15:00.000Z');
  });
});

describe('dhanConnector: an incomplete answer is never read as the end of the data', () => {
  const poll = (m: ReturnType<typeof mockFetch>, extra: Partial<PullState> = {}, deps = depsAt(NOW, m.fetch)) => dhanConnector.poll({ state: state(extra), credential: cred, deps });

  it.each([[{}], ['oops'], [null]])('a 200 that is not a list (%j) is a TransientError, not an empty page', async (body) => {
    await expect(poll(mockFetch([[TRADES, { body }]]))).rejects.toBeInstanceOf(TransientError);
  });

  it('fails instead of moving on when a slice is still giving rows at the page cap', async () => {
    const m = mockFetch([[TRADES, (n) => ({ body: [{ ...EQUITY_BUY, exchangeTradeId: `id${n}` }] })]]);
    await expect(poll(m)).rejects.toBeInstanceOf(TransientError);
  });

  it('keeps two rows that share an exchange trade id on different days', async () => {
    const m = mockFetch([[TRADES, (n) => ({ body: n === 0 ? [EQUITY_BUY, { ...EQUITY_BUY, exchangeTime: '2026-11-14 09:15:03' }] : [] })]]);
    expect((await poll(m)).items).toHaveLength(2);
  });

  it('stops starting slices when the invocation is nearly out of time and resumes from the next slice', async () => {
    const m = mockFetch([[TRADES, { body: [] }]]);
    const r = await poll(m, { backfillFrom: '2026-01-01T00:00:00Z' }, { ...depsAt(NOW, m.fetch), msLeft: () => (m.calls.length >= 1 ? 10_000 : 600_000) });
    expect(m.calls).toHaveLength(1);
    expect(r).toMatchObject({ more: true, cursor: { sweepFrom: '2026-02-01' } });
  });

  it('fails rather than return half a slice when time runs out between pages', async () => {
    const m = mockFetch([[TRADES, (n) => ({ body: [{ ...EQUITY_BUY, exchangeTradeId: `id${n}` }] })]]);
    await expect(poll(m, {}, { ...depsAt(NOW, m.fetch), msLeft: () => (m.calls.length >= 1 ? 10_000 : 600_000) })).rejects.toBeInstanceOf(TransientError);
  });
});

describe('dhanConnector: a slice over the page cap is halved', () => {
  const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  /** Any slice longer than four days never runs out of pages; shorter ones hold one row. */
  const busy = () => mockFetch([[TRADES, (n, url) => {
    const [, from, to] = /trades\/([\d-]+)\/([\d-]+)\//.exec(url)!;
    return { body: days(from, to) > 4 ? [{ ...EQUITY_BUY, exchangeTradeId: `${url}${n}` }] : n === 0 || /\/0$/.test(url) ? [EQUITY_BUY] : [] };
  }]]);

  it('retries with half the days until the slice fits, then carries on after it', async () => {
    const m = busy();
    const r = await dhanConnector.poll({ state: state({ backfillFrom: '2026-11-01T00:00:00Z' }), credential: cred, deps: depsAt(NOW, m.fetch) });
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.more).toBe(true);
    expect((r.cursor!.sweepFrom as string) > '2026-11-04').toBe(true);
  });

  it('gives up with a TransientError only when a single day is over the cap', async () => {
    const m = mockFetch([[TRADES, (n, url) => ({ body: [{ ...EQUITY_BUY, exchangeTradeId: `${url}${n}` }] })]]);
    await expect(dhanConnector.poll({ state: state(), credential: cred, deps: depsAt(NOW, m.fetch) })).rejects.toBeInstanceOf(TransientError);
    expect(m.calls.at(-1)!.url).toMatch(/trades\/(\d{4}-\d{2}-\d{2})\/\1\//);
  });
});
