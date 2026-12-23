import { randomBytes } from 'node:crypto';
import { PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { API_KEY_PREFIX, hashApiKey } from '../../app/auth/apiKey';
import { ddb } from '../../shared/dynamo';

export const MAX_ACTIVE_KEYS = 10;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** `bytes` as a base62 number, left-padded so the length depends only on the byte count. */
export function base62(bytes: Buffer, width: number): string {
  let n = BigInt(`0x${bytes.toString('hex')}`);
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(width, '0');
}

export interface ApiKeyView {
  keyId: string;
  name: string;
  last4: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const view = (it: Record<string, any>): ApiKeyView => ({ keyId: it.keyId, name: it.name, last4: it.last4, createdAt: it.createdAt, lastUsedAt: it.lastUsedAt ?? null });
const table = () => process.env.API_KEYS_TABLE!;

async function userKeys(userId: string): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: table(),
        IndexName: 'user-keys-gsi',
        KeyConditionExpression: 'userId = :u',
        ExpressionAttributeValues: { ':u': userId },
        ScanIndexForward: false,
        ExclusiveStartKey: startKey,
      }),
    );
    out.push(...(r.Items ?? []));
    startKey = r.LastEvaluatedKey;
  } while (startKey);
  return out;
}

export async function listActiveKeys(userId: string): Promise<ApiKeyView[]> {
  return (await userKeys(userId)).filter((k) => !k.revokedAt).map(view);
}

/** Null when the user already has MAX_ACTIVE_KEYS active keys. The secret is returned here and never stored. */
export async function createKey(userId: string, name: string): Promise<{ key: ApiKeyView; secret: string } | null> {
  if ((await userKeys(userId)).filter((k) => !k.revokedAt).length >= MAX_ACTIVE_KEYS) return null;
  const secret = API_KEY_PREFIX + base62(randomBytes(32), 43);
  const item = {
    keyHash: hashApiKey(secret),
    keyId: `k_${base62(randomBytes(8), 12)}`,
    userId,
    name,
    last4: secret.slice(-4),
    scopes: ['ingest'],
    createdAt: new Date().toISOString(),
  };
  await ddb.send(new PutCommand({ TableName: table(), Item: item }));
  return { key: view(item), secret };
}

export async function revokeKey(userId: string, keyId: string): Promise<boolean> {
  const hit = (await userKeys(userId)).find((k) => k.keyId === keyId && !k.revokedAt);
  if (!hit) return false;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: { keyHash: hit.keyHash },
        UpdateExpression: 'SET revokedAt = :now',
        ConditionExpression: 'attribute_not_exists(revokedAt)',
        ExpressionAttributeValues: { ':now': new Date().toISOString() },
      }),
    );
  } catch (err: any) {
    if (err?.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
  return true;
}
