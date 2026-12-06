import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

const { loadHarness, HB, closed } = await import('./harness');
const { connectionRefOf } = await import('../ingest');
const h = await loadHarness(fake);

const REF = connectionRefOf('mt5', HB.brokerServer, HB.brokerAccount);
const SYNC = `${HB.brokerServer.toLowerCase()}|${HB.brokerAccount}`;
const account = (id: string) => fake.get(TABLES.ACCOUNTS_TABLE, { userId: 'u1', accountId: id })!;
const bind = (body: object) => h.user('POST', `/connections/${REF}/bind`, body);

beforeEach(async () => {
  fake.reset();
  fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: new Date(Date.now() + 86_400_000).toISOString() });
  await h.addon('/heartbeat', HB);
  h.putAccount('acc1', { name: 'IC Live' });
});

describe('GET /sync/connections', () => {
  it('lists the connection as the ConnectionView and the held count', async () => {
    const r = await h.user('GET', '/connections');
    expect(r.body.data.heldCount).toBe(0);
    expect(r.body.data.connections).toEqual([
      expect.objectContaining({ connectionRef: REF, platform: 'mt5', brokerServer: HB.brokerServer, brokerAccount: '5012345', brokerName: 'Raw Trading Ltd', accountCurrency: 'USD', status: 'pending', accountId: null, accountName: null, addonVersion: '1.0.0', backfillFrom: null, counters: { received: 0, created: 0, duplicates: 0, held: 0, rejected: 0 }, lastError: null }),
    ]);
  });

  it('shows only the caller\'s connections', async () => {
    expect((await h.user('GET', '/connections', undefined, 'u2')).body.data.connections).toEqual([]);
  });
});

describe('POST /sync/connections/:ref/bind', () => {
  it('binds an existing account, stores the broker account on it and asks for the full history', async () => {
    const r = await bind({ accountId: 'acc1', history: 'all' });
    expect(r.status).toBe(200);
    expect(r.body.data.connection).toMatchObject({ status: 'bound', accountId: 'acc1', accountName: 'IC Live', backfillFrom: '1970-01-01T00:00:00Z' });
    expect(account('acc1').syncBrokerAccount).toBe(SYNC);
  });

  it('creates a new account when given a name', async () => {
    const r = await bind({ newAccountName: 'My IC', history: 'last_30_days' });
    const id = r.body.data.connection.accountId;
    expect(account(id)).toMatchObject({ name: 'My IC', broker: 'Raw Trading Ltd', currency: 'USD', syncBrokerAccount: SYNC, tradeCount: 0, status: 'active' });
    const from = Date.parse(r.body.data.connection.backfillFrom);
    expect(Math.abs(Date.now() - 30 * 86_400_000 - from)).toBeLessThan(5000);
  });

  it('from_date starts that day at 00:00 UTC', async () => {
    expect((await bind({ accountId: 'acc1', history: 'from_date', fromDate: '2026-11-15' })).body.data.connection.backfillFrom).toBe('2026-11-15T00:00:00Z');
  });

  it('from_last_imported starts at the newest open date of the account\'s imported trades, else 7 days back', async () => {
    const none = await bind({ accountId: 'acc1', history: 'from_last_imported' });
    expect(Math.abs(Date.now() - 7 * 86_400_000 - Date.parse(none.body.data.connection.backfillFrom))).toBeLessThan(5000);

    fake.put(TABLES.TRADES_TABLE, { userId: 'u1', tradeId: 'a', accountId: 'acc1', openDate: '2026-11-01T10:00:00.000Z', idempotencyKey: 'imp|acc1|mt5|mt5:1-acc1' });
    fake.put(TABLES.TRADES_TABLE, { userId: 'u1', tradeId: 'b', accountId: 'acc1', openDate: '2026-11-20T10:00:00.000Z', idempotencyKey: 'imp|acc1|mt5|mt5:2-acc1' });
    fake.put(TABLES.TRADES_TABLE, { userId: 'u1', tradeId: 'c', accountId: 'acc1', openDate: '2026-12-02T10:00:00.000Z' });
    expect((await bind({ accountId: 'acc1', history: 'from_last_imported' })).body.data.connection.backfillFrom).toBe('2026-11-20T10:00:00.000Z');
  });

  it('409 BROKER_ACCOUNT_CONFLICT when the account already syncs another broker account, and the connection stays pending', async () => {
    h.putAccount('acc2', { syncBrokerAccount: 'other|999' });
    const r = await h.user('POST', `/connections/${REF}/bind`, { accountId: 'acc2', history: 'all' });
    expect([r.status, r.body.errorCode]).toEqual([409, 'BROKER_ACCOUNT_CONFLICT']);
    expect((await h.user('GET', '/connections')).body.data.connections[0].status).toBe('pending');
  });

  it('binding the same login to its account again is allowed', async () => {
    await bind({ accountId: 'acc1', history: 'all' });
    expect((await bind({ accountId: 'acc1', history: 'all' })).status).toBe(200);
  });

  it.each([
    ['both accountId and newAccountName', { accountId: 'acc1', newAccountName: 'x', history: 'all' }],
    ['neither', { history: 'all' }],
    ['an unknown history', { accountId: 'acc1', history: 'forever' }],
    ['from_date without a date', { accountId: 'acc1', history: 'from_date' }],
    ['from_date with a bad date', { accountId: 'acc1', history: 'from_date', fromDate: '15/11/2026' }],
    ['a 101 character name', { newAccountName: 'x'.repeat(101), history: 'all' }],
  ])('400 for %s', async (_n, body) => {
    expect((await bind(body)).status).toBe(400);
  });

  it('404 for an unknown connection or account', async () => {
    expect((await h.user('POST', '/connections/c_nope/bind', { accountId: 'acc1', history: 'all' })).status).toBe(404);
    expect((await bind({ accountId: 'missing', history: 'all' })).status).toBe(404);
  });

  it('another user\'s account is a 404', async () => {
    h.putAccount('theirs', {}, 'u2');
    expect((await bind({ accountId: 'theirs', history: 'all' })).status).toBe(404);
  });
});

describe('ignore, disconnect, backfill', () => {
  it('ignore and disconnect change the status; unknown refs are 404', async () => {
    expect((await h.user('POST', `/connections/${REF}/ignore`)).body.data.connection.status).toBe('ignored');
    expect((await h.user('POST', '/connections/c_nope/ignore')).status).toBe(404);
    expect((await h.user('POST', '/connections/c_nope/disconnect')).status).toBe(404);
  });

  it('disconnect keeps the trades and the ledger and stops the sync', async () => {
    await bind({ accountId: 'acc1', history: 'all' });
    await h.addon('/trades', { platform: 'mt5', brokerServer: HB.brokerServer, brokerAccount: HB.brokerAccount, items: [closed(1)] });
    const r = await h.user('POST', `/connections/${REF}/disconnect`);
    expect(r.body.data.connection).toMatchObject({ status: 'disconnected', backfillFrom: null });
    expect(fake.all(TABLES.TRADES_TABLE)).toHaveLength(1);
    expect(fake.ledger('u1', 'imp|acc1|mt5|mt5:1')!.state).toBe('active');
    const again = await h.addon('/trades', { platform: 'mt5', brokerServer: HB.brokerServer, brokerAccount: HB.brokerAccount, items: [closed(2)] });
    expect(again.body.errorCode).toBe('CONNECTION_DISCONNECTED');
  });

  it('backfill sets backfillFrom for a bound connection and is 409 otherwise', async () => {
    expect((await h.user('POST', `/connections/${REF}/backfill`, { fromDate: '2026-10-01' })).status).toBe(409);
    await bind({ accountId: 'acc1', history: 'last_30_days' });
    const r = await h.user('POST', `/connections/${REF}/backfill`, { fromDate: '2026-10-01' });
    expect(r.body.data.connection.backfillFrom).toBe('2026-10-01T00:00:00Z');
    expect((await h.user('POST', `/connections/${REF}/backfill`, { fromDate: 'soon' })).status).toBe(400);
    expect((await h.user('POST', '/connections/c_nope/backfill', { fromDate: '2026-10-01' })).status).toBe(404);
  });
});
