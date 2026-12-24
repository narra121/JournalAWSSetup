import { Hono } from 'hono';
import type { AppEnv } from '../../../app/types';
import type { FieldError } from '../../../shared/apiError';
import { fail, ok, readJson } from '../../http';
import { bindingRequestProblem, notFound, resolveBinding, sourceConflict } from '../binding';
import { getConnection, toConnectionView, type Connection } from '../connections';
import { connectionRefOf } from '../ingest';
import { openCredential, type MasterKeySource } from './crypto';
import { verifyDhan } from './dhan';
import { verifyIbkr } from './ibkr';
import { oandaAccounts, oandaSummary } from './oanda';
import { testRithmic, verifyRithmic } from './rithmic/connector';
import { enabledGateways, isEnabledGateway, rithmicSystems } from './rithmic/session';
import { patchConnection, putPullConnection, replaceCredential, schedule } from './store';
import { isPullPlatform, TokenError, TransientError, type Credential, type PullDeps, type PullPlatform, type RithmicCredential } from './types';

export interface PullRouteOptions {
  now?: () => Date;
  fetch?: typeof fetch;
  masterKey?: MasterKeySource;
  rithmicUrl?: PullDeps['rithmicUrl'];
}

const SYNC_NOW_MIN_GAP_MS = 5 * 60_000;
/** Rithmic asks apps not to poll its servers at short intervals, so a manual Rithmic sync waits an hour after the last one. */
const RITHMIC_SYNC_NOW_MIN_GAP_MS = 60 * 60_000;

const str = (v: unknown, pattern: RegExp): string | undefined => (typeof v === 'string' && pattern.test(v.trim()) ? v.trim() : undefined);
const TOKEN = /^\S{8,4000}$/;

/** What a request must carry per platform; `brokerAccountId` is the broker's own account id where the token alone does not give it. */
interface Parsed {
  credential: Credential;
  brokerAccountId?: string;
}

function parseCredentials(platform: PullPlatform, raw: Record<string, unknown> | undefined): Parsed | FieldError[] {
  const bad: FieldError[] = [];
  const need = <T>(name: string, value: T | undefined, message: string): T | undefined => {
    if (value === undefined) bad.push({ field: `credentials.${name}`, message });
    return value;
  };
  const c = raw ?? {};
  if (platform === 'dhan') {
    const clientId = need('clientId', str(c.clientId, /^\S{1,32}$/), 'Enter your Dhan client ID.');
    const accessToken = need('accessToken', str(c.accessToken, TOKEN), 'Paste the access token from web.dhan.co.');
    return bad.length ? bad : { credential: { clientId: clientId!, accessToken: accessToken! }, brokerAccountId: clientId };
  }
  if (platform === 'ibkr') {
    const token = need('token', str(c.token, TOKEN), 'Paste the Flex Web Service token.');
    const queryId = need('queryId', str(c.queryId, /^\d{1,20}$/), 'Enter the numeric Flex Query ID.');
    const brokerAccountId = need('brokerAccountId', str(c.brokerAccountId, /^[A-Za-z0-9]{3,20}$/)?.toUpperCase(), 'Enter your IBKR account ID, for example U1234567.');
    return bad.length ? bad : { credential: { token: token!, queryId: queryId! }, brokerAccountId };
  }
  if (platform === 'rithmic') {
    const username = need('username', str(c.username, /^.{1,100}$/), 'Enter your Rithmic username.');
    const password = need('password', typeof c.password === 'string' && c.password.length >= 1 && c.password.length <= 200 ? c.password : undefined, 'Enter your Rithmic password.');
    const systemName = need('systemName', str(c.systemName, /^.{1,100}$/), 'Choose your Rithmic system.');
    const gateway = need('gateway', isEnabledGateway(c.gateway) ? c.gateway : undefined, 'Choose a Rithmic connect point.');
    const brokerAccountId = c.brokerAccountId == null || c.brokerAccountId === '' ? undefined : need('brokerAccountId', str(c.brokerAccountId, /^.{1,100}$/), 'Enter the Rithmic account ID.');
    return bad.length ? bad : { credential: { username: username!, password: password!, systemName: systemName!, gateway: gateway! }, brokerAccountId };
  }
  const token = need('token', str(c.token, TOKEN), 'Paste the OANDA API token.');
  const environment = need('environment', c.environment === 'practice' || c.environment === 'live' ? c.environment : undefined, 'Choose practice or live.');
  const brokerAccountId = c.brokerAccountId == null || c.brokerAccountId === '' ? undefined : need('brokerAccountId', str(c.brokerAccountId, /^\d{3}-\d{3}-\d+-\d+$/), 'The OANDA account ID looks like 101-001-1234567-001.');
  return bad.length ? bad : { credential: { token: token!, environment: environment!, accountId: brokerAccountId ?? '' }, brokerAccountId };
}

interface Verified {
  brokerServer: string;
  brokerAccount: string;
  brokerName: string;
  accountCurrency: string | null;
  tokenExpiresAt: string | null;
  credential: Credential;
}

/** Asks the broker whether the credential works and what the connection is called. Throws TokenError / TransientError, or returns the response to send. */
async function verify(c: Parameters<typeof fail>[0], platform: PullPlatform, parsed: Parsed, deps: PullDeps): Promise<Verified | Response> {
  if (platform === 'dhan') {
    const cred = parsed.credential as Extract<Credential, { clientId: string }>;
    const { tokenExpiresAt } = await verifyDhan(cred, deps);
    return { brokerServer: 'dhan', brokerAccount: cred.clientId, brokerName: 'Dhan', accountCurrency: 'INR', tokenExpiresAt, credential: cred };
  }
  if (platform === 'ibkr') {
    await verifyIbkr(parsed.credential as Extract<Credential, { queryId: string }>, deps);
    return { brokerServer: 'ibkr', brokerAccount: parsed.brokerAccountId!, brokerName: 'Interactive Brokers', accountCurrency: null, tokenExpiresAt: null, credential: parsed.credential };
  }
  if (platform === 'rithmic') {
    const cred = parsed.credential as RithmicCredential;
    const accounts = await verifyRithmic(cred, deps);
    if (!accounts.length) return fail(c, 400, 'VALIDATION_ERROR', 'That Rithmic login has no accounts.');
    const ids = accounts.map((a) => a.accountId);
    const accountId = parsed.brokerAccountId ?? (accounts.length === 1 ? ids[0] : undefined);
    if (!accountId) return fail(c, 400, 'ACCOUNT_REQUIRED', 'That Rithmic login has several accounts. Choose one.', { accounts: ids });
    const account = accounts.find((a) => a.accountId === accountId);
    if (!account) return fail(c, 400, 'VALIDATION_ERROR', 'That Rithmic login cannot use that account ID.', [{ field: 'credentials.brokerAccountId', message: 'That Rithmic login cannot use that account ID.' }]);
    return { brokerServer: 'rithmic', brokerAccount: accountId, brokerName: cred.systemName, accountCurrency: account.currency, tokenExpiresAt: null, credential: cred };
  }
  const cred = parsed.credential as Extract<Credential, { environment: string }>;
  const accounts = await oandaAccounts(cred.token, cred.environment, deps);
  if (!accounts.length) return fail(c, 400, 'VALIDATION_ERROR', 'That OANDA token has no accounts.');
  const accountId = parsed.brokerAccountId ?? (accounts.length === 1 ? accounts[0] : undefined);
  if (!accountId) return fail(c, 400, 'ACCOUNT_REQUIRED', 'That OANDA token covers several accounts. Choose one.', { accounts });
  if (!accounts.includes(accountId)) return fail(c, 400, 'VALIDATION_ERROR', 'That OANDA token cannot use that account ID.', [{ field: 'credentials.brokerAccountId', message: 'That OANDA token cannot use that account ID.' }]);
  const full = { ...cred, accountId };
  const { currency } = await oandaSummary(full, deps);
  return { brokerServer: `oanda-${cred.environment}`, brokerAccount: accountId, brokerName: 'OANDA', accountCurrency: currency, tokenExpiresAt: null, credential: full };
}

const gatewayOf = (c: Credential): string | undefined => ('gateway' in c ? c.gateway : undefined);

const brokerProblem = (c: Parameters<typeof fail>[0], err: unknown) => {
  if (err instanceof TokenError) return fail(c, 400, 'TOKEN_REJECTED', err.message);
  if (err instanceof TransientError) return fail(c, 502, 'BROKER_UNAVAILABLE', 'The broker did not answer. Try again in a moment.');
  throw err;
};

/** Mounted at `/pulls` under `/v1/sync`: connect, update the token, test. Disconnect, backfill and the list stay on `/connections`. */
export function pullApp({ now = () => new Date(), fetch: fetchFn = fetch, masterKey, rithmicUrl }: PullRouteOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const deps = (): PullDeps => ({ fetch: fetchFn, now, rithmicUrl });

  app.post('/connect', async (c) => {
    const userId = c.get('userId');
    const body = await readJson(c);
    const platform = body?.platform;
    if (!isPullPlatform(platform)) return fail(c, 400, 'VALIDATION_ERROR', 'platform must be dhan, ibkr, oanda or rithmic.');
    const parsed = parseCredentials(platform, body!.credentials as Record<string, unknown> | undefined);
    if (Array.isArray(parsed)) return fail(c, 400, 'VALIDATION_ERROR', 'Check the credentials.', parsed);
    const problem = bindingRequestProblem(body);
    if (problem) return fail(c, 400, 'VALIDATION_ERROR', problem);

    let verified: Verified | Response;
    try {
      verified = await verify(c, platform, parsed, deps());
    } catch (err) {
      return brokerProblem(c, err);
    }
    if (verified instanceof Response) return verified;

    if (platform === 'rithmic') {
      const taken = await sourceConflict(c, userId, { ...verified, connectionRef: connectionRefOf(platform, verified.brokerServer, verified.brokerAccount) });
      if (taken) return taken;
    }
    const binding = await resolveBinding(c, userId, verified, body!, now());
    if ('response' in binding) return binding.response;
    const created = await putPullConnection({ userId, platform, ...verified, accountId: binding.accountId, accountName: binding.accountName, backfillFrom: binding.backfillFrom, gateway: gatewayOf(verified.credential), now: now(), masterKey });
    return ok(c, { connection: toConnectionView(created) }, 201);
  });

  const pullConnection = async (c: Parameters<typeof fail>[0], userId: string, ref: string): Promise<Connection | Response> => {
    const conn = await getConnection(userId, ref);
    if (!conn || conn.route !== 'pull') return notFound(c, 'connection');
    if (conn.status === 'disconnected' || conn.status === 'ignored') return fail(c, 409, 'CONNECTION_DISCONNECTED', 'This connection is disconnected. Connect it again with a token.');
    return conn;
  };

  app.put('/:ref/token', async (c) => {
    const userId = c.get('userId');
    const conn = await pullConnection(c, userId, c.req.param('ref'));
    if (conn instanceof Response) return conn;
    const body = await readJson(c);
    const platform = conn.platform as PullPlatform;
    const given = parseCredentials(platform, { brokerAccountId: conn.brokerAccount, ...((body?.credentials as Record<string, unknown> | undefined) ?? {}), ...(platform === 'oanda' ? { environment: (body?.credentials as any)?.environment ?? conn.brokerServer.replace('oanda-', '') } : {}) });
    if (Array.isArray(given)) return fail(c, 400, 'VALIDATION_ERROR', 'Check the credentials.', given);
    const sameBroker = connectionRefOf(platform, platform === 'oanda' ? `oanda-${(given.credential as any).environment}` : platform, given.brokerAccountId ?? conn.brokerAccount) === conn.connectionRef;
    if (!sameBroker) return fail(c, 400, 'VALIDATION_ERROR', 'That token belongs to a different broker account than this connection.', [{ field: 'credentials', message: 'That token belongs to a different broker account than this connection.' }]);

    let verified: Verified | Response;
    try {
      verified = await verify(c, platform, given, deps());
    } catch (err) {
      return brokerProblem(c, err);
    }
    if (verified instanceof Response) return verified;
    const gateway = gatewayOf(verified.credential);
    await replaceCredential(userId, conn.connectionRef, verified.credential, verified.tokenExpiresAt, now(), masterKey, gateway ? { gateway } : {});
    return ok(c, { connection: toConnectionView((await getConnection(userId, conn.connectionRef))!) });
  });

  app.post('/:ref/test', async (c) => {
    const userId = c.get('userId');
    const conn = await pullConnection(c, userId, c.req.param('ref'));
    if (conn instanceof Response) return conn;
    const platform = conn.platform as PullPlatform;
    try {
      const credential = await openCredential<Credential>({ userId, connectionRef: conn.connectionRef }, conn.cred!, masterKey);
      let tokenExpiresAt = conn.tokenExpiresAt ?? null;
      if (platform === 'dhan') await verifyDhan(credential as any, deps());
      else if (platform === 'ibkr') await verifyIbkr(credential as any, deps(), false);
      else if (platform === 'rithmic') await testRithmic(credential as RithmicCredential, deps());
      else await oandaSummary(credential as any, deps());
      return ok(c, { ok: true, tokenExpiresAt });
    } catch (err) {
      if (err instanceof TokenError) {
        await patchConnection(userId, conn.connectionRef, { needsToken: true, lastError: err.message }, ['pullShard', 'nextPollAt']);
      }
      return brokerProblem(c, err);
    }
  });

  app.get('/rithmic/gateways', (c) => ok(c, { gateways: enabledGateways() }));

  app.get('/rithmic/systems', async (c) => {
    const gateway = c.req.query('gateway');
    if (!isEnabledGateway(gateway)) return fail(c, 400, 'VALIDATION_ERROR', 'Choose a Rithmic connect point.', [{ field: 'gateway', message: 'Choose a Rithmic connect point.' }]);
    try {
      return ok(c, { systems: await rithmicSystems(gateway, deps()) });
    } catch (err) {
      return brokerProblem(c, err);
    }
  });

  app.post('/:ref/sync', async (c) => {
    const userId = c.get('userId');
    const conn = await pullConnection(c, userId, c.req.param('ref'));
    if (conn instanceof Response) return conn;
    if (conn.needsToken) return fail(c, 400, 'VALIDATION_ERROR', 'Paste a new token before syncing.');
    const gapMs = conn.platform === 'rithmic' ? RITHMIC_SYNC_NOW_MIN_GAP_MS : SYNC_NOW_MIN_GAP_MS;
    const waitMs = conn.lastPolledAt ? Date.parse(conn.lastPolledAt) + gapMs - now().getTime() : 0;
    if (waitMs > 0) {
      const message = conn.platform === 'rithmic' ? 'This Rithmic connection synced less than an hour ago. Try again later.' : 'This connection was synced a moment ago. Try again in a few minutes.';
      return fail(c, 429, 'RATE_LIMITED', message, { retryAfter: Math.ceil(waitMs / 1000) });
    }
    await schedule(userId, conn.connectionRef, now().toISOString());
    return ok(c, { connection: toConnectionView((await getConnection(userId, conn.connectionRef))!) });
  });

  return app;
}
