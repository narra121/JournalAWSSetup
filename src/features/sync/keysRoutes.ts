import { Hono } from 'hono';
import type { AppEnv } from '../../app/types';
import { fail, ok, readJson } from '../http';
import { createKey, listActiveKeys, MAX_ACTIVE_KEYS, revokeKey } from './keys';

/** CONTRACT §2 */
export function keysApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get('/keys', async (c) => ok(c, { keys: await listActiveKeys(c.get('userId')) }));

  app.post('/keys', async (c) => {
    const body = await readJson(c);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name.length < 1 || name.length > 60) return fail(c, 400, 'VALIDATION_ERROR', 'Give the key a name of 1 to 60 characters.');
    const created = await createKey(c.get('userId'), name);
    if (!created) return fail(c, 409, 'KEY_LIMIT', `You can have up to ${MAX_ACTIVE_KEYS} active API keys. Revoke one first.`);
    return ok(c, created, 201);
  });

  app.delete('/keys/:keyId', async (c) => {
    if (!(await revokeKey(c.get('userId'), c.req.param('keyId')))) return fail(c, 404, 'NOT_FOUND', "We couldn't find that API key.");
    return ok(c, { revoked: true });
  });

  return app;
}
