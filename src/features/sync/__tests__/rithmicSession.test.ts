import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startFakeRithmic, type FakeRithmic } from './fakeRithmic';
import { clearSystemsCache, enabledGateways, rithmicSystems, TEMPLATE, withSession } from '../pull/rithmic/session';
import { testRithmic, verifyRithmic } from '../pull/rithmic/connector';
import { TokenError, TransientError, type PullDeps, type RithmicCredential } from '../pull/types';

let fake: FakeRithmic;
const NOW = new Date('2026-12-02T10:00:00Z');
const deps = (extra: Partial<PullDeps> = {}): PullDeps => ({ fetch, now: () => NOW, rithmicUrl: () => fake.url, ...extra });
const API = 'Rithmic refused this login. Check the username, password and system, and ask your broker or prop firm to enable R|Protocol API access.';
const CRED: RithmicCredential = { username: 'trader-u', password: 'pw-secret-9', systemName: 'Rithmic Test', gateway: 'test' };
const templates = () => fake.requests.map((r) => r.template_id);

beforeEach(async () => {
  clearSystemsCache();
  fake = await startFakeRithmic();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});

describe('gateways', () => {
  it('lists only the ids RITHMIC_GATEWAYS enables, and nothing when it is unset or empty', () => {
    expect(enabledGateways()).toEqual([]);
    vi.stubEnv('RITHMIC_GATEWAYS', '');
    expect(enabledGateways()).toEqual([]);
    vi.stubEnv('RITHMIC_GATEWAYS', 'test, chicago,bogus');
    expect(enabledGateways()).toEqual([{ id: 'test', label: 'Rithmic Test' }, { id: 'chicago', label: 'Chicago' }]);
  });
});

describe('rithmicSystems', () => {
  it('asks RequestRithmicSystemInfo without logging in and caches the answer for an hour', async () => {
    fake.systems = ['Rithmic Test', 'LucidTrading'];
    expect(await rithmicSystems('test', deps())).toEqual(['Rithmic Test', 'LucidTrading']);
    expect(templates()).toEqual([TEMPLATE.SYSTEM_INFO]);
    await rithmicSystems('test', deps({ now: () => new Date(NOW.getTime() + 59 * 60_000) }));
    expect(fake.connections).toBe(1);
    await rithmicSystems('test', deps({ now: () => new Date(NOW.getTime() + 61 * 60_000) }));
    expect(fake.connections).toBe(2);
  });

  it('is a TransientError when nothing answers', async () => {
    const down = deps({ rithmicUrl: () => 'ws://127.0.0.1:1' });
    await expect(rithmicSystems('test', down)).rejects.toThrow(TransientError);
  });
});

describe('login', () => {
  it('sends the template version, the system, the order plant and the app name, then logs out', async () => {
    await withSession(deps(), CRED, async () => undefined);
    expect(templates()).toEqual([TEMPLATE.LOGIN, TEMPLATE.LOGOUT]);
    expect(fake.requests[0]).toMatchObject({ template_version: '5.55', user: 'trader-u', system_name: 'Rithmic Test', infra_type: 'ORDER_PLANT', app_name: 'TradeQut', app_version: '1.0.0' });
  });

  it('takes the app name and version from the environment', async () => {
    vi.stubEnv('RITHMIC_APP_NAME', 'TradeQutConformed');
    vi.stubEnv('RITHMIC_APP_VERSION', '2.3.4');
    await withSession(deps(), CRED, async () => undefined);
    expect(fake.requests[0]).toMatchObject({ app_name: 'TradeQutConformed', app_version: '2.3.4' });
  });

  it('logs out when the work fails', async () => {
    await expect(withSession(deps(), CRED, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(templates()).toEqual([TEMPLATE.LOGIN, TEMPLATE.LOGOUT]);
  });

  it.each([
    ['invalid user id or password', 'Rithmic rejected the username or password.'],
    ['Login failed', 'Rithmic rejected the username or password.'],
    ['bad credentials supplied', 'Rithmic rejected the username or password.'],
    ['Permission denied for R|Protocol', API],
    ['account not entitled', API],
    ['permission denied', API],
    ['Rithmic System name received is invalid', 'Rithmic does not know that system name. Choose it from the list.'],
  ])('refuses "%s" as a rejected login', async (text, message) => {
    fake.loginCode = ['1039', text];
    const err = await withSession(deps(), CRED, async () => undefined).catch((e) => e);
    expect(err).toBeInstanceOf(TokenError);
    expect(err.message).toBe(message);
    expect(templates()).toEqual([TEMPLATE.LOGIN]);
  });

  it('treats any other refusal as transient and keeps its text', async () => {
    fake.loginCode = ['13', 'system busy'];
    const err = await withSession(deps(), CRED, async () => undefined).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.message).toBe('Rithmic login failed: system busy');
  });

  it('logs the code and text of a refused login but never the username or password', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    fake.loginCode = ['1039', 'user trader-u has a bad password pw-secret-9'];
    await withSession(deps(), CRED, async () => undefined).catch(() => undefined);
    const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
    log.mockRestore();
    expect(lines).toContain('rithmic-login-refused');
    expect(lines).toContain('1039');
    expect(lines).not.toContain('trader-u');
    expect(lines).not.toContain('pw-secret-9');
  });

  it('is transient when the gateway cannot be reached', async () => {
    await expect(withSession(deps({ rithmicUrl: () => 'ws://127.0.0.1:1' }), CRED, async () => undefined)).rejects.toThrow('Rithmic did not answer. Will retry.');
  });
});

describe('session failures', () => {
  it('a ForcedLogout mid-request is a TransientError with the other-login message', async () => {
    fake.forceLogoutOn = TEMPLATE.ACCOUNT_LIST;
    const err = await verifyRithmic(CRED, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.message).toBe('Rithmic ended the session. Another login with this username may have taken it.');
  });

  it('a socket that closes mid-request is a TransientError', async () => {
    fake.dropOn = TEMPLATE.ACCOUNT_LIST;
    const err = await verifyRithmic(CRED, deps()).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.message).toBe('Rithmic did not answer. Will retry.');
  });

  it('sends heartbeats while a slow request is open', async () => {
    fake.loginReply = { fcm_id: 'FCM1', ib_id: 'IB1', heartbeat_interval: 2 };
    await withSession(deps(), CRED, async (s) => {
      await new Promise((r) => setTimeout(r, 1300));
      return s;
    });
    expect(templates()).toContain(TEMPLATE.HEARTBEAT);
  });
});

describe('account list and test', () => {
  it('reads the streamed account rows with their own fcm and ib ids and currency', async () => {
    fake.accounts = [{ id: 'A1', currency: 'USD', fcm: 'F1', ib: 'I1', created: 1_700_000_000 }, { id: 'A2' }];
    expect(await verifyRithmic(CRED, deps())).toEqual([
      { accountId: 'A1', fcmId: 'F1', ibId: 'I1', currency: 'USD', createdS: 1_700_000_000 },
      { accountId: 'A2', fcmId: 'FCM1', ibId: 'IB1', currency: null, createdS: null },
    ]);
    expect(fake.requests[1]).toMatchObject({ template_id: TEMPLATE.ACCOUNT_LIST, fcm_id: 'FCM1', ib_id: 'IB1', user_type: 'USER_TYPE_TRADER' });
    expect(templates().at(-1)).toBe(TEMPLATE.LOGOUT);
  });

  it('test is login and logout only', async () => {
    await testRithmic(CRED, deps());
    expect(templates()).toEqual([TEMPLATE.LOGIN, TEMPLATE.LOGOUT]);
  });
});
