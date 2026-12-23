import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { Hono } from 'hono';
import type { AppEnv } from '../../app/types';
import { ddb } from '../../shared/dynamo';
import { fail, ok, readJson } from '../http';
import { bindingRequestProblem, isDate, notFound, resolveBinding, sourceConflict } from './binding';
import { getConnection, listConnections, toConnectionView, updateConnection } from './connections';
import { discardHeld, getHeld, keepHeld, listHeld, toHeldView } from './held';
import { keysApp } from './keysRoutes';
import { pullApp, type PullRouteOptions } from './pull/pullRoutes';
import { patchConnection } from './pull/store';

export { syncBrokerAccountOf } from './binding';

/** CONTRACT §2, §5, §6 */
export function syncApp({ now = () => new Date(), pull = {} }: { now?: () => Date; pull?: Omit<PullRouteOptions, 'now'> } = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.route('/', keysApp());
  app.route('/pulls', pullApp({ now, ...pull }));

  app.get('/connections', async (c) => {
    const userId = c.get('userId');
    const [connections, held] = await Promise.all([listConnections(userId), listHeld(userId)]);
    return ok(c, { connections: connections.map(toConnectionView), heldCount: held.length });
  });

  app.post('/connections/:ref/bind', async (c) => {
    const userId = c.get('userId');
    const body = await readJson(c);
    const problem = bindingRequestProblem(body);
    if (problem) return fail(c, 400, 'VALIDATION_ERROR', problem);

    const conn = await getConnection(userId, c.req.param('ref'));
    if (!conn) return notFound(c, 'connection');
    if (conn.route === 'pull') return fail(c, 409, 'PULL_CONNECTION', 'This connection syncs with a broker token. Connect it again with a token to change its account.');
    const taken = await sourceConflict(c, userId, conn, true);
    if (taken) return taken;
    const binding = await resolveBinding(c, userId, conn, body!, now());
    if ('response' in binding) return binding.response;
    const updated = await updateConnection(userId, conn.connectionRef, { status: 'bound', accountId: binding.accountId, accountName: binding.accountName, backfillFrom: binding.backfillFrom });
    return ok(c, { connection: toConnectionView(updated) });
  });

  const setStatus = (path: 'ignore' | 'disconnect', status: 'ignored' | 'disconnected') =>
    app.post(`/connections/:ref/${path}`, async (c) => {
      const userId = c.get('userId');
      const conn = await getConnection(userId, c.req.param('ref'));
      if (!conn) return notFound(c, 'connection');
      if (conn.route === 'pull') {
        await patchConnection(userId, conn.connectionRef, { status, backfillFrom: null, needsToken: false }, ['cred', 'pullShard', 'nextPollAt']);
        return ok(c, { connection: toConnectionView((await getConnection(userId, conn.connectionRef))!) });
      }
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
    const updated = await updateConnection(userId, conn.connectionRef, {
      backfillFrom: `${body!.fromDate}T00:00:00Z`,
      ...(conn.route === 'pull' && !conn.needsToken ? { pullShard: 'pull', nextPollAt: now().toISOString() } : {}),
    });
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

  return app;
}
