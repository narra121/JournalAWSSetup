import { Hono } from 'hono';
import type { AppEnv } from '../../app/types';
import { planRequired } from '../../app/billing/responses';
import { fail, ok } from '../http';
import { addCounters, getConnection, recordHeartbeat, type Connection, type Counters } from './connections';
import { CLOSED_PLATFORMS, connectionRefOf, PLATFORMS, type Platform } from './ingest';
import { processClosed } from './ingestClosed';
import { processFills } from './ingestFills';

/** CONTRACT §4 */
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_ITEMS = 100;
const MIN_INTERVAL_SEC = 60;

const str = (v: unknown, max: number): string | undefined => {
  const s = typeof v === 'number' ? String(v) : v;
  return typeof s === 'string' && s.trim() && s.length <= max ? s.trim() : undefined;
};

const parseBody = (text: string): Record<string, any> | null => {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

const pendingError = {
  pending: ['CONNECTION_PENDING', 'Open TradeQut, Settings, Connections to connect this account.'],
  ignored: ['CONNECTION_IGNORED', 'This account is ignored in TradeQut Settings, Connections.'],
  disconnected: ['CONNECTION_DISCONNECTED', 'This account is disconnected in TradeQut Settings, Connections.'],
} as const;

export interface IngestOptions {
  now?: () => Date;
}

export function ingestApp({ now = () => new Date() }: IngestOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post('/heartbeat', async (c) => {
    const body = parseBody(await c.req.text());
    const platform = body?.platform as Platform;
    const brokerServer = str(body?.brokerServer, 100);
    const brokerAccount = str(body?.brokerAccount, 64);
    const addonVersion = str(body?.addonVersion, 20);
    if (!body || !PLATFORMS.includes(platform) || !brokerServer || !brokerAccount || !addonVersion) {
      return fail(c, 400, 'VALIDATION_ERROR', 'platform, addonVersion, brokerServer (1-100 characters) and brokerAccount (1-64 characters) are required.');
    }
    const offset = typeof body.serverUtcOffsetMin === 'number' && Number.isFinite(body.serverUtcOffsetMin) ? body.serverUtcOffsetMin : undefined;
    const conn = await recordHeartbeat(c.get('userId'), {
      platform, addonVersion, brokerServer, brokerAccount, brokerName: str(body.brokerName, 100), accountCurrency: str(body.accountCurrency, 8), serverUtcOffsetMin: offset,
    });
    const planOk = c.get('entitlements').features.auto_sync;
    return ok(c, {
      connectionRef: conn.connectionRef,
      connectionStatus: planOk ? conn.status : 'plan_required',
      accountName: conn.accountName ?? null,
      backfillFrom: conn.status === 'bound' ? conn.backfillFrom ?? null : null,
      minIntervalSec: MIN_INTERVAL_SEC,
      serverTime: now().toISOString(),
    });
  });

  app.post('/trades', async (c) => {
    const text = await c.req.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) return fail(c, 413, 'PAYLOAD_TOO_LARGE', 'That request is larger than 256 KB. Send fewer items per request.');
    const body = parseBody(text);
    const platform = body?.platform as Platform;
    const brokerServer = str(body?.brokerServer, 100);
    const brokerAccount = str(body?.brokerAccount, 64);
    if (!body || !PLATFORMS.includes(platform) || !brokerServer || !brokerAccount || !Array.isArray(body.items)) {
      return fail(c, 400, 'VALIDATION_ERROR', 'platform, brokerServer, brokerAccount and items are required.');
    }
    if (body.items.length > MAX_ITEMS) return fail(c, 400, 'VALIDATION_ERROR', `Send at most ${MAX_ITEMS} items per request.`);
    if (body.items.length === 0 && body.backfillComplete !== true) return fail(c, 400, 'VALIDATION_ERROR', 'items is empty. An empty list is only allowed with backfillComplete true.');
    if (body.items.some((it: unknown) => !it || typeof it !== 'object' || Array.isArray(it))) return fail(c, 400, 'VALIDATION_ERROR', 'Every item must be an object.');

    const entitlements = c.get('entitlements');
    if (!entitlements.features.auto_sync) return planRequired(c, 'auto_sync', entitlements);

    const userId = c.get('userId');
    const conn = (await getConnection(userId, connectionRefOf(platform, brokerServer, brokerAccount))) ?? (await recordHeartbeat(userId, { platform, addonVersion: 'unknown', brokerServer, brokerAccount }));
    if (conn.status !== 'bound' || !conn.accountId) {
      const [code, message] = pendingError[conn.status === 'bound' ? 'pending' : conn.status];
      return fail(c, 409, code, message);
    }

    const bound = conn as Connection & { accountId: string };
    const results = CLOSED_PLATFORMS.includes(platform) ? await processClosed(userId, bound, body.items) : await processFills(userId, bound, body.items, now());

    const count = (...s: string[]) => results.filter((r) => s.includes(r.status)).length;
    const delta: Counters = { received: results.length, created: count('created'), duplicates: count('duplicate', 'deleted_earlier'), held: count('held', 'orphan'), rejected: count('rejected') };
    await addCounters(userId, conn.connectionRef, delta, { lastError: results.find((r) => r.status === 'rejected')?.error, clearBackfill: body.backfillComplete === true });
    return ok(c, { results, connectionStatus: 'bound' });
  });

  return app;
}
