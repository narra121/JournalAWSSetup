import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Hono } from 'hono';
import { v4 as uuid } from 'uuid';
import type { AppEnv } from '../../app/types';
import { normalizeCurrency } from '../../shared/currency';
import { ddb } from '../../shared/dynamo';
import { loadFullRecords } from '../../shared/tradeRecords';
import { fail, ok, readJson } from '../http';
import { getConnection, listConnections, toConnectionView, updateConnection, type Connection } from './connections';
import { discardHeld, getHeld, keepHeld, listHeld, toHeldView } from './held';
import { keysApp } from './keysRoutes';

const HISTORY = ['all', 'last_30_days', 'from_last_imported', 'from_date'] as const;
type History = (typeof HISTORY)[number];
const DAY = 86_400_000;
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

export const syncBrokerAccountOf = (c: Pick<Connection, 'brokerServer' | 'brokerAccount'>) => `${c.brokerServer.toLowerCase()}|${c.brokerAccount}`;

/** Newest open date among the account's keyed (imported) trades; the idempotency index holds live trades only. */
async function newestImportedOpenDate(userId: string, accountId: string): Promise<string | undefined> {
  const ids: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: process.env.TRADES_TABLE!,
        IndexName: 'user-idempotency-gsi',
        KeyConditionExpression: 'userId = :u AND begins_with(idempotencyKey, :p)',
        ExpressionAttributeValues: { ':u': userId, ':p': `imp|${accountId}|` },
        ExclusiveStartKey: startKey,
      }),
    );
    ids.push(...(r.Items ?? []));
    startKey = r.LastEvaluatedKey;
  } while (startKey);
  const full = await loadFullRecords(userId, ids);
  return [...full.values()].map((t) => String(t.openDate)).sort().at(-1);
}

async function backfillFromFor(userId: string, accountId: string, history: History, fromDate: string | undefined, now: Date): Promise<string> {
  if (history === 'all') return '1970-01-01T00:00:00Z';
  if (history === 'last_30_days') return new Date(now.getTime() - 30 * DAY).toISOString();
  if (history === 'from_date') return `${fromDate}T00:00:00Z`;
  return (await newestImportedOpenDate(userId, accountId)) ?? new Date(now.getTime() - 7 * DAY).toISOString();
}

const notFound = (c: Parameters<typeof fail>[0], what: string) => fail(c, 404, 'NOT_FOUND', `We couldn't find that ${what}.`);

/** CONTRACT §2, §5, §6 */
export function syncApp({ now = () => new Date() }: { now?: () => Date } = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.route('/', keysApp());

  app.get('/connections', async (c) => {
    const userId = c.get('userId');
    const [connections, held] = await Promise.all([listConnections(userId), listHeld(userId)]);
    return ok(c, { connections: connections.map(toConnectionView), heldCount: held.length });
  });

  app.post('/connections/:ref/bind', async (c) => {
    const userId = c.get('userId');
    const body = await readJson(c);
    const { accountId, newAccountName, history, fromDate } = body ?? {};
    const hasAccount = typeof accountId === 'string' && accountId.length > 0;
    const hasName = typeof newAccountName === 'string' && newAccountName.trim().length > 0 && newAccountName.length <= 100;
    if (hasAccount === hasName) return fail(c, 400, 'VALIDATION_ERROR', 'Send exactly one of accountId or newAccountName (up to 100 characters).');
    if (!HISTORY.includes(history as History)) return fail(c, 400, 'VALIDATION_ERROR', `history must be one of ${HISTORY.join(', ')}.`);
    if (history === 'from_date' && !isDate(fromDate)) return fail(c, 400, 'VALIDATION_ERROR', 'fromDate must be a date like 2026-12-01.');

    const conn = await getConnection(userId, c.req.param('ref'));
    if (!conn) return notFound(c, 'connection');
    const sync = syncBrokerAccountOf(conn);
    const table = process.env.ACCOUNTS_TABLE!;

    let targetId: string;
    let accountName: string;
    if (hasAccount) {
      const acct = (await ddb.send(new GetCommand({ TableName: table, Key: { userId, accountId } }))).Item;
      if (!acct) return notFound(c, 'account');
      if (acct.syncBrokerAccount && acct.syncBrokerAccount !== sync) {
        return fail(c, 409, 'BROKER_ACCOUNT_CONFLICT', `This account already syncs ${String(acct.syncBrokerAccount).replace('|', ' ')}. Pick another account or create a new one.`);
      }
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { userId, accountId },
          UpdateExpression: 'SET #sync = :sync, #updatedAt = :now',
          ConditionExpression: 'attribute_not_exists(#sync) OR #sync = :sync',
          ExpressionAttributeNames: { '#sync': 'syncBrokerAccount', '#updatedAt': 'updatedAt' },
          ExpressionAttributeValues: { ':sync': sync, ':now': now().toISOString() },
        }),
      ).catch((err) => {
        if (err?.name === 'ConditionalCheckFailedException') throw Object.assign(new Error('conflict'), { conflict: true });
        throw err;
      });
      targetId = accountId as string;
      accountName = acct.name;
    } else {
      targetId = uuid();
      accountName = (newAccountName as string).trim();
      const at = now().toISOString();
      await ddb.send(
        new PutCommand({
          TableName: table,
          Item: {
            userId, accountId: targetId, name: accountName, broker: conn.brokerName ?? conn.brokerServer, type: 'personal', status: 'active', balance: 0, initialBalance: 0,
            currency: normalizeCurrency(conn.accountCurrency ?? 'USD') ?? 'USD', notes: null, tradeCount: 0, syncBrokerAccount: sync, createdAt: at, updatedAt: at,
          },
        }),
      );
    }

    const backfillFrom = await backfillFromFor(userId, targetId, history as History, fromDate as string | undefined, now());
    const updated = await updateConnection(userId, conn.connectionRef, { status: 'bound', accountId: targetId, accountName, backfillFrom });
    return ok(c, { connection: toConnectionView(updated) });
  });

  const setStatus = (path: 'ignore' | 'disconnect', status: 'ignored' | 'disconnected') =>
    app.post(`/connections/:ref/${path}`, async (c) => {
      const userId = c.get('userId');
      const conn = await getConnection(userId, c.req.param('ref'));
      if (!conn) return notFound(c, 'connection');
      const updated = await updateConnection(userId, conn.connectionRef, { status, ...(status === 'disconnected' ? { backfillFrom: null } : {}) });
      return ok(c, { connection: toConnectionView(updated) });
    });
  setStatus('ignore', 'ignored');
  setStatus('disconnect', 'disconnected');

  app.post('/connections/:ref/backfill', async (c) => {
    const userId = c.get('userId');
    const body = await readJson(c);
    if (!isDate(body?.fromDate)) return fail(c, 400, 'VALIDATION_ERROR', 'fromDate must be a date like 2026-12-01.');
    const conn = await getConnection(userId, c.req.param('ref'));
    if (!conn) return notFound(c, 'connection');
    if (conn.status !== 'bound') return fail(c, 409, 'CONNECTION_NOT_BOUND', 'Connect this account before requesting a backfill.');
    const updated = await updateConnection(userId, conn.connectionRef, { backfillFrom: `${body!.fromDate}T00:00:00Z` });
    return ok(c, { connection: toConnectionView(updated) });
  });

  app.get('/held', async (c) => {
    const userId = c.get('userId');
    const rows = await listHeld(userId);
    const names = new Map<string, string | null>();
    for (const id of new Set(rows.map((r) => r.accountId))) {
      const acct = (await ddb.send(new GetCommand({ TableName: process.env.ACCOUNTS_TABLE!, Key: { userId, accountId: id } }))).Item;
      names.set(id, acct?.name ?? null);
    }
    return ok(c, { items: rows.map((r) => toHeldView(r, names.get(r.accountId) ?? null)) });
  });

  app.post('/held/:heldId/keep', async (c) => {
    const userId = c.get('userId');
    const row = await getHeld(userId, c.req.param('heldId'));
    if (!row) return notFound(c, 'item');
    const res = await keepHeld(userId, row);
    if ('error' in res) return fail(c, 409, res.error, 'This closing trade has no opening trade on record, so it cannot be kept. Import that day\'s file, then discard this entry.');
    return ok(c, res);
  });

  app.post('/held/:heldId/discard', async (c) => {
    const userId = c.get('userId');
    const row = await getHeld(userId, c.req.param('heldId'));
    if (!row) return notFound(c, 'item');
    await discardHeld(userId, row);
    return ok(c, { discarded: true });
  });

  app.onError((err, c) => ((err as any).conflict ? fail(c, 409, 'BROKER_ACCOUNT_CONFLICT', 'This account already syncs a different broker account. Pick another account or create a new one.') : Promise.reject(err)));
  return app;
}
