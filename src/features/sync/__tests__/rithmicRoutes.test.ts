import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';
import type { FakeRithmic } from './fakeRithmic';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

const { loadHarness, HB } = await import('./harness');
const { connectionRefOf } = await import('../ingest');
const { openCredential } = await import('../pull/crypto');
const { putPullConnection } = await import('../pull/store');
const { clearSystemsCache, TEMPLATE } = await import('../pull/rithmic/session');
const { startFakeRithmic } = await import('./fakeRithmic');
const { fakeMasterKey } = await import('./pullHelpers');

const masterKey = fakeMasterKey();
const NOW = '2026-12-02T10:00:00.000Z';
let rithmic: FakeRithmic;
const h = await loadHarness(fake, { now: () => new Date(NOW), pull: { masterKey, rithmicUrl: () => rithmic.url } });
const user = h.user;

const CREDS = { username: 'trader-u', password: 'pw-secret-9', systemName: 'LucidTrading', gateway: 'test' };
const CONNECT = { platform: 'rithmic', credentials: CREDS, newAccountName: 'Lucid 50K', history: 'last_30_days' };
const REF = connectionRefOf('rithmic', 'rithmic', 'ACC1');
const conn = (ref = REF) => fake.ledger('u1', `CONN#${ref}`)!;
const everything = () => JSON.stringify([fake.all(TABLES.INGEST_TABLE), fake.all(TABLES.ACCOUNTS_TABLE)]);
const trial = (userId = 'u1') => fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId, plansVersion: 2, status: 'trial', trialEnd: '2027-01-01T00:00:00Z' });

beforeEach(async () => {
  fake.reset();
  clearSystemsCache();
  vi.stubEnv('RITHMIC_GATEWAYS', 'test');
  trial();
  rithmic = await startFakeRithmic({ systems: ['Rithmic Test', 'LucidTrading'] });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rithmic.close();
});

describe('GET /sync/pulls/rithmic/gateways and /systems', () => {
  it('lists the enabled connect points', async () => {
    const r = await user('GET', '/pulls/rithmic/gateways');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ gateways: [{ id: 'test', label: 'Rithmic Test' }] });
  });

  it('is empty (Rithmic hidden) when RITHMIC_GATEWAYS is empty or unset', async () => {
    vi.stubEnv('RITHMIC_GATEWAYS', '');
    expect((await user('GET', '/pulls/rithmic/gateways')).body.data).toEqual({ gateways: [] });
    vi.unstubAllEnvs();
    expect((await user('GET', '/pulls/rithmic/gateways')).body.data).toEqual({ gateways: [] });
  });

  it('lists the systems of an enabled gateway', async () => {
    const r = await user('GET', '/pulls/rithmic/systems?gateway=test');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ systems: ['Rithmic Test', 'LucidTrading'] });
  });

  it.each([['an unknown gateway', '?gateway=nowhere'], ['no gateway', ''], ['a real gateway that is not enabled', '?gateway=chicago']])('answers 400 VALIDATION_ERROR for %s without opening a socket', async (_n, q) => {
    const r = await user('GET', `/pulls/rithmic/systems${q}`);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('VALIDATION_ERROR');
    expect(rithmic.connections).toBe(0);
  });

  it('answers 502 BROKER_UNAVAILABLE when the gateway does not answer', async () => {
    await rithmic.close();
    const r = await user('GET', '/pulls/rithmic/systems?gateway=test');
    expect(r.status).toBe(502);
    expect(r.body.errorCode).toBe('BROKER_UNAVAILABLE');
    rithmic = await startFakeRithmic();
  });
});

describe('POST /sync/pulls/connect for rithmic', () => {
  it('logs in, reads the account, logs out, creates the account and stores the credential sealed', async () => {
    const r = await user('POST', '/pulls/connect', CONNECT);
    expect(r.status).toBe(201);
    expect(r.body.data.connection).toMatchObject({
      connectionRef: REF, platform: 'rithmic', brokerServer: 'rithmic', brokerAccount: 'ACC1', brokerName: 'LucidTrading', accountCurrency: 'USD', status: 'bound', route: 'pull', needsToken: false, accountName: 'Lucid 50K', gateway: 'test',
    });
    expect(conn().gateway).toBe('test');
    expect(rithmic.requests.map((q) => q.template_id)).toEqual([TEMPLATE.LOGIN, TEMPLATE.ACCOUNT_LIST, TEMPLATE.LOGOUT]);
    expect(conn()).toMatchObject({ pullShard: 'pull', nextPollAt: NOW });
    expect(fake.all(TABLES.ACCOUNTS_TABLE)[0]).toMatchObject({ syncBrokerAccount: 'rithmic|ACC1', currency: 'USD' });
    expect(await openCredential({ userId: 'u1', connectionRef: REF }, conn().cred, masterKey)).toEqual(CREDS);
  });

  it('returns the gateway in the connection list and never the username or password', async () => {
    await user('POST', '/pulls/connect', CONNECT);
    const listed = (await user('GET', '/connections')).body.data.connections[0];
    expect(listed.gateway).toBe('test');
    expect(JSON.stringify(listed)).not.toMatch(/trader-u|pw-secret-9|username|password/);
  });

  it('never returns or stores the password in the clear', async () => {
    const r = await user('POST', '/pulls/connect', CONNECT);
    expect(JSON.stringify(r.body)).not.toContain('pw-secret-9');
    expect(everything()).not.toContain('pw-secret-9');
    expect(JSON.stringify((await user('GET', '/connections')).body)).not.toMatch(/pw-secret-9|"cred"/);
  });

  it('several accounts and none chosen: 400 ACCOUNT_REQUIRED with the list, nothing saved', async () => {
    rithmic.accounts = [{ id: 'ACC1' }, { id: 'ACC2' }];
    const r = await user('POST', '/pulls/connect', CONNECT);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('ACCOUNT_REQUIRED');
    expect(r.body.error.accounts).toEqual(['ACC1', 'ACC2']);
    expect(fake.all(TABLES.INGEST_TABLE)).toEqual([]);
    expect(fake.all(TABLES.ACCOUNTS_TABLE)).toEqual([]);
  });

  it('connects the chosen account of several; one that is not on the login is a validation error on credentials.brokerAccountId', async () => {
    rithmic.accounts = [{ id: 'ACC1' }, { id: 'ACC2', currency: 'EUR' }];
    const ok = await user('POST', '/pulls/connect', { ...CONNECT, credentials: { ...CREDS, brokerAccountId: 'ACC2' } });
    expect(ok.status).toBe(201);
    expect(ok.body.data.connection).toMatchObject({ brokerAccount: 'ACC2', accountCurrency: 'EUR' });
    const bad = await user('POST', '/pulls/connect', { ...CONNECT, credentials: { ...CREDS, brokerAccountId: 'NOPE' } });
    expect(bad.status).toBe(400);
    expect(bad.body.errorCode).toBe('VALIDATION_ERROR');
    expect(bad.body.error.fields).toEqual([{ field: 'credentials.brokerAccountId', message: expect.any(String) }]);
  });

  it('a refused login is 400 TOKEN_REJECTED with the user message and saves nothing', async () => {
    rithmic.loginCode = ['1039', 'invalid user id or password'];
    const r = await user('POST', '/pulls/connect', CONNECT);
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('TOKEN_REJECTED');
    expect(r.body.message).toBe('Rithmic rejected the username or password.');
    expect(fake.all(TABLES.INGEST_TABLE)).toEqual([]);
    expect(fake.all(TABLES.ACCOUNTS_TABLE)).toEqual([]);
  });

  it('no answer is 502 BROKER_UNAVAILABLE', async () => {
    rithmic.dropOn = TEMPLATE.LOGIN;
    const r = await user('POST', '/pulls/connect', CONNECT);
    expect(r.status).toBe(502);
    expect(r.body.errorCode).toBe('BROKER_UNAVAILABLE');
  });

  it.each([
    ['no username', { ...CREDS, username: '' }, 'credentials.username'],
    ['no password', { ...CREDS, password: undefined }, 'credentials.password'],
    ['no system', { ...CREDS, systemName: undefined }, 'credentials.systemName'],
    ['an unknown gateway', { ...CREDS, gateway: 'nowhere' }, 'credentials.gateway'],
    ['a gateway that is not enabled', { ...CREDS, gateway: 'chicago' }, 'credentials.gateway'],
  ])('rejects %s with 400 VALIDATION_ERROR before any login', async (_n, credentials, field) => {
    const r = await user('POST', '/pulls/connect', { ...CONNECT, credentials });
    expect(r.status).toBe(400);
    expect(r.body.error.fields.map((f: any) => f.field)).toContain(field);
    expect(rithmic.connections).toBe(0);
  });

  it('is 400 for every Rithmic connect while RITHMIC_GATEWAYS is empty', async () => {
    vi.stubEnv('RITHMIC_GATEWAYS', '');
    const r = await user('POST', '/pulls/connect', CONNECT);
    expect(r.status).toBe(400);
    expect(rithmic.connections).toBe(0);
  });

  it('connecting the same account again updates the connection and keeps its counters', async () => {
    await user('POST', '/pulls/connect', CONNECT);
    fake.put(TABLES.INGEST_TABLE, { ...conn(), counters: { received: 9, created: 7, duplicates: 2, held: 0, rejected: 0 } });
    h.putAccount('acc1', { syncBrokerAccount: 'rithmic|ACC1' });
    const r = await user('POST', '/pulls/connect', { ...CONNECT, newAccountName: undefined, accountId: 'acc1' });
    expect(r.status).toBe(201);
    expect(r.body.data.connection.counters).toMatchObject({ received: 9, created: 7 });
  });
});

describe('one source per Rithmic account (SOURCE_ALREADY_SYNCING)', () => {
  const NT = { ...HB, platform: 'ninjatrader', brokerServer: 'rithmic', brokerAccount: 'ACC1', brokerName: undefined };
  const NT_REF = connectionRefOf('ninjatrader', 'rithmic', 'ACC1');

  it('connect is refused while an add-on connection is bound to rithmic|ACC1', async () => {
    await h.addon('/heartbeat', NT);
    expect((await user('POST', `/connections/${NT_REF}/bind`, { newAccountName: 'NT', history: 'all' })).status).toBe(200);
    const r = await user('POST', '/pulls/connect', CONNECT);
    expect(r.status).toBe(409);
    expect(r.body.errorCode).toBe('SOURCE_ALREADY_SYNCING');
    expect(r.body.error.platform).toBe('ninjatrader');
    expect(fake.all(TABLES.ACCOUNTS_TABLE).map((a) => a.name)).toEqual(['NT']);
    expect(fake.ledger('u1', `CONN#${REF}`)).toBeUndefined();
  });

  it('an add-on that is only pending does not block the connect', async () => {
    await h.addon('/heartbeat', NT);
    expect((await user('POST', '/pulls/connect', CONNECT)).status).toBe(201);
  });

  it('binding an add-on to rithmic|ACC1 is refused while a bound Rithmic pull holds it', async () => {
    await user('POST', '/pulls/connect', CONNECT);
    await h.addon('/heartbeat', NT);
    const r = await user('POST', `/connections/${NT_REF}/bind`, { newAccountName: 'NT', history: 'all' });
    expect(r.status).toBe(409);
    expect(r.body.errorCode).toBe('SOURCE_ALREADY_SYNCING');
    expect(r.body.error.platform).toBe('rithmic');
    expect(fake.all(TABLES.ACCOUNTS_TABLE).map((a) => a.name)).toEqual(['Lucid 50K']);
  });

  it('works again once the pull is disconnected', async () => {
    await user('POST', '/pulls/connect', CONNECT);
    await user('POST', `/connections/${REF}/disconnect`);
    await h.addon('/heartbeat', NT);
    expect((await user('POST', `/connections/${NT_REF}/bind`, { newAccountName: 'NT', history: 'all' })).status).toBe(200);
  });

  it('does not touch other brokers: an add-on can bind a server|account that a Dhan pull also names', async () => {
    await h.addon('/heartbeat', { ...NT, brokerServer: 'dhan', brokerAccount: '1000000132' });
    await putPullConnection({
      userId: 'u1', platform: 'dhan', brokerServer: 'dhan', brokerAccount: '1000000132', brokerName: 'Dhan', accountCurrency: 'INR', accountId: 'a', accountName: 'D', backfillFrom: null,
      credential: { clientId: '1000000132', accessToken: 'tok' }, tokenExpiresAt: null, now: new Date(NOW), masterKey,
    });
    const ref = connectionRefOf('ninjatrader', 'dhan', '1000000132');
    expect((await user('POST', `/connections/${ref}/bind`, { newAccountName: 'X', history: 'all' })).status).toBe(200);
  });
});

describe('PUT /sync/pulls/:ref/token and POST /:ref/test for rithmic', () => {
  beforeEach(async () => {
    await user('POST', '/pulls/connect', CONNECT);
    rithmic.requests.length = 0;
  });

  it('takes the credential again (new password), keeps the connection account and clears needsToken', async () => {
    fake.put(TABLES.INGEST_TABLE, { ...conn(), needsToken: true, lastError: 'x' });
    const r = await user('PUT', `/pulls/${REF}/token`, { credentials: { ...CREDS, password: 'new-pw-123' } });
    expect(r.status).toBe(200);
    expect(r.body.data.connection).toMatchObject({ connectionRef: REF, needsToken: false, lastError: null, gateway: 'test' });
    expect(await openCredential({ userId: 'u1', connectionRef: REF }, conn().cred, masterKey)).toMatchObject({ password: 'new-pw-123' });
    expect(everything()).not.toContain('new-pw-123');
  });

  it('a login that does not hold this connection\'s account is a validation error', async () => {
    rithmic.accounts = [{ id: 'OTHER' }];
    const r = await user('PUT', `/pulls/${REF}/token`, { credentials: CREDS });
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('VALIDATION_ERROR');
  });

  it('a refused login is TOKEN_REJECTED', async () => {
    rithmic.loginCode = ['1039', 'bad password'];
    expect((await user('PUT', `/pulls/${REF}/token`, { credentials: CREDS })).body.errorCode).toBe('TOKEN_REJECTED');
  });

  it('test is login and logout only', async () => {
    const r = await user('POST', `/pulls/${REF}/test`);
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ ok: true, tokenExpiresAt: null });
    expect(rithmic.requests.map((q) => q.template_id)).toEqual([TEMPLATE.LOGIN, TEMPLATE.LOGOUT]);
  });

  it('test with a refused login is TOKEN_REJECTED, flags needsToken and stops polling', async () => {
    rithmic.loginCode = ['1039', 'bad password'];
    const r = await user('POST', `/pulls/${REF}/test`);
    expect(r.body.errorCode).toBe('TOKEN_REJECTED');
    expect(conn()).toMatchObject({ needsToken: true });
    expect(conn().pullShard).toBeUndefined();
  });
});

describe('POST /sync/pulls/:ref/sync', () => {
  const sync = (ref = REF) => user('POST', `/pulls/${ref}/sync`);
  beforeEach(async () => {
    await user('POST', '/pulls/connect', CONNECT);
  });

  it('schedules the connection for the next tick', async () => {
    fake.put(TABLES.INGEST_TABLE, { ...conn(), nextPollAt: '2026-12-03T22:20:00.000Z', lastPolledAt: '2026-12-02T09:00:00.000Z' });
    const r = await sync();
    expect(r.status).toBe(200);
    expect(r.body.data.connection.connectionRef).toBe(REF);
    expect(conn()).toMatchObject({ nextPollAt: NOW, pullShard: 'pull' });
  });

  it('works for any pull platform', async () => {
    const c = await putPullConnection({
      userId: 'u1', platform: 'dhan', brokerServer: 'dhan', brokerAccount: '1000000132', brokerName: 'Dhan', accountCurrency: 'INR', accountId: 'a', accountName: 'D', backfillFrom: null,
      credential: { clientId: '1000000132', accessToken: 'tok' }, tokenExpiresAt: null, now: new Date(NOW), masterKey,
    });
    fake.put(TABLES.INGEST_TABLE, { ...conn(c.connectionRef), nextPollAt: '2026-12-03T04:00:00.000Z' });
    expect((await sync(c.connectionRef)).status).toBe(200);
    expect(conn(c.connectionRef).nextPollAt).toBe(NOW);
  });

  it('429 RATE_LIMITED with retryAfter when a Rithmic connection last polled under an hour ago', async () => {
    fake.put(TABLES.INGEST_TABLE, { ...conn(), nextPollAt: '2026-12-03T22:20:00.000Z', lastPolledAt: '2026-12-02T09:57:00.000Z' });
    const r = await sync();
    expect(r.status).toBe(429);
    expect(r.body.errorCode).toBe('RATE_LIMITED');
    expect(r.body.error.retryAfter).toBe(57 * 60);
    expect(conn().nextPollAt).toBe('2026-12-03T22:20:00.000Z');
  });

  it('is allowed for Rithmic at exactly an hour', async () => {
    fake.put(TABLES.INGEST_TABLE, { ...conn(), lastPolledAt: '2026-12-02T09:00:00.000Z' });
    expect((await sync()).status).toBe(200);
  });

  it('keeps the 5-minute gap for other pull platforms', async () => {
    const c = await putPullConnection({
      userId: 'u1', platform: 'dhan', brokerServer: 'dhan', brokerAccount: '1000000132', brokerName: 'Dhan', accountCurrency: 'INR', accountId: 'a', accountName: 'D', backfillFrom: null,
      credential: { clientId: '1000000132', accessToken: 'tok' }, tokenExpiresAt: null, now: new Date(NOW), masterKey,
    });
    fake.put(TABLES.INGEST_TABLE, { ...conn(c.connectionRef), lastPolledAt: '2026-12-02T09:57:00.000Z' });
    const r = await sync(c.connectionRef);
    expect(r.status).toBe(429);
    expect(r.body.error.retryAfter).toBe(120);
    fake.put(TABLES.INGEST_TABLE, { ...conn(c.connectionRef), lastPolledAt: '2026-12-02T09:55:00.000Z' });
    expect((await sync(c.connectionRef)).status).toBe(200);
  });

  it('409 CONNECTION_DISCONNECTED when disconnected', async () => {
    await user('POST', `/connections/${REF}/disconnect`);
    const r = await sync();
    expect(r.status).toBe(409);
    expect(r.body.errorCode).toBe('CONNECTION_DISCONNECTED');
  });

  it('400 VALIDATION_ERROR when the connection needs a new token', async () => {
    fake.put(TABLES.INGEST_TABLE, { ...conn(), needsToken: true });
    const r = await sync();
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('VALIDATION_ERROR');
  });

  it('402 TRIAL_EXPIRED on a read-only plan', async () => {
    fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2026-01-01T00:00:00Z' });
    const r = await sync();
    expect(r.status).toBe(402);
    expect(r.body.errorCode).toBe('TRIAL_EXPIRED');
  });

  it('404 for an unknown connection and for another user\'s', async () => {
    expect((await sync('c_unknown')).status).toBe(404);
    trial('u2');
    expect((await user('POST', `/pulls/${REF}/sync`, undefined, 'u2')).status).toBe(404);
  });
});
