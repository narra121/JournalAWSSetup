import { BatchGetCommand, BatchWriteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../shared/dynamo';

/** The `Ingest-<stage>` table (CONTRACT §1): ledger keys, connections, held items and open fills share one (userId, key) space. */
export type LedgerState = 'active' | 'deleted' | 'discarded';
export type Channel = 'file' | 'addon' | 'pull' | 'email' | 'manual';

export type KeyedResult =
  | { status: 'created'; tradeId: string }
  | { status: 'duplicate' | 'deleted_earlier'; tradeId?: string; key: string };

export interface SaveOptions {
  /** A key in state deleted/discarded is taken over by the new trade (the user ticked a "Deleted earlier" row). */
  restoreDeleted?: boolean;
  /** Keys that already exist are left as they are and left out of the new trade's `ingestKeys` (keeping an overlapping held trade). */
  skipExisting?: boolean;
}

const table = () => process.env.INGEST_TABLE!;
const tradesTable = () => process.env.TRADES_TABLE!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** DynamoDB allows 100 items per transaction; the trade is one of them. */
const TX_KEYS = 99;
const TX_ATTEMPTS = 5;
const RETRYABLE = new Set(['TransactionConflict', 'ThrottlingError', 'ProvisionedThroughputExceeded']);

export const fillKey = (accountId: string, broker: string, tradeDay: string, fillId: string): string => `fill|${accountId}|${broker}|${tradeDay}|${fillId}`;

const isCancelled = (err: any): boolean => err?.name === 'TransactionCanceledException';
const isConditionFailed = (err: any): boolean => err?.name === 'ConditionalCheckFailedException';

export async function getItem(userId: string, key: string, consistent = true): Promise<Record<string, any> | undefined> {
  const r = await ddb.send(new GetCommand({ TableName: table(), Key: { userId, key }, ConsistentRead: consistent }));
  return r.Item;
}

export async function putItem(item: Record<string, any>): Promise<void> {
  await ddb.send(new PutCommand({ TableName: table(), Item: item }));
}

export async function deleteItems(userId: string, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 25) {
    await ddb.send(new BatchWriteCommand({ RequestItems: { [table()]: keys.slice(i, i + 25).map((key) => ({ DeleteRequest: { Key: { userId, key } } })) } }));
  }
}

/** Every item whose key starts with `prefix`. */
export async function queryPrefix(userId: string, prefix: string): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: table(),
        KeyConditionExpression: 'userId = :u AND begins_with(#k, :p)',
        ExpressionAttributeNames: { '#k': 'key' },
        ExpressionAttributeValues: { ':u': userId, ':p': prefix },
        ExclusiveStartKey: startKey,
      }),
    );
    out.push(...(r.Items ?? []));
    startKey = r.LastEvaluatedKey;
  } while (startKey);
  return out;
}

/** Items by key (strongly consistent, 100 per BatchGet, unprocessed keys retried); a missing key is absent from the map. */
export async function getItems(userId: string, keys: string[]): Promise<Map<string, Record<string, any>>> {
  const found = new Map<string, Record<string, any>>();
  const unique = [...new Set(keys)];
  for (let i = 0; i < unique.length; i += 100) {
    let pending: Record<string, any>[] = unique.slice(i, i + 100).map((key) => ({ userId, key }));
    for (let attempt = 0; pending.length && attempt < 5; attempt++) {
      if (attempt) await sleep(50 * 2 ** attempt);
      const r = await ddb.send(new BatchGetCommand({ RequestItems: { [table()]: { Keys: pending, ConsistentRead: true } } }));
      for (const it of r.Responses?.[table()] ?? []) found.set(it.key, it);
      pending = (r.UnprocessedKeys?.[table()]?.Keys as Record<string, any>[] | undefined) ?? [];
    }
    if (pending.length) throw new Error('Could not read all ledger keys');
  }
  return found;
}

const STATES = new Set<string>(['active', 'deleted', 'discarded']);

export async function keyStates(userId: string, keys: string[]): Promise<Map<string, { state: LedgerState; tradeId: string }>> {
  const out = new Map<string, { state: LedgerState; tradeId: string }>();
  for (const [k, it] of await getItems(userId, keys)) if (STATES.has(it.state)) out.set(k, { state: it.state, tradeId: it.tradeId });
  return out;
}

/**
 * Flips ledger keys. With a `tradeId` only keys that trade owns change (a key a newer trade took over stays), and a
 * key with no item yet (a trade saved before the ledger existed) is created. Without one, an active key is never touched.
 */
export async function setKeysState(userId: string, keys: string[], state: LedgerState, tradeId?: string, channel: Channel = 'file'): Promise<void> {
  const now = new Date().toISOString();
  const one = async (key: string) => {
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table(),
          Key: { userId, key },
          UpdateExpression: `SET #st = :s, channel = if_not_exists(channel, :ch), firstSeenAt = if_not_exists(firstSeenAt, :now)${tradeId ? ', tradeId = :t' : ''}`,
          ConditionExpression: tradeId ? 'attribute_not_exists(#k) OR tradeId = :t' : 'attribute_not_exists(#k) OR #st <> :active',
          ExpressionAttributeNames: { '#k': 'key', '#st': 'state' },
          ExpressionAttributeValues: { ':s': state, ':ch': channel, ':now': now, ...(tradeId ? { ':t': tradeId } : { ':active': 'active' }) },
        }),
      );
    } catch (err) {
      if (!isConditionFailed(err)) throw err;
    }
  };
  for (let i = 0; i < keys.length; i += 20) await Promise.all(keys.slice(i, i + 20).map(one));
}

async function conflictOf(userId: string, keys: string[], reasons: { Code?: string }[] | undefined): Promise<{ key: string; item?: Record<string, any> } | undefined> {
  const failed = reasons ? keys.filter((_, i) => reasons[i]?.Code === 'ConditionalCheckFailed') : keys;
  if (!failed.length) return undefined;
  const items = await getItems(userId, failed);
  const key = failed.find((k) => items.has(k));
  return key ? { key, item: items.get(key) } : undefined;
}

/**
 * Saves a trade and its ledger keys in one transaction (CONTRACT §1). A key that already exists stops the whole save:
 * `duplicate` for an active key, `deleted_earlier` for a deleted or discarded one. Keys past the 99th are written afterwards.
 */
export async function saveKeyed(userId: string, trade: Record<string, any>, keys: string[], channel: Channel, opts: SaveOptions = {}): Promise<KeyedResult> {
  let all = [...new Set(keys)];
  if (opts.skipExisting) {
    const existing = await getItems(userId, all);
    all = all.filter((k) => !existing.has(k));
  }
  const inTx = all.slice(0, TX_KEYS);
  const rest = all.slice(TX_KEYS);
  const tradeId = String(trade.tradeId);
  const firstSeenAt = new Date().toISOString();
  const ledgerItem = (key: string) => ({ userId, key, tradeId, state: 'active' as const, channel, firstSeenAt });

  const items = [
    ...inTx.map((key) => ({
      Put: {
        TableName: table(),
        Item: ledgerItem(key),
        ConditionExpression: opts.restoreDeleted ? 'attribute_not_exists(#k) OR #st <> :active' : 'attribute_not_exists(#k)',
        ExpressionAttributeNames: (opts.restoreDeleted ? { '#k': 'key', '#st': 'state' } : { '#k': 'key' }) as Record<string, string>,
        ...(opts.restoreDeleted ? { ExpressionAttributeValues: { ':active': 'active' } } : {}),
      },
    })),
    { Put: { TableName: tradesTable(), Item: { ...trade, ingestKeys: all }, ConditionExpression: 'attribute_not_exists(tradeId)' } },
  ];

  for (let attempt = 1; ; attempt++) {
    try {
      await ddb.send(new TransactWriteCommand({ TransactItems: items }));
      break;
    } catch (err: any) {
      if (!isCancelled(err)) throw err;
      const reasons: { Code?: string }[] | undefined = err.CancellationReasons;
      if (reasons?.some((r) => r.Code && RETRYABLE.has(r.Code)) && attempt < TX_ATTEMPTS) {
        await sleep(25 * attempt + Math.random() * 25);
        continue;
      }
      const hit = await conflictOf(userId, inTx, reasons?.slice(0, inTx.length));
      if (!hit) throw err;
      const state = hit.item?.state;
      return { status: state === 'active' ? 'duplicate' : 'deleted_earlier', tradeId: hit.item?.tradeId, key: hit.key };
    }
  }

  for (let i = 0; i < rest.length; i += 25) {
    await ddb.send(new BatchWriteCommand({ RequestItems: { [table()]: rest.slice(i, i + 25).map((key) => ({ PutRequest: { Item: ledgerItem(key) } })) } }));
  }
  return { status: 'created', tradeId };
}
