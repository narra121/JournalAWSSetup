import { createHash } from 'node:crypto';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { MiddlewareHandler } from 'hono';
import { checkRateLimit } from '../../handlers/auth-rate-limit-wrapper/rateLimit';
import { defaultsFor, errorBody } from '../../shared/apiError';
import { ddb } from '../../shared/dynamo';
import type { AppEnv } from '../types';

export const API_KEY_PREFIX = 'tq_live_';
/** CONTRACT §3 */
export const API_KEY_RATE_LIMIT = 60;
export const API_KEY_WINDOW_SECONDS = 60;
export const LAST_USED_INTERVAL_MS = 5 * 60_000;

const SHAPE = /^tq_live_[0-9A-Za-z]{20,64}$/;

export const hashApiKey = (secret: string): string => createHash('sha256').update(secret).digest('hex');

/** The pasted key from `Authorization: Bearer …` or `X-Api-Key`, trimmed; undefined when absent or not shaped like a key (a Cognito token never is). */
export function extractApiKey(authorization: string | undefined, xApiKey: string | undefined): string | undefined {
  const candidate = (xApiKey ?? authorization?.replace(/^\s*Bearer\s+/i, '') ?? '').trim();
  return SHAPE.test(candidate) ? candidate : undefined;
}

export interface ApiKeyRecord {
  keyHash: string;
  keyId: string;
  userId: string;
  scopes: string[];
  lastUsedAt?: string;
  revokedAt?: string;
}

export async function lookupApiKey(secret: string): Promise<ApiKeyRecord | undefined> {
  const r = await ddb.send(new GetCommand({ TableName: process.env.API_KEYS_TABLE!, Key: { keyHash: hashApiKey(secret) } }));
  return r.Item as ApiKeyRecord | undefined;
}

const invalid = (c: Parameters<MiddlewareHandler<AppEnv>>[0]) =>
  c.json(errorBody('INVALID_API_KEY', 'API key rejected. Paste a key from Settings, Connections.'), 401, { 'www-authenticate': 'Bearer' });

/** Writes `lastUsedAt` when the stored value is older than the interval; a failure never fails the request. */
async function touch(key: ApiKeyRecord, now: Date): Promise<void> {
  if (key.lastUsedAt && now.getTime() - Date.parse(key.lastUsedAt) < LAST_USED_INTERVAL_MS) return;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: process.env.API_KEYS_TABLE!,
        Key: { keyHash: key.keyHash },
        UpdateExpression: 'SET lastUsedAt = :now',
        ConditionExpression: 'attribute_not_exists(lastUsedAt) OR lastUsedAt < :cutoff',
        ExpressionAttributeValues: { ':now': now.toISOString(), ':cutoff': new Date(now.getTime() - LAST_USED_INTERVAL_MS).toISOString() },
      }),
    );
  } catch (err: any) {
    if (err?.name !== 'ConditionalCheckFailedException') console.warn(JSON.stringify({ msg: 'api_key_touch_failed', error: err?.message }));
  }
}

/** Sets `userId` and `apiKeyId` from a valid, unrevoked key that carries `scope`; everything else is 401 INVALID_API_KEY. */
export function requireApiKey(scope: 'ingest', now: () => Date = () => new Date()): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const secret = extractApiKey(c.req.header('authorization'), c.req.header('x-api-key'));
    const key = secret ? await lookupApiKey(secret) : undefined;
    if (!key || key.revokedAt || !key.scopes?.includes(scope)) return invalid(c);
    c.set('userId', key.userId);
    c.set('apiKeyId', key.keyId);
    await touch(key, now());
    await next();
  };
}

/** 60 requests a minute per key (RateLimit table `apikey:<keyId>`); a failing table lets the request through. Needs `requireApiKey` first. */
export function apiKeyRateLimit(check: typeof checkRateLimit = checkRateLimit): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!process.env.RATE_LIMIT_TABLE) return next();
    const rl = await check({ key: `apikey:${c.get('apiKeyId')}`, limit: API_KEY_RATE_LIMIT, windowSeconds: API_KEY_WINDOW_SECONDS }).catch((err: Error) => {
      console.warn(JSON.stringify({ msg: 'api_key_rate_limit_unavailable', error: err?.message }));
      return { allowed: true, retryAfter: undefined };
    });
    if (!rl.allowed) return c.json(errorBody('RATE_LIMITED', defaultsFor(429).message, { retryAfter: rl.retryAfter }), 429);
    return next();
  };
}
