import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CancelError, TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

import { fillKey, keyStates, saveKeyed, setKeysState } from '../ledger';

const U = 'u1';
const trade = (id: string, extra: object = {}) => ({ userId: U, tradeId: id, symbol: 'EURUSD', ...extra });
const KEY = 'imp|acc1|mt5|mt5:100';

beforeEach(() => fake.reset());

describe('saveKeyed', () => {
  it('writes the trade and its ledger item in one transaction', async () => {
    const res = await saveKeyed(U, trade('t1'), [KEY], 'addon');
    expect(res).toEqual({ status: 'created', tradeId: 't1' });
    expect(fake.ledger(U, KEY)).toMatchObject({ tradeId: 't1', state: 'active', channel: 'addon' });
    expect(fake.ledger(U, KEY)!.firstSeenAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(fake.get(TABLES.TRADES_TABLE, { userId: U, tradeId: 't1' })!.ingestKeys).toEqual([KEY]);
    expect(fake.calls.filter((c) => c.cmd === 'TransactWriteCommand')).toHaveLength(1);
  });

  it('a second save of the same key is a duplicate and writes no trade', async () => {
    await saveKeyed(U, trade('t1'), [KEY], 'file');
    const res = await saveKeyed(U, trade('t2'), [KEY], 'addon');
    expect(res).toEqual({ status: 'duplicate', tradeId: 't1', key: KEY });
    expect(fake.get(TABLES.TRADES_TABLE, { userId: U, tradeId: 't2' })).toBeUndefined();
  });

  it('a deleted key answers deleted_earlier', async () => {
    await saveKeyed(U, trade('t1'), [KEY], 'file');
    await setKeysState(U, [KEY], 'deleted', 't1');
    expect(await saveKeyed(U, trade('t2'), [KEY], 'addon')).toMatchObject({ status: 'deleted_earlier', tradeId: 't1' });
  });

  it('a discarded key answers deleted_earlier', async () => {
    await setKeysState(U, [KEY], 'discarded');
    expect(await saveKeyed(U, trade('t2'), [KEY], 'addon')).toMatchObject({ status: 'deleted_earlier' });
  });

  it('one conflicting fill key stops the whole trade', async () => {
    await saveKeyed(U, trade('t1'), ['fill|a|zerodha|2026-12-01|F2'], 'file');
    const res = await saveKeyed(U, trade('t2'), ['imp|a|x|1', 'fill|a|zerodha|2026-12-01|F1', 'fill|a|zerodha|2026-12-01|F2'], 'addon');
    expect(res.status).toBe('duplicate');
    expect(fake.ledger(U, 'imp|a|x|1')).toBeUndefined();
    expect(fake.get(TABLES.TRADES_TABLE, { userId: U, tradeId: 't2' })).toBeUndefined();
  });

  it('retries a transaction conflict from a racing writer and then reports the winner', async () => {
    fake.hooks.failTransactWith = [[{ Code: 'TransactionConflict' }, { Code: 'None' }]];
    fake.hooks.beforeTransact = () => {
      fake.hooks.beforeTransact = undefined;
      fake.put(TABLES.INGEST_TABLE, { userId: U, key: KEY, tradeId: 'winner', state: 'active', channel: 'file', firstSeenAt: 'x' });
    };
    // first attempt is cancelled by the race, the retry sees the winner's key
    const res = await saveKeyed(U, trade('t2'), [KEY], 'addon');
    expect(res).toMatchObject({ status: 'duplicate', tradeId: 'winner' });
  });

  it('two racing saves of one key create exactly one trade', async () => {
    const [a, b] = await Promise.all([saveKeyed(U, trade('ta'), [KEY], 'addon'), saveKeyed(U, trade('tb'), [KEY], 'file')]);
    expect([a.status, b.status].sort()).toEqual(['created', 'duplicate']);
    expect(fake.all(TABLES.TRADES_TABLE)).toHaveLength(1);
  });

  it('rethrows a cancellation that is not about a ledger key', async () => {
    fake.hooks.failTransactWith = [[{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }]];
    await expect(saveKeyed(U, trade('t1'), [KEY], 'addon')).rejects.toBeInstanceOf(CancelError);
  });

  it('restoreDeleted takes over a deleted key with the new trade and still refuses an active one', async () => {
    await saveKeyed(U, trade('t1'), [KEY], 'file');
    expect(await saveKeyed(U, trade('t2'), [KEY], 'file', { restoreDeleted: true })).toMatchObject({ status: 'duplicate', tradeId: 't1' });
    await setKeysState(U, [KEY], 'deleted', 't1');
    expect(await saveKeyed(U, trade('t3'), [KEY], 'file', { restoreDeleted: true })).toEqual({ status: 'created', tradeId: 't3' });
    expect(fake.ledger(U, KEY)).toMatchObject({ tradeId: 't3', state: 'active' });
  });

  it('skipExisting writes only the missing keys', async () => {
    await saveKeyed(U, trade('t1'), ['k1'], 'file');
    const res = await saveKeyed(U, trade('t2'), ['k1', 'k2'], 'addon', { skipExisting: true });
    expect(res).toEqual({ status: 'created', tradeId: 't2' });
    expect(fake.ledger(U, 'k1')!.tradeId).toBe('t1');
    expect(fake.ledger(U, 'k2')!.tradeId).toBe('t2');
    expect(fake.get(TABLES.TRADES_TABLE, { userId: U, tradeId: 't2' })!.ingestKeys).toEqual(['k2']);
  });

  it('over 99 keys: 99 go in the transaction with the trade, the rest by batch write', async () => {
    const keys = Array.from({ length: 130 }, (_, i) => `fill|a|zerodha|2026-12-01|F${i}`);
    const res = await saveKeyed(U, trade('t1'), keys, 'addon');
    expect(res.status).toBe('created');
    const tx = fake.calls.find((c) => c.cmd === 'TransactWriteCommand')!.input.TransactItems;
    expect(tx).toHaveLength(100);
    expect(fake.all(TABLES.INGEST_TABLE)).toHaveLength(130);
    expect(fake.get(TABLES.TRADES_TABLE, { userId: U, tradeId: 't1' })!.ingestKeys).toHaveLength(130);
  });
});

describe('keyStates / setKeysState', () => {
  it('reads many keys, ignoring rows that are not ledger keys', async () => {
    await saveKeyed(U, trade('t1'), ['a', 'b'], 'file');
    fake.put(TABLES.INGEST_TABLE, { userId: U, key: 'HELD#x', reason: 'orphan' });
    const m = await keyStates(U, ['a', 'b', 'c', 'HELD#x']);
    expect([...m.keys()].sort()).toEqual(['a', 'b']);
    expect(m.get('a')).toEqual({ state: 'active', tradeId: 't1' });
  });

  it('reads more than 100 keys', async () => {
    const keys = Array.from({ length: 230 }, (_, i) => `k${i}`);
    await Promise.all(keys.map((k) => saveKeyed(U, trade(`t${k}`), [k], 'file')));
    expect((await keyStates(U, keys)).size).toBe(230);
  });

  it('only the owning trade can flip a key; a legacy key with no item is created', async () => {
    await saveKeyed(U, trade('t2'), [KEY], 'file');
    await setKeysState(U, [KEY], 'deleted', 'old-trade');
    expect(fake.ledger(U, KEY)!.state).toBe('active');
    await setKeysState(U, ['imp|legacy'], 'deleted', 'tx');
    expect(fake.ledger(U, 'imp|legacy')).toMatchObject({ state: 'deleted', tradeId: 'tx', channel: 'file' });
  });

  it('a discard without a trade never overwrites an active key', async () => {
    await saveKeyed(U, trade('t1'), [KEY], 'file');
    await setKeysState(U, [KEY], 'discarded');
    expect(fake.ledger(U, KEY)!.state).toBe('active');
  });
});

describe('fillKey', () => {
  it('follows CONTRACT §1', () => {
    expect(fillKey('acc1', 'zerodha', '2026-12-01', 'F9')).toBe('fill|acc1|zerodha|2026-12-01|F9');
  });
});
