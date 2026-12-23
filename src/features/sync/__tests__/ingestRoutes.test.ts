import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

const { loadHarness, HB, closed } = await import('./harness');
const { importKey, parseImport } = await import('../../import/service');
const { toStoredTrade } = await import('../ingest');
const { saveKeyed } = await import('../ledger');
const { softDeleteTrade } = await import('../../../shared/softDelete');
const h = await loadHarness(fake);

const REF = (await import('../ingest')).connectionRefOf('mt5', HB.brokerServer, HB.brokerAccount);
const trades = () => fake.all(TABLES.TRADES_TABLE);
const conn = () => fake.ledger('u1', `CONN#${REF}`)!;
const trial = () => fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: new Date(Date.now() + 86_400_000).toISOString() });

const send = (items: unknown[], extra: object = {}) =>
  h.addon('/trades', { platform: 'mt5', brokerServer: HB.brokerServer, brokerAccount: HB.brokerAccount, backfillComplete: false, items, ...extra });
const results = (r: any) => r.body.data.results.map((x: any) => x.status);

async function bindAccount(history = 'all', accountId = 'acc1') {
  await h.addon('/heartbeat', HB);
  h.putAccount(accountId, { name: 'IC Live' });
  return h.user('POST', `/connections/${REF}/bind`, { accountId, history });
}

beforeEach(() => {
  fake.reset();
  trial();
});

describe('POST /ingest/heartbeat', () => {
  it('creates a pending connection on the first heartbeat and answers the contract shape', async () => {
    const r = await h.addon('/heartbeat', HB);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ connectionRef: REF, connectionStatus: 'pending', accountName: null, backfillFrom: null, minIntervalSec: 60 });
    expect(r.body.data.serverTime).toMatch(/Z$/);
    expect(conn()).toMatchObject({ platform: 'mt5', brokerServer: HB.brokerServer, brokerAccount: '5012345', brokerName: 'Raw Trading Ltd', accountCurrency: 'USD', status: 'pending', addonVersion: '1.0.0' });
    expect(conn().counters).toEqual({ received: 0, created: 0, duplicates: 0, held: 0, rejected: 0 });
  });

  it('every heartbeat updates the time and add-on version and keeps one connection', async () => {
    await h.addon('/heartbeat', HB);
    const first = conn().lastHeartbeatAt;
    await new Promise((r) => setTimeout(r, 5));
    await h.addon('/heartbeat', { ...HB, addonVersion: '1.0.1' });
    expect(conn().addonVersion).toBe('1.0.1');
    expect(conn().lastHeartbeatAt >= first).toBe(true);
    expect(fake.all(TABLES.INGEST_TABLE).filter((i) => i.key.startsWith('CONN#'))).toHaveLength(1);
  });

  it.each([
    ['an unknown platform', { platform: 'tradingview' }],
    ['no broker server', { brokerServer: '' }],
    ['a 101 character broker server', { brokerServer: 'x'.repeat(101) }],
    ['a 65 character broker account', { brokerAccount: '1'.repeat(65) }],
    ['no add-on version', { addonVersion: undefined }],
  ])('400 for %s', async (_n, patch) => {
    const r = await h.addon('/heartbeat', { ...HB, ...patch });
    expect(r.status).toBe(400);
    expect(r.body.errorCode).toBe('VALIDATION_ERROR');
  });

  it('answers plan_required when the plan has no auto_sync', async () => {
    fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2020-01-01T00:00:00Z' });
    const r = await h.addon('/heartbeat', HB);
    expect(r.status).toBe(200);
    expect(r.body.data.connectionStatus).toBe('plan_required');
  });

  it('a bound connection returns the account name and the backfill start', async () => {
    await bindAccount();
    const r = await h.addon('/heartbeat', HB);
    expect(r.body.data).toMatchObject({ connectionStatus: 'bound', accountName: 'IC Live', backfillFrom: '1970-01-01T00:00:00Z' });
  });
});

describe('POST /ingest/trades: request rules', () => {
  it('an unknown connection is created pending and answered 409 CONNECTION_PENDING', async () => {
    const r = await send([closed(1)]);
    expect(r.status).toBe(409);
    expect(r.body.errorCode).toBe('CONNECTION_PENDING');
    expect(conn().status).toBe('pending');
    expect(trades()).toHaveLength(0);
  });

  it.each([['ignored', 'CONNECTION_IGNORED'], ['disconnected', 'CONNECTION_DISCONNECTED']])('409 %s connection', async (status, code) => {
    await bindAccount();
    await h.user('POST', `/connections/${REF}/${status === 'ignored' ? 'ignore' : 'disconnect'}`);
    const r = await send([closed(1)]);
    expect([r.status, r.body.errorCode]).toEqual([409, code]);
  });

  it('402 PLAN_REQUIRED when the plan has no auto_sync, and no trade is written', async () => {
    await bindAccount();
    fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: '2020-01-01T00:00:00Z' });
    const r = await send([closed(1)]);
    expect([r.status, r.body.errorCode]).toEqual([402, 'PLAN_REQUIRED']);
    expect(trades()).toHaveLength(0);
  });

  it('100 items are accepted, 101 are a 400', async () => {
    await bindAccount();
    expect((await send(Array.from({ length: 100 }, (_, i) => closed(i + 1)))).status).toBe(200);
    const r = await send(Array.from({ length: 101 }, (_, i) => closed(i + 1)));
    expect([r.status, r.body.errorCode]).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('a body over 256 KB is a 413 PAYLOAD_TOO_LARGE', async () => {
    await bindAccount();
    const r = await send([closed(1, { symbol: 'X'.repeat(270_000) })]);
    expect([r.status, r.body.errorCode]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
  });

  it('empty items without backfillComplete is a 400', async () => {
    await bindAccount();
    expect((await send([])).status).toBe(400);
    expect((await send([], { backfillComplete: false })).status).toBe(400);
  });

  it('empty items with backfillComplete true clear backfillFrom', async () => {
    await bindAccount();
    expect(conn().backfillFrom).toBeTruthy();
    const r = await send([], { backfillComplete: true });
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ results: [], connectionStatus: 'bound' });
    expect(conn().backfillFrom).toBeNull();
  });

  it.each([
    ['text/plain', { 'content-type': 'text/plain' }],
    ['no content type', { 'content-type': '' }],
  ])('parses the body as JSON with %s', async (_n, headers) => {
    await bindAccount();
    const body = JSON.stringify({ platform: 'mt5', brokerServer: HB.brokerServer, brokerAccount: HB.brokerAccount, items: [closed(1)] });
    const r = await h.addon('/trades', undefined, 'u1', body, headers);
    expect(r.status).toBe(200);
    expect(results(r)).toEqual(['created']);
  });

  it('a body that is not JSON is a 400', async () => {
    await bindAccount();
    expect((await h.addon('/trades', undefined, 'u1', 'not json')).status).toBe(400);
  });
});

describe('POST /ingest/trades: closed positions', () => {
  beforeEach(async () => {
    await bindAccount();
  });

  it('creates the trade with its ledger key, then answers duplicate on a re-send, and counts both', async () => {
    const first = await send([closed(1), closed(2, { symbol: 'GBPUSD' })]);
    expect(results(first)).toEqual(['created', 'created']);
    expect(first.body.data.connectionStatus).toBe('bound');
    expect(first.body.data.results[0]).toMatchObject({ ref: '1', tradeId: expect.any(String) });
    expect(trades()).toHaveLength(2);
    expect(fake.ledger('u1', 'imp|acc1|mt5|mt5:1')).toMatchObject({ state: 'active', channel: 'addon' });
    expect(trades().find((t) => t.externalId === 'mt5:1')).toMatchObject({ importSource: 'mt5', accountId: 'acc1', idempotencyKey: 'imp|acc1|mt5|mt5:1-acc1', symbol: 'EURUSD' });

    const again = await send([closed(1), closed(2, { symbol: 'GBPUSD' })]);
    expect(results(again)).toEqual(['duplicate', 'duplicate']);
    expect(trades()).toHaveLength(2);
    expect(conn().counters).toEqual({ received: 4, created: 2, duplicates: 2, held: 0, rejected: 0 });
  });

  it('a bad item is rejected with the reason and does not stop the others', async () => {
    const r = await send([closed(1, { side: 'LONG' }), closed(2)]);
    expect(results(r)).toEqual(['rejected', 'created']);
    expect(r.body.data.results[0].error).toMatch(/side/);
    expect(conn().counters.rejected).toBe(1);
    expect(conn().lastError).toMatch(/side/);
  });

  it('a kind that does not fit the platform is rejected', async () => {
    const r = await send([{ kind: 'fill', ref: 'f1', fillId: 'f1' }]);
    expect(results(r)).toEqual(['rejected']);
  });

  it('backfillComplete true on a page with items clears backfillFrom', async () => {
    await send([closed(1)], { backfillComplete: true });
    expect(conn().backfillFrom).toBeNull();
  });

  it('Review 2: positions the MT5 file import saved come back duplicate, 0 new trades', async () => {
    const parsed = parseImport({ source: 'mt5', fileName: 'r.xlsx', contentBase64: readFileSync(join(__dirname, '../../import/fixtures/mt5.xlsx')).toString('base64') }).trades;
    for (const t of parsed) await saveKeyed('u1', toStoredTrade('u1', 'acc1', t, importKey('acc1', t)), [importKey('acc1', t)], 'file');
    const items = parsed.map((t) => closed(1, { ref: t.externalId, positionId: t.externalId.replace('mt5:', ''), symbol: t.symbol, side: t.side, volume: t.quantity, contractSize: t.contractMultiplier, entryPrice: t.entryPrice, exitPrice: t.exitPrice, openTime: t.openDate, closeTime: t.closeDate, grossProfit: t.grossPnl, commission: -t.fees }));
    const r = await send(items);
    expect(new Set(results(r))).toEqual(new Set(['duplicate']));
    expect(trades()).toHaveLength(parsed.length);
  });

  it('Review 3: after the user deletes a synced trade the 7-day re-send answers deleted_earlier and creates nothing', async () => {
    const first = await send([closed(1)]);
    await softDeleteTrade('u1', first.body.data.results[0].tradeId);
    const again = await send([closed(1)]);
    expect(results(again)).toEqual(['deleted_earlier']);
    expect(trades().filter((t) => !t.deletedAt)).toHaveLength(0);
  });

  it('Review 1: two requests that race on the same position create exactly one trade', async () => {
    const [a, b] = await Promise.all([send([closed(1)]), send([closed(1)])]);
    expect([...results(a), ...results(b)].sort()).toEqual(['created', 'duplicate']);
    expect(trades()).toHaveLength(1);
  });

  it('an add-on trade and a manual trade in the same minute are held as a possible duplicate, and a re-send stays held', async () => {
    fake.put(TABLES.TRADES_TABLE, { userId: 'u1', tradeId: 'manual1', accountId: 'acc1', symbol: 'EURUSD', side: 'BUY', quantity: 0.1, openDate: '2026-12-01T09:00:40.000Z', pnl: 1 });
    const r = await send([closed(1)]);
    expect(results(r)).toEqual(['held']);
    expect(trades()).toHaveLength(1);
    expect(conn().counters.held).toBe(1);
    expect(results(await send([closed(1)]))).toEqual(['held']);
    const held = await h.user('GET', '/held');
    expect(held.body.data.items).toHaveLength(1);
    expect(held.body.data.items[0]).toMatchObject({ reason: 'possible_duplicate', accountId: 'acc1', accountName: 'IC Live', candidateTradeId: 'manual1', connectionRef: REF });
  });

  describe('Needs review', () => {
    beforeEach(() => {
      fake.put(TABLES.TRADES_TABLE, { userId: 'u1', tradeId: 'manual1', accountId: 'acc1', symbol: 'EURUSD', side: 'BUY', quantity: 0.1, openDate: '2026-12-01T09:00:40.000Z', pnl: 1 });
    });

    it('keep creates the trade and its keys as active and removes the held row; the next re-send is a duplicate', async () => {
      await send([closed(1)]);
      const [item] = (await h.user('GET', '/held')).body.data.items;
      const kept = await h.user('POST', `/held/${item.heldId}/keep`);
      expect(kept.body.data.tradeId).toEqual(expect.any(String));
      expect(trades()).toHaveLength(2);
      expect(fake.ledger('u1', 'imp|acc1|mt5|mt5:1')).toMatchObject({ state: 'active', tradeId: kept.body.data.tradeId });
      expect((await h.user('GET', '/held')).body.data.items).toHaveLength(0);
      expect(results(await send([closed(1)]))).toEqual(['duplicate']);
    });

    it('discard writes the key as discarded and removes the held row; the next re-send is deleted_earlier', async () => {
      await send([closed(1)]);
      const [item] = (await h.user('GET', '/held')).body.data.items;
      expect((await h.user('POST', `/held/${item.heldId}/discard`)).body.data).toEqual({ discarded: true });
      expect(fake.ledger('u1', 'imp|acc1|mt5|mt5:1')!.state).toBe('discarded');
      expect((await h.user('GET', '/held')).body.data.items).toHaveLength(0);
      expect(results(await send([closed(1)]))).toEqual(['deleted_earlier']);
      expect(trades()).toHaveLength(1);
    });

    it('404 for an unknown held id', async () => {
      expect((await h.user('POST', '/held/nope/keep')).status).toBe(404);
      expect((await h.user('POST', '/held/nope/discard')).status).toBe(404);
    });
  });
});
