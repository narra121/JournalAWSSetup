import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../../app/types';
import { TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));
vi.stubEnv('USER_POOL_ID', 'us-east-1_test');
vi.stubEnv('USER_POOL_CLIENT_ID', 'client');

const { createApp } = await import('../../../app/app');
const { setTokenVerifier } = await import('../../../app/auth/cognito');
const { keysApp } = await import('../keysRoutes');
const { API_KEY_RATE_LIMIT } = await import('../../../app/auth/apiKey');

const stub = new Hono<AppEnv>();
stub.post('/heartbeat', (c) => c.json({ userId: c.get('userId'), apiKeyId: c.get('apiKeyId'), plan: c.get('entitlements').plan }));
const app = createApp({
  featureRoutes: [
    { basePath: '/sync', app: keysApp() },
    { basePath: '/ingest', app: stub, auth: 'apiKey' },
  ],
});
const as = (sub = 'u1') => ({ authorization: `Bearer ${sub}` });
const json = (h: Record<string, string> = {}) => ({ ...h, 'content-type': 'application/json' });
const generate = async (name = 'MT5 laptop', sub = 'u1') => {
  const res = await app.request('/v1/sync/keys', { method: 'POST', headers: json(as(sub)), body: JSON.stringify({ name }) });
  return { res, body: (await res.json()) as any };
};
const heartbeat = (headers: Record<string, string>) => app.request('/v1/ingest/heartbeat', { method: 'POST', headers, body: '{}' });

beforeEach(() => {
  fake.reset();
  setTokenVerifier({ verify: async (t) => (t.startsWith('eyJ') || t.startsWith('tq_live_') || t === 'bad' ? Promise.reject(new Error('bad')) : { sub: t, email: `${t}@x.y` }) });
});
afterEach(() => setTokenVerifier(undefined));

describe('API keys (signed in)', () => {
  it('generates a tq_live_ secret once and lists the key by last4 without the secret', async () => {
    const { res, body } = await generate();
    expect(res.status).toBe(201);
    expect(body.data.secret).toMatch(/^tq_live_[0-9A-Za-z]{43}$/);
    expect(body.data.key).toMatchObject({ name: 'MT5 laptop', last4: body.data.secret.slice(-4), lastUsedAt: null });
    expect(body.data.key.keyId).toMatch(/^k_[0-9A-Za-z]{12}$/);

    const list = (await (await app.request('/v1/sync/keys', { headers: as() })).json()) as any;
    expect(list.data.keys).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(body.data.secret);
    const stored = fake.all(TABLES.API_KEYS_TABLE)[0];
    expect(stored.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(body.data.secret);
    expect(stored).toMatchObject({ userId: 'u1', scopes: ['ingest'] });
  });

  it('validates the name', async () => {
    for (const name of ['', 'x'.repeat(61), undefined]) {
      const res = await app.request('/v1/sync/keys', { method: 'POST', headers: json(as()), body: JSON.stringify({ name }) });
      expect(res.status).toBe(400);
    }
  });

  it('refuses the 11th active key with 409 KEY_LIMIT and counts only active keys', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await generate(`k${i}`)).body.data.key.keyId);
    const eleventh = await generate('one more');
    expect(eleventh.res.status).toBe(409);
    expect(eleventh.body.errorCode).toBe('KEY_LIMIT');
    await app.request(`/v1/sync/keys/${ids[0]}`, { method: 'DELETE', headers: as() });
    expect((await generate('after revoke')).res.status).toBe(201);
  });

  it('revoke returns 404 for an unknown or another user\'s key and drops the key from the list', async () => {
    const { body } = await generate();
    expect((await app.request(`/v1/sync/keys/${body.data.key.keyId}`, { method: 'DELETE', headers: as('u2') })).status).toBe(404);
    const res = await app.request(`/v1/sync/keys/${body.data.key.keyId}`, { method: 'DELETE', headers: as() });
    expect(((await res.json()) as any).data).toEqual({ revoked: true });
    expect((await app.request(`/v1/sync/keys/${body.data.key.keyId}`, { method: 'DELETE', headers: as() })).status).toBe(404);
    expect((((await (await app.request('/v1/sync/keys', { headers: as() })).json()) as any).data.keys)).toHaveLength(0);
  });
});

describe('requireApiKey on /v1/ingest', () => {
  it('accepts the key as a Bearer token and as X-Api-Key and sets the user and key id', async () => {
    const { body } = await generate();
    const a = (await (await heartbeat({ authorization: `Bearer ${body.data.secret}` })).json()) as any;
    const b = (await (await heartbeat({ 'x-api-key': body.data.secret })).json()) as any;
    expect(a).toEqual({ userId: 'u1', apiKeyId: body.data.key.keyId, plan: 'trial' });
    expect(b.userId).toBe('u1');
  });

  it('trims whitespace around a pasted key', async () => {
    const { body } = await generate();
    expect((await heartbeat({ 'x-api-key': `  ${body.data.secret}\r\n` })).status).toBe(200);
    expect((await heartbeat({ authorization: `Bearer  ${body.data.secret} ` })).status).toBe(200);
  });

  it.each([
    ['no key', {}],
    ['a malformed key', { 'x-api-key': 'tq_live_short' }],
    ['an unknown key', { 'x-api-key': `tq_live_${'a'.repeat(43)}` }],
    ['a Cognito token', { authorization: 'Bearer eyJhbGciOi.payload.sig' }],
    ['a signed-in user\'s token', { authorization: 'Bearer u1' }],
  ])('401 INVALID_API_KEY for %s', async (_n, headers) => {
    const res = await heartbeat(headers);
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).errorCode).toBe('INVALID_API_KEY');
  });

  it('401 INVALID_API_KEY for a revoked key', async () => {
    const { body } = await generate();
    await app.request(`/v1/sync/keys/${body.data.key.keyId}`, { method: 'DELETE', headers: as() });
    const res = await heartbeat({ 'x-api-key': body.data.secret });
    expect(res.status).toBe(401);
    expect(((await res.json()) as any).errorCode).toBe('INVALID_API_KEY');
  });

  it('a key does not open any other route', async () => {
    const { body } = await generate();
    expect((await app.request('/v1/trades', { headers: { authorization: `Bearer ${body.data.secret}` } })).status).toBe(401);
    expect((await app.request('/v1/trades', { headers: { 'x-api-key': body.data.secret } })).status).toBe(401);
    expect((await app.request('/v1/sync/keys', { headers: { authorization: `Bearer ${body.data.secret}` } })).status).toBe(401);
  });

  it('answers 429 with Retry-After on the 61st request in a minute, counted per key', async () => {
    const { body } = await generate();
    const other = await generate('second');
    for (let i = 0; i < API_KEY_RATE_LIMIT; i++) expect((await heartbeat({ 'x-api-key': body.data.secret })).status).toBe(200);
    const res = await heartbeat({ 'x-api-key': body.data.secret });
    expect(res.status).toBe(429);
    expect(((await res.json()) as any).errorCode).toBe('RATE_LIMITED');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await heartbeat({ 'x-api-key': other.body.data.secret })).status).toBe(200);
  });

  it('writes lastUsedAt at most once in 5 minutes', async () => {
    const { body } = await generate();
    const writes = () => fake.calls.filter((c) => c.cmd === 'UpdateCommand' && c.input.TableName === TABLES.API_KEYS_TABLE).length;
    await heartbeat({ 'x-api-key': body.data.secret });
    await heartbeat({ 'x-api-key': body.data.secret });
    expect(writes()).toBe(1);
    const listed = (await (await app.request('/v1/sync/keys', { headers: as() })).json()) as any;
    expect(listed.data.keys[0].lastUsedAt).toMatch(/^\d{4}-/);

    const stored = fake.all(TABLES.API_KEYS_TABLE)[0];
    fake.put(TABLES.API_KEYS_TABLE, { ...stored, lastUsedAt: new Date(Date.now() - 6 * 60_000).toISOString() });
    await heartbeat({ 'x-api-key': body.data.secret });
    expect(writes()).toBe(2);
  });
});
