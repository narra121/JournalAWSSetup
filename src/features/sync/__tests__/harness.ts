// Shared setup of the ingest and sync route tests: the app with its auth chain, a user with an API key, and account rows.
import { vi } from 'vitest';
import type { Hono } from 'hono';
import type { AppEnv } from '../../../app/types';
import { TABLES } from './fakeDdb';

export async function loadHarness(fake: ReturnType<Awaited<typeof import('./fakeDdb')>['createFakeDdb']>, syncOptions: NonNullable<Parameters<Awaited<typeof import('../syncRoutes')>['syncApp']>[0]> = {}) {
  vi.stubEnv('USER_POOL_ID', 'us-east-1_test');
  vi.stubEnv('USER_POOL_CLIENT_ID', 'client');
  const { createApp } = await import('../../../app/app');
  const { setTokenVerifier } = await import('../../../app/auth/cognito');
  const { ingestApp } = await import('../ingestRoutes');
  const { syncApp } = await import('../syncRoutes');
  const { createKey } = await import('../keys');
  const app: Hono<AppEnv> = createApp({
    featureRoutes: [
      { basePath: '/sync', app: syncApp(syncOptions) },
      { basePath: '/ingest', app: ingestApp(), auth: 'apiKey' },
    ],
  });
  setTokenVerifier({ verify: async (t) => (t.startsWith('tq_live_') ? Promise.reject(new Error('bad')) : { sub: t, email: `${t}@x.y` }) });

  const secrets = new Map<string, string>();
  const secretOf = async (userId: string) => {
    if (!secrets.has(userId) || !fake.all(TABLES.API_KEYS_TABLE).some((k) => k.userId === userId)) secrets.set(userId, (await createKey(userId, 'test'))!.secret);
    return secrets.get(userId)!;
  };
  const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown, raw?: string) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json', ...headers }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    return { status: res.status, headers: res.headers, body: (await res.json().catch(() => null)) as any };
  };
  const addon = async (path: string, body: unknown, userId = 'u1', raw?: string, headers: Record<string, string> = {}) =>
    call('POST', `/v1/ingest${path}`, { 'x-api-key': await secretOf(userId), ...headers }, body, raw);
  const user = (method: string, path: string, body?: unknown, userId = 'u1') => call(method, `/v1/sync${path}`, { authorization: `Bearer ${userId}` }, body);
  const putAccount = (accountId: string, extra: object = {}, userId = 'u1') =>
    fake.put(TABLES.ACCOUNTS_TABLE, { userId, accountId, name: accountId, broker: 'b', type: 'personal', status: 'active', balance: 0, initialBalance: 0, currency: 'USD', tradeCount: 0, ...extra });
  return { app, addon, user, putAccount, secretOf };
}

export const HB = { platform: 'mt5', addonVersion: '1.0.0', brokerServer: 'ICMarketsSC-Live07', brokerAccount: '5012345', brokerName: 'Raw Trading Ltd', accountCurrency: 'USD', serverUtcOffsetMin: 120 };

export const closed = (n: number, extra: object = {}) => ({
  kind: 'closed', ref: String(n), positionId: String(n), symbol: 'EURUSD', side: 'BUY', volume: 0.1, contractSize: 100000, entryPrice: 1.0812, exitPrice: 1.085,
  openTime: '2026-12-01T09:00:00Z', closeTime: '2026-12-01T11:30:00Z', grossProfit: 38, commission: -0.7, swap: 0, fee: 0, stopLoss: null, takeProfit: null, ...extra,
});
