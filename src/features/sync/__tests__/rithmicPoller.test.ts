import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';
import type { FakeRithmic } from './fakeRithmic';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

const { runDuePulls } = await import('../pull/poller');
const { putPullConnection } = await import('../pull/store');
const { connectionRefOf } = await import('../ingest');
const { nextRithmicPoll } = await import('../pull/rithmic/schedule');
const { TEMPLATE } = await import('../pull/rithmic/session');
const { startFakeRithmic, sec } = await import('./fakeRithmic');
const { fakeMasterKey } = await import('./pullHelpers');

const NOW = '2026-12-02T23:00:00.000Z';
const masterKey = fakeMasterKey();
const REF = connectionRefOf('rithmic', 'rithmic', 'ACC1');
let rithmic: FakeRithmic;
const conn = () => fake.ledger('u1', `CONN#${REF}`)!;
const trades = () => fake.all(TABLES.TRADES_TABLE);

const buy = { account: 'ACC1', basket: 'B1', fillId: 'F1', symbol: 'ESZ6', side: 'BUY', size: 1, price: 5000, ssboe: sec('2026-12-02T15:00:00Z') };
const sell = { ...buy, basket: 'B2', fillId: 'F2', side: 'SELL', price: 5010, ssboe: sec('2026-12-02T16:00:00Z') };

async function seed(extra: Record<string, unknown> = {}) {
  await putPullConnection({
    userId: 'u1', platform: 'rithmic', brokerServer: 'rithmic', brokerAccount: 'ACC1', brokerName: 'Rithmic Test', accountCurrency: 'USD', accountId: 'acc1', accountName: 'Test', backfillFrom: null,
    credential: { username: 'trader-u', password: 'pw-secret-9', systemName: 'Rithmic Test', gateway: 'test' }, tokenExpiresAt: null, now: new Date('2026-12-02T10:00:00Z'), masterKey,
  });
  fake.put(TABLES.INGEST_TABLE, { ...conn(), ...extra });
}
const run = () => runDuePulls({ deps: { fetch, now: () => new Date(NOW), rithmicUrl: () => rithmic.url }, masterKey });

beforeEach(async () => {
  fake.reset();
  fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2027-01-01T00:00:00Z' });
  rithmic = await startFakeRithmic({ fills: [buy, sell] });
});
afterEach(async () => {
  await rithmic.close();
});

describe('runDuePulls: a Rithmic connection', () => {
  it('saves the round trip through the ledger as channel pull and schedules the next 16:15 Chicago slot', async () => {
    await seed();
    expect(await run()).toMatchObject({ due: 1, ok: 1, failed: 0 });
    expect(trades()).toHaveLength(1);
    expect(trades()[0]).toMatchObject({ symbol: 'ES 12-26', importSource: 'rithmic', assetClass: 'futures', accountId: 'acc1', quantity: 1, grossPnl: 500 });
    const keys = fake.all(TABLES.INGEST_TABLE).filter((i) => i.key.startsWith('fill|'));
    expect(keys.map((k) => k.key).sort()).toEqual(['fill|acc1|rithmic|2026-12-02|B1:F1', 'fill|acc1|rithmic|2026-12-02|B2:F2']);
    expect(new Set(keys.map((k) => k.channel))).toEqual(new Set(['pull']));
    expect(conn()).toMatchObject({ lastError: null, needsToken: false, lastSyncAt: NOW, counters: { received: 2, created: 2, rejected: 0 }, cursor: { through: NOW } });
    expect(conn().nextPollAt).toBe(nextRithmicPoll(new Date(NOW), REF).toISOString());
    expect(rithmic.requests.at(-1)!.template_id).toBe(TEMPLATE.LOGOUT);
  });

  it('a second poll re-reads the 3 days before the cursor and creates nothing twice', async () => {
    await seed();
    await run();
    fake.put(TABLES.INGEST_TABLE, { ...conn(), nextPollAt: NOW });
    await run();
    expect(trades()).toHaveLength(1);
    expect(conn().counters).toMatchObject({ created: 2, duplicates: 2 });
  });

  it('a backfill poll clears backfillFrom when the history has been read', async () => {
    await seed({ backfillFrom: '2026-11-01T00:00:00Z' });
    await run();
    expect(conn().backfillFrom).toBeNull();
    expect(trades()).toHaveLength(1);
  });

  it('a fill of an unknown root is rejected, counted, and its text is the connection\'s lastError', async () => {
    rithmic.fills = [{ ...buy, symbol: 'ZNZ6' }];
    await seed();
    await run();
    expect(trades()).toEqual([]);
    expect(conn().counters).toMatchObject({ received: 1, rejected: 1 });
    expect(conn().lastError).toBe('Unknown futures contract ZN: its point value is missing.');
  });

  it('a refused login flags the connection and stops polling, with the Rithmic message', async () => {
    rithmic.loginCode = ['1039', 'invalid user id or password'];
    await seed();
    expect(await run()).toMatchObject({ needsToken: 1 });
    expect(conn()).toMatchObject({ needsToken: true, lastError: 'Rithmic rejected the username or password.' });
    expect(conn().pullShard).toBeUndefined();
  });

  it('a ForcedLogout is transient: retry after 15 minutes with the other-login message', async () => {
    rithmic.forceLogoutOn = TEMPLATE.FILL_HISTORY;
    await seed();
    expect(await run()).toMatchObject({ failed: 1 });
    expect(conn()).toMatchObject({ needsToken: false, failCount: 1, lastError: 'Rithmic ended the session. Another login with this username may have taken it.' });
    expect(conn().nextPollAt).toBe('2026-12-02T23:15:00.000Z');
  });

  it('never writes the username or password to the logs or the lastError', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    rithmic.loginCode = ['13', 'user trader-u pw-secret-9 busy'];
    await seed();
    await run();
    const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
    log.mockRestore();
    expect(lines).not.toMatch(/trader-u|pw-secret-9/);
    expect(JSON.stringify(conn())).not.toMatch(/trader-u|pw-secret-9/);
  });
});
