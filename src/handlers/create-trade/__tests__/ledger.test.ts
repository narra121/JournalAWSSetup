import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from '../../../features/sync/__tests__/fakeDdb';

const fake = await vi.hoisted(async () => (await import('../../../features/sync/__tests__/fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

import { setKeysState } from '../../../features/sync/ledger';
const { handler } = await import('../app.ts');

const jwt = `${btoa('{}')}.${btoa(JSON.stringify({ sub: 'u1' }))}.sig`;
const event = (body: any) =>
  ({ headers: { authorization: `Bearer ${jwt}` }, requestContext: { requestId: 'r' }, body: JSON.stringify(body) }) as any;
const call = async (items: any[]) => {
  const res = (await handler(event({ items }), {} as any, () => {})) as any;
  return { status: res.statusCode, ...JSON.parse(res.body).data };
};
const base = { symbol: 'EURUSD', side: 'BUY', quantity: 0.1, entryPrice: 1.1, exitPrice: 1.2, openDate: '2026-12-01T09:00:00.000Z', closeDate: '2026-12-01T10:00:00.000Z', outcome: 'TP', pnl: 100, accountIds: ['acc1'] };
const KEY = 'imp|acc1|mt5|mt5:1';
const trades = () => fake.all(TABLES.TRADES_TABLE);

beforeEach(() => {
  fake.reset();
  delete process.env.INGEST_BACKFILL_DONE;
});

describe('bulk save of keyed items', () => {
  it('writes the trade with its ledger key and the stored idempotency key', async () => {
    const r = await call([{ ...base, idempotencyKey: KEY }]);
    expect(r.created).toBe(1);
    expect(trades()[0]).toMatchObject({ idempotencyKey: `${KEY}-acc1`, ingestKeys: [KEY] });
    expect(fake.ledger('u1', KEY)).toMatchObject({ state: 'active', channel: 'file', tradeId: trades()[0].tradeId });
  });

  it('two concurrent saves of the same key create one trade', async () => {
    const [a, b] = await Promise.all([call([{ ...base, idempotencyKey: KEY }]), call([{ ...base, idempotencyKey: KEY }])]);
    expect(a.created + b.created).toBe(1);
    expect(trades()).toHaveLength(1);
    expect([...a.skipped, ...b.skipped]).toEqual([expect.objectContaining({ reason: 'idempotent_duplicate', accountId: 'acc1' })]);
  });

  it('writes fill keys and merged keys, and a trade whose fill key exists is skipped', async () => {
    await call([{ ...base, idempotencyKey: KEY, fillKeys: ['fill|acc1|zerodha|2026-12-01|F1'], mergedFrom: ['imp|acc1|mt5|mt5:2'] }]);
    expect(trades()[0].ingestKeys).toEqual([KEY, 'fill|acc1|zerodha|2026-12-01|F1', 'imp|acc1|mt5|mt5:2']);
    const r = await call([{ ...base, idempotencyKey: 'imp|acc1|mt5|mt5:2' }]);
    expect(r).toMatchObject({ created: 0, skipped: [{ reason: 'idempotent_duplicate' }] });
  });

  it('a key deleted earlier is skipped with deleted_earlier, and restoreDeleted brings it back as a new trade', async () => {
    await call([{ ...base, idempotencyKey: KEY }]);
    const oldId = trades()[0].tradeId;
    process.env.INGEST_BACKFILL_DONE = 'true';
    await setKeysState('u1', [KEY], 'deleted', oldId);
    const skipped = await call([{ ...base, idempotencyKey: KEY }]);
    expect(skipped).toMatchObject({ created: 0, skipped: [{ index: 0, reason: 'deleted_earlier', tradeId: oldId }] });

    const restored = await call([{ ...base, idempotencyKey: KEY, restoreDeleted: true }]);
    expect(restored.created).toBe(1);
    const newId = restored.items[0].tradeId;
    expect(newId).not.toBe(oldId);
    expect(fake.ledger('u1', KEY)).toMatchObject({ tradeId: newId, state: 'active' });
  });

  it('before the backfill an old trade without a ledger item still counts; after it the index is not read', async () => {
    fake.put(TABLES.TRADES_TABLE, { userId: 'u1', tradeId: 'legacy', idempotencyKey: `${KEY}-acc1` });
    const before = await call([{ ...base, idempotencyKey: KEY }]);
    expect(before).toMatchObject({ created: 0, skipped: [{ tradeId: 'legacy', reason: 'idempotent_duplicate' }] });

    process.env.INGEST_BACKFILL_DONE = 'true';
    fake.calls.length = 0;
    const after = await call([{ ...base, idempotencyKey: KEY }]);
    expect(after.created).toBe(1);
    expect(fake.calls.some((c) => c.cmd === 'QueryCommand')).toBe(false);
  });

  it('items without a key are written as before', async () => {
    const r = await call([{ ...base }, { ...base, symbol: 'GBPUSD' }]);
    expect(r.created).toBe(2);
    expect(fake.all(TABLES.INGEST_TABLE)).toHaveLength(0);
    expect(fake.calls.some((c) => c.cmd === 'TransactWriteCommand')).toBe(false);
  });
});
