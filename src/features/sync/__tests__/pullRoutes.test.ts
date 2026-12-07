import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

const { loadHarness } = await import('./harness');
const { connectionRefOf } = await import('../ingest');
const { openCredential } = await import('../pull/crypto');
const { DH901 } = await import('./fixtures/dhan');
const { INVALID_REQUEST, SEND_OK, TOKEN_INVALID } = await import('./fixtures/ibkr');
const { ACCOUNT, ACCOUNTS, SUMMARY, TWO_ACCOUNTS } = await import('./fixtures/oanda');
const { mockFetch, fakeMasterKey } = await import('./pullHelpers');

const masterKey = fakeMasterKey();
let net = mockFetch([]);
const h = await loadHarness(fake, { now: () => new Date('2026-12-02T10:00:00Z'), pull: { fetch: ((...a: Parameters<typeof fetch>) => net.fetch(...a)) as typeof fetch, masterKey } });
const user = h.user;

const DHAN = { platform: 'dhan', credentials: { clientId: '1000000132', accessToken: 'dhan-secret-token-0123456789' }, newAccountName: 'Dhan main', history: 'all' };
const DHAN_REF = connectionRefOf('dhan', 'dhan', '1000000132');
const IBKR = { platform: 'ibkr', credentials: { token: 'flexsecret123', queryId: '555111', brokerAccountId: 'U1234567' }, newAccountName: 'IBKR', history: 'last_30_days' };
const OANDA = { platform: 'oanda', credentials: { token: 'oanda-secret-token', environment: 'practice' }, newAccountName: 'OANDA', history: 'all' };
const conn = (ref: string) => fake.ledger('u1', `CONN#${ref}`)!;
const dhanOk = () => mockFetch([[/trades/, { body: [] }]]);
const everything = () => JSON.stringify([fake.all(TABLES.INGEST_TABLE), fake.all(TABLES.ACCOUNTS_TABLE)]);

beforeEach(() => {
  fake.reset();
  fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2027-01-01T00:00:00Z' });
  net = dhanOk();
});

describe('POST /sync/pulls/connect', () => {
  it('connects Dhan: verifies the token, creates the account, stores the credential sealed and schedules the first poll', async () => {
    const r = await user('POST', '/pulls/connect', DHAN);
    expect(r.status).toBe(201);
    expect(r.body.data.connection).toMatchObject({
      connectionRef: DHAN_REF, platform: 'dhan', brokerServer: 'dhan', brokerAccount: '1000000132', brokerName: 'Dhan', accountCurrency: 'INR', status: 'bound', accountName: 'Dhan main', route: 'pull',
      needsToken: false, lastSyncAt: null, backfillFrom: '1970-01-01T00:00:00Z', lastError: null,
    });
    expect(r.body.data.connection.tokenExpiresAt).toBe('2026-12-03T10:00:00.000Z');
    expect(net.calls[0].headers['access-token']).toBe('dhan-secret-token-0123456789');
    expect(conn(DHAN_REF)).toMatchObject({ pullShard: 'pull', nextPollAt: '2026-12-02T10:00:00.000Z', route: 'pull' });
    expect(fake.all(TABLES.ACCOUNTS_TABLE)[0]).toMatchObject({ name: 'Dhan main', syncBrokerAccount: 'dhan|1000000132', currency: 'INR' });
    expect(await openCredential({ userId: 'u1', connectionRef: DHAN_REF }, conn(DHAN_REF).cred, masterKey)).toEqual({ clientId: '1000000132', accessToken: 'dhan-secret-token-0123456789' });
  });

  it('never returns or stores the secret in the clear', async () => {
    const r = await user('POST', '/pulls/connect', DHAN);
    expect(JSON.stringify(r.body)).not.toContain('dhan-secret-token');
    expect(everything()).not.toContain('dhan-secret-token');
    expect(JSON.stringify((await user('GET', '/connections')).body)).not.toMatch(/dhan-secret-token|"cred"|ciphertext/);
  });

  it('rejects a token the broker refuses and saves nothing', async () => {
    net = mockFetch([[/trades/, { status: 401, body: DH901 }]]);
    const r = await user('POST', '/pulls/connect', DHAN);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('TOKEN_REJECTED');
    expect(fake.all(TABLES.INGEST_TABLE)).toEqual([]);
    expect(fake.all(TABLES.ACCOUNTS_TABLE)).toEqual([]);
  });

  it('answers 502 when the broker cannot be reached', async () => {
    net = mockFetch([[/trades/, { status: 503, body: {} }]]);
    const r = await user('POST', '/pulls/connect', DHAN);
    expect(r.status).toBe(502);
    expect(r.body.errorCode).toBe('BROKER_UNAVAILABLE');
  });

  it.each([
    ['an unknown platform', { ...DHAN, platform: 'mt5' }],
    ['no credentials', { ...DHAN, credentials: undefined }],
    ['a missing client id', { ...DHAN, credentials: { accessToken: 'x'.repeat(30) } }],
    ['a token with spaces', { ...DHAN, credentials: { clientId: '1', accessToken: 'a b'.repeat(10) } }],
    ['neither account nor name', { ...DHAN, newAccountName: undefined }],
    ['a bad history', { ...DHAN, history: 'yesterday' }],
    ['IBKR without the account id', { ...IBKR, credentials: { token: 'abc', queryId: '1' } }],
    ['IBKR with a non-numeric query id', { ...IBKR, credentials: { ...IBKR.credentials, queryId: 'abc' } }],
    ['OANDA with another environment', { ...OANDA, credentials: { ...OANDA.credentials, environment: 'demo' } }],
  ])('rejects %s with 400 VALIDATION_ERROR before calling the broker', async (_n, body) => {
    const r = await user('POST', '/pulls/connect', body);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('VALIDATION_ERROR');
    expect(net.calls).toHaveLength(0);
  });

  it('refuses an account that already syncs another broker account', async () => {
    h.putAccount('acc1', { syncBrokerAccount: 'ibkr|U999' });
    const r = await user('POST', '/pulls/connect', { ...DHAN, newAccountName: undefined, accountId: 'acc1' });
    expect(r.status).toBe(409);
    expect(r.body.errorCode).toBe('BROKER_ACCOUNT_CONFLICT');
    expect(fake.all(TABLES.INGEST_TABLE)).toEqual([]);
  });

  it('connects IBKR with the account id the user typed, after a SendRequest', async () => {
    net = mockFetch([[/SendRequest/, { text: SEND_OK }]]);
    const r = await user('POST', '/pulls/connect', IBKR);
    expect(r.status).toBe(201);
    expect(r.body.data.connection).toMatchObject({ platform: 'ibkr', brokerServer: 'ibkr', brokerAccount: 'U1234567', tokenExpiresAt: null, needsToken: false });
    expect(net.calls).toHaveLength(1);
  });

  it('IBKR: a refused token is TOKEN_REJECTED', async () => {
    net = mockFetch([[/SendRequest/, { text: TOKEN_INVALID }]]);
    expect((await user('POST', '/pulls/connect', IBKR)).body.errorCode).toBe('TOKEN_REJECTED');
  });

  it('connects OANDA by listing the token\'s only account and reading its currency', async () => {
    net = mockFetch([[/\/v3\/accounts$/, { body: ACCOUNTS }], [/summary$/, { body: SUMMARY }]]);
    const r = await user('POST', '/pulls/connect', OANDA);
    expect(r.status).toBe(201);
    expect(r.body.data.connection).toMatchObject({ platform: 'oanda', brokerServer: 'oanda-practice', brokerAccount: ACCOUNT, brokerName: 'OANDA', accountCurrency: 'USD' });
  });

  it('OANDA: a token with several accounts needs the account id and the answer lists them', async () => {
    net = mockFetch([[/\/v3\/accounts$/, { body: TWO_ACCOUNTS }]]);
    const r = await user('POST', '/pulls/connect', OANDA);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('ACCOUNT_REQUIRED');
    expect(r.body.error.accounts).toEqual([ACCOUNT, '101-001-1234567-002']);
    expect(fake.all(TABLES.ACCOUNTS_TABLE)).toEqual([]);
  });

  it('OANDA: an account id the token does not have is a validation error', async () => {
    net = mockFetch([[/\/v3\/accounts$/, { body: ACCOUNTS }]]);
    const r = await user('POST', '/pulls/connect', { ...OANDA, credentials: { ...OANDA.credentials, brokerAccountId: '101-001-9999999-001' } });
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('VALIDATION_ERROR');
  });

  it('keeps the counters when the same broker account is connected again', async () => {
    await user('POST', '/pulls/connect', DHAN);
    fake.put(TABLES.INGEST_TABLE, { ...conn(DHAN_REF), counters: { received: 9, created: 7, duplicates: 2, held: 0, rejected: 0 }, needsToken: true });
    h.putAccount('acc1', { syncBrokerAccount: 'dhan|1000000132' });
    const r = await user('POST', '/pulls/connect', { ...DHAN, newAccountName: undefined, accountId: 'acc1', history: 'last_30_days' });
    expect(r.status).toBe(201);
    expect(r.body.data.connection).toMatchObject({ needsToken: false, counters: { received: 9, created: 7 }, accountName: 'acc1' });
  });

  it('does not exist for an expired trial: the read-only guard answers first', async () => {
    fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2026-01-01T00:00:00Z' });
    const r = await user('POST', '/pulls/connect', DHAN);
    expect(r.status).toBe(402);
    expect(net.calls).toHaveLength(0);
  });
});

describe('PUT /sync/pulls/:ref/token', () => {
  const flagged = async () => {
    await user('POST', '/pulls/connect', DHAN);
    fake.put(TABLES.INGEST_TABLE, { ...conn(DHAN_REF), needsToken: true, lastError: 'The broker rejected the saved token. Paste a new one.' });
    const { pullShard: _p, nextPollAt: _n, ...rest } = conn(DHAN_REF);
    fake.put(TABLES.INGEST_TABLE, rest);
  };
  const NEW = { credentials: { clientId: '1000000132', accessToken: 'dhan-NEW-token-0123456789' } };

  it('stores the new token, clears needsToken and lastError, and makes the connection due again', async () => {
    await flagged();
    const r = await user('PUT', `/pulls/${DHAN_REF}/token`, NEW);
    expect(r.status).toBe(200);
    expect(r.body.data.connection).toMatchObject({ needsToken: false, lastError: null, status: 'bound' });
    expect(conn(DHAN_REF)).toMatchObject({ pullShard: 'pull', nextPollAt: '2026-12-02T10:00:00.000Z' });
    expect(await openCredential({ userId: 'u1', connectionRef: DHAN_REF }, conn(DHAN_REF).cred, masterKey)).toMatchObject({ accessToken: 'dhan-NEW-token-0123456789' });
    expect(everything()).not.toContain('dhan-NEW-token');
  });

  it('keeps the old token when the broker refuses the new one', async () => {
    await flagged();
    net = mockFetch([[/trades/, { status: 401, body: DH901 }]]);
    const r = await user('PUT', `/pulls/${DHAN_REF}/token`, NEW);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('TOKEN_REJECTED');
    expect(conn(DHAN_REF).needsToken).toBe(true);
  });

  it('refuses a Dhan client id that is not this connection\'s', async () => {
    await flagged();
    const r = await user('PUT', `/pulls/${DHAN_REF}/token`, { credentials: { clientId: '2000000001', accessToken: 'x'.repeat(30) } });
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('VALIDATION_ERROR');
  });

  it('is 404 for an add-on connection and for an unknown one', async () => {
    await h.addon('/heartbeat', { platform: 'mt5', addonVersion: '1.0.0', brokerServer: 'S', brokerAccount: '1' });
    expect((await user('PUT', `/pulls/${connectionRefOf('mt5', 'S', '1')}/token`, NEW)).status).toBe(404);
    expect((await user('PUT', '/pulls/c_nope/token', NEW)).status).toBe(404);
  });

  it('is 409 for a disconnected connection', async () => {
    await user('POST', '/pulls/connect', DHAN);
    await user('POST', `/connections/${DHAN_REF}/disconnect`);
    const r = await user('PUT', `/pulls/${DHAN_REF}/token`, NEW);
    expect(r.status).toBe(409);
    expect(r.body.errorCode).toBe('CONNECTION_DISCONNECTED');
  });
});

describe('POST /sync/pulls/:ref/test', () => {
  it('checks the stored token with the broker and reports ok', async () => {
    await user('POST', '/pulls/connect', DHAN);
    net = dhanOk();
    const r = await user('POST', `/pulls/${DHAN_REF}/test`);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ ok: true, tokenExpiresAt: '2026-12-03T10:00:00.000Z' });
    expect(net.calls[0].headers['access-token']).toBe('dhan-secret-token-0123456789');
  });

  it('a refused token answers TOKEN_REJECTED and flags the connection', async () => {
    await user('POST', '/pulls/connect', DHAN);
    net = mockFetch([[/trades/, { status: 401, body: DH901 }]]);
    const r = await user('POST', `/pulls/${DHAN_REF}/test`);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('TOKEN_REJECTED');
    expect(conn(DHAN_REF)).toMatchObject({ needsToken: true });
    expect(conn(DHAN_REF).pullShard).toBeUndefined();
  });

  it('answers 502 when the broker is down and changes nothing', async () => {
    await user('POST', '/pulls/connect', DHAN);
    net = mockFetch([[/trades/, { status: 500, body: {} }]]);
    expect((await user('POST', `/pulls/${DHAN_REF}/test`)).status).toBe(502);
    expect(conn(DHAN_REF).needsToken).toBe(false);
  });

  it('IBKR answering 1020 to a stored token is a broker problem, not a refused token', async () => {
    net = mockFetch([[/SendRequest/, { text: SEND_OK }]]);
    await user('POST', '/pulls/connect', IBKR);
    const ref = connectionRefOf('ibkr', 'ibkr', 'U1234567');
    net = mockFetch([[/SendRequest/, { text: INVALID_REQUEST }]]);
    const r = await user('POST', `/pulls/${ref}/test`);
    expect(r.status).toBe(502);
    expect(conn(ref)).toMatchObject({ needsToken: false, pullShard: 'pull' });
  });

  it('is 409 once disconnected and 404 for an unknown connection', async () => {
    await user('POST', '/pulls/connect', DHAN);
    await user('POST', `/connections/${DHAN_REF}/disconnect`);
    expect((await user('POST', `/pulls/${DHAN_REF}/test`)).status).toBe(409);
    expect((await user('POST', '/pulls/c_nope/test')).status).toBe(404);
  });
});

describe('existing connection routes on a pull connection', () => {
  it('disconnect deletes the credential, stops the polling and keeps the history', async () => {
    await user('POST', '/pulls/connect', DHAN);
    fake.put(TABLES.INGEST_TABLE, { ...conn(DHAN_REF), counters: { received: 5, created: 5, duplicates: 0, held: 0, rejected: 0 } });
    const r = await user('POST', `/connections/${DHAN_REF}/disconnect`);
    expect(r.status).toBe(200);
    expect(r.body.data.connection).toMatchObject({ status: 'disconnected', backfillFrom: null, counters: { created: 5 } });
    const c = conn(DHAN_REF);
    expect(c.cred).toBeUndefined();
    expect(c.pullShard).toBeUndefined();
    expect(c.nextPollAt).toBeUndefined();
  });

  it('a lapsed user can still disconnect (and so remove the stored token)', async () => {
    await user('POST', '/pulls/connect', DHAN);
    fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2026-01-01T00:00:00Z' });
    expect((await user('POST', `/connections/${DHAN_REF}/disconnect`)).status).toBe(200);
    expect(conn(DHAN_REF).cred).toBeUndefined();
  });

  it('bind is refused: a pull connection is made by connect', async () => {
    await user('POST', '/pulls/connect', DHAN);
    const r = await user('POST', `/connections/${DHAN_REF}/bind`, { newAccountName: 'x', history: 'all' });
    expect(r.status).toBe(409);
    expect(r.body.errorCode).toBe('PULL_CONNECTION');
  });

  it('a backfill request makes the connection due now', async () => {
    await user('POST', '/pulls/connect', DHAN);
    fake.put(TABLES.INGEST_TABLE, { ...conn(DHAN_REF), nextPollAt: '2026-12-02T18:00:00.000Z' });
    const r = await user('POST', `/connections/${DHAN_REF}/backfill`, { fromDate: '2026-11-01' });
    expect(r.status).toBe(200);
    expect(conn(DHAN_REF)).toMatchObject({ backfillFrom: '2026-11-01T00:00:00Z', nextPollAt: '2026-12-02T10:00:00.000Z' });
  });

  it('lists a pull connection with its pull fields beside the add-on ones', async () => {
    await user('POST', '/pulls/connect', DHAN);
    await h.addon('/heartbeat', { platform: 'mt5', addonVersion: '1.0.0', brokerServer: 'S', brokerAccount: '1' });
    const list = (await user('GET', '/connections')).body.data.connections;
    expect(list.find((c: any) => c.platform === 'mt5')).not.toHaveProperty('needsToken');
    expect(list.find((c: any) => c.platform === 'dhan')).toMatchObject({ route: 'pull', needsToken: false });
  });
});
