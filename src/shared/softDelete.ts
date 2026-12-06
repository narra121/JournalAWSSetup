import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ingestKeysOf } from '../features/trades-repo';
import { keyStates, setKeysState } from '../features/sync/ledger';
import { ddb } from './dynamo';

/** A deleted trade stays restorable for this long; the table's TTL attribute removes it afterwards. */
export const SOFT_DELETE_DAYS = 30;

export const isDeleted = (item: { deletedAt?: unknown } | null | undefined): boolean => !!item?.deletedAt;

const table = () => process.env.TRADES_TABLE!;

/**
 * Marks a trade deleted (kept for SOFT_DELETE_DAYS). The idempotency key moves to `deletedIdempotencyKey`, so
 * which the backfill and the pre-backfill duplicate check read; the trade's ledger keys become `deleted`, so a re-import or a
 * sync re-send answers "deleted earlier" instead of bringing it back.
 * Returns the trade as it was, or null when it does not exist (or is already deleted).
 */
export async function softDeleteTrade(userId: string, tradeId: string, now: Date = new Date()): Promise<Record<string, any> | null> {
  const current = (await ddb.send(new GetCommand({ TableName: table(), Key: { userId, tradeId } }))).Item;
  if (!current || isDeleted(current)) return null;

  // Ledger first: a failure after it leaves a live trade with a deleted key, which only blocks a re-import.
  const keys = ingestKeysOf(current);
  if (keys.length) await setKeysState(userId, keys, 'deleted', tradeId);

  const names: Record<string, string> = { '#ttl': 'ttl', '#deletedAt': 'deletedAt' };
  const values: Record<string, any> = {
    ':now': now.toISOString(),
    ':ttl': Math.floor(now.getTime() / 1000) + SOFT_DELETE_DAYS * 86400,
  };
  let update = 'SET #deletedAt = :now, #ttl = :ttl';
  if (current.idempotencyKey) {
    names['#idem'] = 'idempotencyKey';
    names['#delIdem'] = 'deletedIdempotencyKey';
    values[':idem'] = current.idempotencyKey;
    update += ', #delIdem = :idem REMOVE #idem';
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: { userId, tradeId },
        ConditionExpression: 'attribute_exists(tradeId) AND attribute_not_exists(#deletedAt)',
        UpdateExpression: update,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err: any) {
    if (err.name === 'ConditionalCheckFailedException') return null;
    throw err;
  }
  return current;
}

/** Brings a soft-deleted trade back. Returns false when there is nothing to restore. */
export async function restoreTrade(userId: string, tradeId: string): Promise<boolean> {
  const current = (await ddb.send(new GetCommand({ TableName: table(), Key: { userId, tradeId } }))).Item;
  if (!current || !isDeleted(current)) return false;

  // A key a newer live trade now owns (a re-import after the delete) cannot belong to two live trades.
  const keys = ingestKeysOf(current);
  if (keys.length) {
    const states = await keyStates(userId, keys);
    if ([...states.values()].some((s) => s.state === 'active' && s.tradeId !== tradeId)) return false;
  }

  const names: Record<string, string> = { '#deletedAt': 'deletedAt', '#ttl': 'ttl', '#updatedAt': 'updatedAt' };
  const values: Record<string, any> = { ':now': new Date().toISOString() };
  let update = 'SET #updatedAt = :now REMOVE #deletedAt, #ttl';
  if (current.deletedIdempotencyKey) {
    names['#idem'] = 'idempotencyKey';
    names['#delIdem'] = 'deletedIdempotencyKey';
    values[':idem'] = current.deletedIdempotencyKey;
    update = 'SET #updatedAt = :now, #idem = :idem REMOVE #deletedAt, #ttl, #delIdem';
  }
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: { userId, tradeId },
        ConditionExpression: 'attribute_exists(#deletedAt)',
        UpdateExpression: update,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err: any) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
  if (keys.length) await setKeysState(userId, keys, 'active', tradeId);
  return true;
}
