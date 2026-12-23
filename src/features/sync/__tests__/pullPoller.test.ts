import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));
vi.mock('../ingestFills', async (orig) => {
  const m = await orig<typeof import('../ingestFills')>();
  return { ...m, processFills: vi.fn(m.processFills) };
});

const { openCredential } = await import('../pull/crypto');
const { runDuePulls } = await import('../pull/poller');
const { processFills } = await import('../ingestFills');
const { patchConnection, putPullConnection, replaceCredential } = await import('../pull/store');
const { TokenError, TransientError } = await import('../pull/types');
const { connectionRefOf } = await import('../ingest');
const { DH901, EQUITY_BUY, EQUITY_SELL } = await import('./fixtures/dhan');
const { OPEN_LONG, CLOSE_LONG, ACCOUNT } = await import('./fixtures/oanda');
const { SEND_OK, statement, STK_BUY, STK_SELL } = await import('./fixtures/ibkr');
const { depsAt, mockFetch, fakeMasterKey } = await import('./pullHelpers');

const NOW = '2026-11-13T10:00:00.000Z'; // Friday 15:30 IST, after the sell below
const masterKey = fakeMasterKey();
const trades = () => fake.all(TABLES.TRADES_TABLE);
const conn = (ref: string, userId = 'u1') => fake.ledger(userId, `CONN#${ref}`)!;
const DHAN_REF = connectionRefOf('dhan', 'dhan', '1000000132');
const trial = (userId: string) => fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId, plansVersion: 2, status: 'trial', trialEnd: '2027-01-01T00:00:00Z' });

async function seedDhan(extra: Record<string, unknown> = {}, userId = 'u1') {
  const c = await putPullConnection({
    userId, platform: 'dhan', brokerServer: 'dhan', brokerAccount: '1000000132', brokerName: 'Dhan', accountCurrency: 'INR', accountId: 'acc1', accountName: 'Dhan', backfillFrom: null,
    credential: { clientId: '1000000132', accessToken: 'dhan-secret-token' }, tokenExpiresAt: '2026-11-14T04:00:00Z', now: new Date('2026-11-13T04:00:00Z'), masterKey,
  });
  if (Object.keys(extra).length) fake.put(TABLES.INGEST_TABLE, { ...fake.ledger(userId, `CONN#${c.connectionRef}`)!, ...extra });
  return c;
}

const run = (fetchFn: typeof fetch, extra: Record<string, unknown> = {}, now = NOW) => runDuePulls({ deps: depsAt(now, fetchFn), masterKey, ...extra });
const dhanFetch = (rows: unknown[] = [EQUITY_BUY, EQUITY_SELL]) => mockFetch([[/api\.dhan\.co\/v2\/trades\//, (n) => ({ body: n === 0 ? rows : [] })]]);

beforeEach(() => {
  fake.reset();
  trial('u1');
});

describe('runDuePulls: a Dhan connection', () => {
  it('fetches, saves the closed trade through the ledger as channel pull, and records the poll', async () => {
    await seedDhan();
    const m = dhanFetch();
    const summary = await run(m.fetch);
    expect(summary).toMatchObject({ due: 1, ok: 1, failed: 0 });
    expect(trades()).toHaveLength(1);
    expect(trades()[0]).toMatchObject({ symbol: 'VODAFONE IDEA', importSource: 'dhan', accountId: 'acc1' });
    const ledgerKeys = fake.all(TABLES.INGEST_TABLE).filter((i) => i.key.startsWith('imp|') || i.key.startsWith('fill|'));
    expect(ledgerKeys.length).toBeGreaterThan(1);
    expect(new Set(ledgerKeys.map((k) => k.channel))).toEqual(new Set(['pull']));
    expect(ledgerKeys.some((k) => k.key.startsWith('fill|acc1|dhan|2026-11-13|50012345'))).toBe(true);
    const c = conn(DHAN_REF);
    expect(c).toMatchObject({ lastError: null, needsToken: false, lastHeartbeatAt: NOW, lastSyncAt: NOW, lastPolledAt: NOW, cursor: { from: '2026-11-13' }, counters: { received: 2, created: 2, duplicates: 0, held: 0, rejected: 0 } });
    expect(c.nextPollAt > NOW).toBe(true);
    expect(c.pullShard).toBe('pull');
  });

  it('a second poll of the same day creates nothing new', async () => {
    await seedDhan();
    await run(dhanFetch().fetch);
    fake.put(TABLES.INGEST_TABLE, { ...conn(DHAN_REF), nextPollAt: '2026-11-13T09:00:00.000Z' });
    await run(dhanFetch().fetch);
    expect(trades()).toHaveLength(1);
    expect(conn(DHAN_REF).counters.duplicates).toBeGreaterThan(0);
  });

  it('does not poll a connection that is not due yet', async () => {
    await seedDhan({ nextPollAt: '2026-11-13T10:30:00.000Z' });
    const m = dhanFetch();
    expect(await run(m.fetch)).toMatchObject({ due: 0 });
    expect(m.calls).toHaveLength(0);
  });

  it('an invalid token sets needsToken and lastError, leaves the credential, stops polling and does not throw', async () => {
    await seedDhan();
    const m = mockFetch([[/trades/, { status: 401, body: DH901 }]]);
    const summary = await run(m.fetch);
    expect(summary).toMatchObject({ due: 1, needsToken: 1, failed: 0 });
    const c = conn(DHAN_REF);
    expect(c).toMatchObject({ needsToken: true, status: 'bound' });
    expect(c.lastError).toMatch(/token/i);
    expect(c.pullShard).toBeUndefined();
    expect(c.cred).toBeTruthy();
    expect(await run(dhanFetch().fetch)).toMatchObject({ due: 0 });
  });

  it('a transient failure sets lastError, keeps polling with a growing delay and does not flag the token', async () => {
    await seedDhan();
    await run(mockFetch([[/trades/, { status: 503, body: {} }]]).fetch);
    const first = conn(DHAN_REF);
    expect(first).toMatchObject({ needsToken: false, failCount: 1 });
    expect(first.lastError).toMatch(/503/);
    expect(first.nextPollAt).toBe('2026-11-13T10:15:00.000Z');
    fake.put(TABLES.INGEST_TABLE, { ...first, nextPollAt: NOW });
    await run(mockFetch([[/trades/, { status: 503, body: {} }]]).fetch);
    expect(conn(DHAN_REF).nextPollAt).toBe('2026-11-13T10:30:00.000Z');
  });

  it('an unexpected error on one connection is caught, logged without secrets, and the next connection still runs', async () => {
    await seedDhan();
    await seedDhan({}, 'u2');
    trial('u2');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let n = 0;
    const fetchFn = (async (url: any) => {
      if (n++ === 0) throw new TypeError(`boom dhan-secret-token ${url}`);
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;
    const summary = await run(fetchFn);
    const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
    log.mockRestore();
    expect(summary).toMatchObject({ due: 2 });
    expect(summary.ok + summary.failed).toBe(2);
    expect(summary.failed).toBe(1);
    expect(lines).not.toContain('dhan-secret-token');
    const errs = [conn(DHAN_REF, 'u1'), conn(DHAN_REF, 'u2')].map((c) => c.lastError).filter(Boolean);
    expect(errs).toHaveLength(1);
    expect(errs[0]).not.toContain('dhan-secret-token');
  });

  it('skips a user without auto sync and checks again in an hour', async () => {
    fake.reset();
    fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2026-01-01T00:00:00Z' });
    await seedDhan();
    const m = dhanFetch();
    expect(await run(m.fetch)).toMatchObject({ due: 1, skipped: 1 });
    expect(m.calls).toHaveLength(0);
    expect(conn(DHAN_REF)).toMatchObject({ lastError: 'Sync paused: TradeQut Pro needed.', nextPollAt: '2026-11-13T11:00:00.000Z' });
  });

  it('drops a connection that is no longer bound from the due index without fetching', async () => {
    await seedDhan({ status: 'disconnected' });
    const m = dhanFetch();
    await run(m.fetch);
    expect(m.calls).toHaveLength(0);
    expect(conn(DHAN_REF).pullShard).toBeUndefined();
  });

  it('stores a renewed token sealed and its new expiry', async () => {
    await seedDhan({ tokenExpiresAt: '2026-11-13T12:00:00Z' });
    const m = mockFetch([[/RenewToken/, { body: { accessToken: 'renewed-token', expiryTime: '2026-11-14T15:30:00.000' } }], [/trades/, { body: [] }]]);
    await run(m.fetch);
    const c = conn(DHAN_REF);
    expect(c.tokenExpiresAt).toBe('2026-11-14T10:00:00.000Z');
    expect(JSON.stringify(c.cred)).not.toContain('renewed-token');
    expect(await openCredential({ userId: 'u1', connectionRef: DHAN_REF }, c.cred, masterKey)).toEqual({ clientId: '1000000132', accessToken: 'renewed-token' });
  });

  it('a dying token that renewal refused still delivers its fills, then asks for a new one', async () => {
    await seedDhan({ tokenExpiresAt: '2026-11-13T12:00:00Z' });
    const m = mockFetch([[/RenewToken/, { status: 401, body: DH901 }], [/trades/, (n) => ({ body: n === 0 ? [EQUITY_BUY, EQUITY_SELL] : [] })]]);
    await run(m.fetch);
    expect(trades()).toHaveLength(1);
    expect(conn(DHAN_REF)).toMatchObject({ needsToken: true });
    expect(conn(DHAN_REF).pullShard).toBeUndefined();
  });

  it('clears backfillFrom when the sweep reaches the present', async () => {
    await seedDhan({ backfillFrom: '2026-11-01T00:00:00Z' });
    await run(dhanFetch().fetch);
    expect(conn(DHAN_REF).backfillFrom).toBeNull();
  });
});

describe('runDuePulls: batching', () => {
  it('sends at most 100 items per ingest call, oldest first, and follows `more`', async () => {
    await seedDhan();
    const items = Array.from({ length: 230 }, (_, i) => ({ kind: 'fill', ref: `f${i}`, fillId: `f${i}`, symbol: `S${i}`, side: 'BUY', quantity: 1, price: 10, time: `2026-11-13T04:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`, assetClass: 'stock', exchange: 'NSE' }));
    vi.mocked(processFills).mockClear();
    const polls: number[] = [];
    const connector = {
      poll: async ({ state }: any) => {
        polls.push(1);
        return polls.length === 1
          ? { kind: 'fills', items, cursor: { page: 2 }, more: true, nextPollAt: NOW }
          : { kind: 'fills', items: [], cursor: { page: 3 }, nextPollAt: '2026-11-13T10:15:00.000Z', _seen: state.cursor };
      },
    };
    const summary = await run(mockFetch([]).fetch, { connectors: { dhan: connector } });
    expect(summary.ok).toBe(1);
    expect(polls).toHaveLength(2);
    const c = conn(DHAN_REF);
    expect(c.counters.received).toBe(230);
    expect(c.cursor).toEqual({ page: 3 });
    const sizes = vi.mocked(processFills).mock.calls.map((c) => c[2].length);
    expect(sizes).toEqual([100, 100, 30]);
    expect(fake.all(TABLES.INGEST_TABLE).filter((i) => i.key.startsWith('OPENFILL#'))).toHaveLength(230);
  });

  it('stops following `more` after four rounds and leaves the connection due', async () => {
    await seedDhan();
    let rounds = 0;
    const connector = { poll: async () => (rounds++, { kind: 'fills', items: [], cursor: { r: rounds }, more: true, nextPollAt: NOW }) };
    await run(mockFetch([]).fetch, { connectors: { dhan: connector } });
    expect(rounds).toBe(4);
    expect(conn(DHAN_REF)).toMatchObject({ cursor: { r: 4 }, nextPollAt: NOW });
  });

  it('stops starting connections when the time budget is gone', async () => {
    await seedDhan();
    await seedDhan({}, 'u2');
    trial('u2');
    const m = dhanFetch([]);
    const summary = await run(m.fetch, { msLeft: () => 10_000 });
    expect(summary.due).toBe(2);
    expect(m.calls).toHaveLength(0);
    expect(summary.ok).toBe(0);
  });
});

describe('runDuePulls: IBKR and OANDA', () => {
  it('IBKR: reads the statement and saves the fills with their commission', async () => {
    const c = await putPullConnection({
      userId: 'u1', platform: 'ibkr', brokerServer: 'ibkr', brokerAccount: 'U1234567', brokerName: 'Interactive Brokers', accountCurrency: 'USD', accountId: 'acc2', accountName: 'IBKR', backfillFrom: null,
      credential: { token: 'flex-secret', queryId: '1' }, tokenExpiresAt: null, now: new Date('2026-12-02T00:00:00Z'), masterKey,
    });
    const m = mockFetch([[/SendRequest/, { text: SEND_OK }], [/GetStatement/, { text: statement([STK_BUY, STK_SELL]) }]]);
    const summary = await run(m.fetch, {}, '2026-12-02T09:30:00Z');
    expect(summary).toMatchObject({ ok: 1 });
    expect(trades()).toHaveLength(1);
    expect(trades()[0]).toMatchObject({ symbol: 'AAPL', importSource: 'ibkr', fees: 2.1 });
    expect(conn(c.connectionRef).nextPollAt).toBe('2026-12-03T09:30:00.000Z');
  });

  it('OANDA: saves a closed position with OANDA\'s profit and a second poll adds nothing', async () => {
    const c = await putPullConnection({
      userId: 'u1', platform: 'oanda', brokerServer: 'oanda-practice', brokerAccount: ACCOUNT, brokerName: 'OANDA', accountCurrency: 'USD', accountId: 'acc3', accountName: 'OANDA', backfillFrom: '1970-01-01T00:00:00Z',
      credential: { token: 'oanda-secret', environment: 'practice', accountId: ACCOUNT }, tokenExpiresAt: null, now: new Date('2026-12-02T00:00:00Z'), masterKey,
    });
    const batch = [[OPEN_LONG, CLOSE_LONG], []];
    const mk = () => mockFetch([[/sinceid/, (n) => ({ body: { transactions: batch[n] ?? [], lastTransactionID: '6440' } })]]);
    await run(mk().fetch, {}, '2026-12-02T10:00:00Z');
    expect(trades()).toHaveLength(1);
    expect(trades()[0]).toMatchObject({ symbol: 'EURUSD', importSource: 'oanda', grossPnl: 38, side: 'BUY' });
    expect(conn(c.connectionRef)).toMatchObject({ backfillFrom: null, cursor: { lastTxId: '6440' } });
    fake.put(TABLES.INGEST_TABLE, { ...conn(c.connectionRef), cursor: null, backfillFrom: '1970-01-01T00:00:00Z', nextPollAt: '2026-12-02T10:00:00.000Z' });
    await run(mk().fetch, {}, '2026-12-02T10:00:00Z');
    expect(trades()).toHaveLength(1);
  });
});

describe('error classes', () => {
  it('are distinguishable', () => {
    expect(new TokenError('x')).not.toBeInstanceOf(TransientError);
  });
});

describe('runDuePulls: concurrency and stale writes', () => {
  const renewal = { body: { accessToken: 'renewed-token', expiryTime: '2026-11-14T15:30:00.000' } };
  const credOf = async (ref = DHAN_REF) => openCredential({ userId: 'u1', connectionRef: ref }, conn(ref).cred, masterKey);
  /** Runs `during` just before the trades request is answered: the moment a user or another run can act on the connection. */
  const duringTrades = (inner: typeof fetch, during: () => Promise<unknown>) =>
    (async (url: any, init: any) => {
      if (/trades/.test(String(url))) await during();
      return inner(url, init);
    }) as typeof fetch;

  it('keeps a renewed token even when the fetch after the renewal fails', async () => {
    await seedDhan({ tokenExpiresAt: '2026-11-13T12:00:00Z' });
    const summary = await run(mockFetch([[/RenewToken/, renewal], [/trades/, { status: 503, body: {} }]]).fetch);
    expect(summary).toMatchObject({ failed: 1 });
    expect(conn(DHAN_REF).tokenExpiresAt).toBe('2026-11-14T10:00:00.000Z');
    expect(await credOf()).toEqual({ clientId: '1000000132', accessToken: 'renewed-token' });
  });

  it('two overlapping runs poll a connection once', async () => {
    await seedDhan();
    const m = dhanFetch();
    const [a, b] = await Promise.all([run(m.fetch), run(m.fetch)]);
    expect(a.ok + b.ok).toBe(1);
    expect(a.skipped + b.skipped).toBe(1);
    expect(m.calls).toHaveLength(2);
  });

  it('claims the connection for ten minutes while it is polled', async () => {
    await seedDhan();
    let during: string | undefined;
    await run(duringTrades(dhanFetch().fetch, async () => void (during = conn(DHAN_REF).nextPollAt)));
    expect(during).toBe('2026-11-13T10:10:00.000Z');
  });

  it('a poll in flight does not write the credential back after the user disconnected', async () => {
    await seedDhan({ tokenExpiresAt: '2026-11-13T12:00:00Z' });
    const gone = () => patchConnection('u1', DHAN_REF, { status: 'disconnected' }, ['cred', 'pullShard', 'nextPollAt']);
    await run(duringTrades(mockFetch([[/RenewToken/, renewal], [/trades/, { body: [] }]]).fetch, gone));
    expect(conn(DHAN_REF)).toMatchObject({ status: 'disconnected', lastSyncAt: null });
    expect(conn(DHAN_REF).cred).toBeUndefined();
  });

  it('a token refusal from before the user pasted a new token does not flag the new token', async () => {
    await seedDhan();
    const fresh = () => replaceCredential('u1', DHAN_REF, { clientId: '1000000132', accessToken: 'fresh-token' }, '2026-11-14T04:00:00Z', new Date(NOW), masterKey);
    const summary = await run(duringTrades(mockFetch([[/trades/, { status: 401, body: DH901 }]]).fetch, fresh));
    expect(summary).toMatchObject({ needsToken: 0 });
    expect(conn(DHAN_REF)).toMatchObject({ needsToken: false, lastError: null, pullShard: 'pull' });
    expect(await credOf()).toEqual({ clientId: '1000000132', accessToken: 'fresh-token' });
  });

  it('one connection that fails outside its poll does not stop the others', async () => {
    await seedDhan();
    await seedDhan({}, 'u2');
    trial('u2');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const real = fake.ddb.send.getMockImplementation()!;
    fake.ddb.send.mockImplementation(async (cmd: any) => {
      if (cmd.input?.TableName === TABLES.SUBSCRIPTIONS_TABLE && cmd.input.Key?.userId === 'u1') throw new Error('boom');
      return real(cmd);
    });
    try {
      expect(await run(dhanFetch().fetch)).toMatchObject({ due: 2, ok: 1, failed: 1 });
    } finally {
      fake.ddb.send.mockImplementation(real);
      vi.restoreAllMocks();
    }
  });

  it('stops following more when the invocation is nearly out of time and keeps the cursor of what was fetched', async () => {
    await seedDhan();
    let rounds = 0;
    const connector = { poll: async () => (rounds++, { kind: 'fills', items: [], cursor: { r: rounds }, more: true, nextPollAt: NOW }) };
    let asked = 0;
    await run(mockFetch([]).fetch, { connectors: { dhan: connector }, msLeft: () => (asked++ < 1 ? 600_000 : 30_000) });
    expect(rounds).toBe(1);
    expect(conn(DHAN_REF)).toMatchObject({ cursor: { r: 1 }, nextPollAt: NOW });
  });

  it('connecting again drops the cursor of the earlier sweep', async () => {
    await seedDhan({ cursor: { sweepFrom: '2026-10-01' } });
    expect(conn(DHAN_REF).cursor).toEqual({ sweepFrom: '2026-10-01' });
    await seedDhan();
    expect(conn(DHAN_REF).cursor).toBeNull();
  });
});

describe('runDuePulls: a user action on the schedule supersedes the poll in flight', () => {
  const renewal = { body: { accessToken: 'renewed-token', expiryTime: '2026-11-14T15:30:00.000' } };
  const duringRequest = (pattern: RegExp, inner: typeof fetch, during: () => Promise<unknown>) =>
    (async (url: any, init: any) => {
      if (pattern.test(String(url))) await during();
      return inner(url, init);
    }) as typeof fetch;

  it('a backfill asked during a poll is kept and the connection stays due', async () => {
    await seedDhan();
    const backfill = () => patchConnection('u1', DHAN_REF, { backfillFrom: '2026-10-01T00:00:00Z', pullShard: 'pull', nextPollAt: NOW });
    await run(duringRequest(/trades/, dhanFetch().fetch, backfill));
    expect(conn(DHAN_REF)).toMatchObject({ backfillFrom: '2026-10-01T00:00:00Z', nextPollAt: NOW, pullShard: 'pull' });
  });

  it('a test that flags the token during a poll leaves needsToken and the unscheduling alone', async () => {
    await seedDhan();
    const flagged = () => patchConnection('u1', DHAN_REF, { needsToken: true, lastError: 'refused' }, ['pullShard', 'nextPollAt']);
    await run(duringRequest(/trades/, dhanFetch().fetch, flagged));
    const c = conn(DHAN_REF);
    expect(c).toMatchObject({ needsToken: true, lastError: 'refused' });
    expect(c.pullShard).toBeUndefined();
    expect(c.nextPollAt).toBeUndefined();
  });

  it('a failed poll does not undo a schedule change either', async () => {
    await seedDhan();
    const backfill = () => patchConnection('u1', DHAN_REF, { pullShard: 'pull', nextPollAt: NOW });
    await run(duringRequest(/trades/, mockFetch([[/trades/, { status: 503, body: {} }]]).fetch, backfill));
    expect(conn(DHAN_REF)).toMatchObject({ nextPollAt: NOW, failCount: 0 });
  });

  it('a renewed token is still stored when the schedule changed while it was renewed', async () => {
    await seedDhan({ tokenExpiresAt: '2026-11-13T12:00:00Z' });
    const backfill = () => patchConnection('u1', DHAN_REF, { backfillFrom: '2026-10-01T00:00:00Z', nextPollAt: NOW });
    await run(duringRequest(/RenewToken/, mockFetch([[/RenewToken/, renewal], [/trades/, { body: [] }]]).fetch, backfill));
    const c = conn(DHAN_REF);
    expect(await openCredential({ userId: 'u1', connectionRef: DHAN_REF }, c.cred, masterKey)).toEqual({ clientId: '1000000132', accessToken: 'renewed-token' });
    expect(c).toMatchObject({ backfillFrom: '2026-10-01T00:00:00Z', nextPollAt: NOW });
  });
});
