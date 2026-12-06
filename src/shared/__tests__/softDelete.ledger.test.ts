import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from '../../features/sync/__tests__/fakeDdb';

const fake = await vi.hoisted(async () => (await import('../../features/sync/__tests__/fakeDdb')).createFakeDdb());
vi.mock('../dynamo', () => ({ ddb: fake.ddb }));

import { restoreTrade, softDeleteTrade } from '../softDelete';

const U = 'u1';
const KEY = 'imp|acc1|mt5|mt5:1';
const ledgerItem = (key: string, tradeId: string, state = 'active') => ({ userId: U, key, tradeId, state, channel: 'file', firstSeenAt: 't' });
const put = (t: object) => fake.put(TABLES.TRADES_TABLE, { userId: U, accountId: 'acc1', ...t });
const stored = (id: string) => fake.get(TABLES.TRADES_TABLE, { userId: U, tradeId: id })!;

beforeEach(() => fake.reset());

describe('soft delete and the ledger', () => {
  it('delete flips the trade\'s ledger keys to deleted and restore flips them back', async () => {
    put({ tradeId: 't1', idempotencyKey: `${KEY}-acc1`, ingestKeys: [KEY, 'fill|acc1|zerodha|2026-12-01|F1'] });
    fake.put(TABLES.INGEST_TABLE, ledgerItem(KEY, 't1'));
    fake.put(TABLES.INGEST_TABLE, ledgerItem('fill|acc1|zerodha|2026-12-01|F1', 't1'));

    await softDeleteTrade(U, 't1');
    expect(fake.ledger(U, KEY)!.state).toBe('deleted');
    expect(fake.ledger(U, 'fill|acc1|zerodha|2026-12-01|F1')!.state).toBe('deleted');
    expect(stored('t1').deletedIdempotencyKey).toBe(`${KEY}-acc1`);

    expect(await restoreTrade(U, 't1')).toBe(true);
    expect(fake.ledger(U, KEY)!.state).toBe('active');
    expect(stored('t1').idempotencyKey).toBe(`${KEY}-acc1`);
  });

  it('a trade saved before the ledger leaves a tombstone built from its idempotency key', async () => {
    put({ tradeId: 'old', idempotencyKey: `${KEY}-acc1` });
    await softDeleteTrade(U, 'old');
    expect(fake.ledger(U, KEY)).toMatchObject({ state: 'deleted', tradeId: 'old' });
  });

  it('a trade without any import key touches no ledger item', async () => {
    put({ tradeId: 'manual' });
    await softDeleteTrade(U, 'manual');
    expect(fake.all(TABLES.INGEST_TABLE)).toHaveLength(0);
  });

  it('restore refuses a trade whose key a newer live trade now owns', async () => {
    put({ tradeId: 'old', deletedAt: 'x', deletedIdempotencyKey: `${KEY}-acc1`, ingestKeys: [KEY] });
    fake.put(TABLES.INGEST_TABLE, ledgerItem(KEY, 'new'));
    expect(await restoreTrade(U, 'old')).toBe(false);
    expect(stored('old').deletedAt).toBe('x');
    expect(fake.ledger(U, KEY)).toMatchObject({ tradeId: 'new', state: 'active' });
  });

  it('delete does not flip a key a newer trade took over', async () => {
    put({ tradeId: 'old', idempotencyKey: `${KEY}-acc1`, ingestKeys: [KEY] });
    fake.put(TABLES.INGEST_TABLE, ledgerItem(KEY, 'new'));
    await softDeleteTrade(U, 'old');
    expect(fake.ledger(U, KEY)!.state).toBe('active');
  });
});
