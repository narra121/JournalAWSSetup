import protobuf from 'protobufjs';
import WebSocket from 'ws';
import { makeLogger } from '../../../../shared/logger';
import { TokenError, TransientError, type PullDeps, type RithmicCredential } from '../types';
import descriptor from './proto.json';

/** R|Protocol template version the descriptor was generated from. */
const TEMPLATE_VERSION = '5.55';
const HANDSHAKE_MS = 10_000;
const ANSWER_MS = 20_000;
const LOGOUT_MS = 3_000;
const SYSTEMS_TTL_MS = 3_600_000;
const DEFAULT_HEARTBEAT_S = 60;

export const TEMPLATE = {
  LOGIN: 10, LOGIN_REPLY: 11, LOGOUT: 12, LOGOUT_REPLY: 13, REFERENCE_DATA: 14, REFERENCE_DATA_REPLY: 15, SYSTEM_INFO: 16, SYSTEM_INFO_REPLY: 17, HEARTBEAT: 18, HEARTBEAT_REPLY: 19, FORCED_LOGOUT: 77,
  ACCOUNT_LIST: 302, ACCOUNT_LIST_REPLY: 303, PRODUCT_RMS: 306, PRODUCT_RMS_REPLY: 307, ORDER_DATES: 318, ORDER_DATES_REPLY: 319,
  ORDER_SUMMARY: 324, ORDER_SUMMARY_REPLY: 325, ORDER_NOTIFICATION: 352, FILL_HISTORY: 3512, FILL_HISTORY_REPLY: 3513,
} as const;

const NAME_OF: Record<number, string> = {
  [TEMPLATE.LOGIN]: 'RequestLogin', [TEMPLATE.LOGIN_REPLY]: 'ResponseLogin', [TEMPLATE.LOGOUT]: 'RequestLogout', [TEMPLATE.LOGOUT_REPLY]: 'ResponseLogout',
  [TEMPLATE.REFERENCE_DATA]: 'RequestReferenceData', [TEMPLATE.REFERENCE_DATA_REPLY]: 'ResponseReferenceData',
  [TEMPLATE.SYSTEM_INFO]: 'RequestRithmicSystemInfo', [TEMPLATE.SYSTEM_INFO_REPLY]: 'ResponseRithmicSystemInfo', [TEMPLATE.HEARTBEAT]: 'RequestHeartbeat', [TEMPLATE.HEARTBEAT_REPLY]: 'ResponseHeartbeat',
  [TEMPLATE.FORCED_LOGOUT]: 'ForcedLogout', [TEMPLATE.ACCOUNT_LIST]: 'RequestAccountList', [TEMPLATE.ACCOUNT_LIST_REPLY]: 'ResponseAccountList',
  [TEMPLATE.PRODUCT_RMS]: 'RequestProductRmsInfo', [TEMPLATE.PRODUCT_RMS_REPLY]: 'ResponseProductRmsInfo', [TEMPLATE.ORDER_DATES]: 'RequestShowOrderHistoryDates',
  [TEMPLATE.ORDER_DATES_REPLY]: 'ResponseShowOrderHistoryDates', [TEMPLATE.ORDER_SUMMARY]: 'RequestShowOrderHistorySummary', [TEMPLATE.ORDER_SUMMARY_REPLY]: 'ResponseShowOrderHistorySummary',
  [TEMPLATE.ORDER_NOTIFICATION]: 'ExchangeOrderNotification', [TEMPLATE.FILL_HISTORY]: 'RequestShowFillHistory', [TEMPLATE.FILL_HISTORY_REPLY]: 'ResponseShowFillHistory',
};

const root = protobuf.Root.fromJSON(descriptor as protobuf.INamespace);
const type = (name: string) => root.lookupType(`rti.${name}`);

/** One WebSocket binary frame is one protobuf message with no length prefix; `template_id` says which. */
export const wire = {
  encode(templateId: number, fields: Record<string, unknown> = {}): Buffer {
    const t = type(NAME_OF[templateId]);
    return Buffer.from(t.encode(t.fromObject({ ...fields, template_id: templateId })).finish());
  },
  templateOf: (frame: Uint8Array): number => (type('Base').decode(frame) as any).template_id,
  decode(frame: Uint8Array): Row | null {
    const name = NAME_OF[wire.templateOf(frame)];
    if (!name) return null;
    const t = type(name);
    return { rp_code: [], rq_handler_rp_code: [], user_msg: [], template_id: wire.templateOf(frame), ...(t.toObject(t.decode(frame), { longs: Number, enums: String, arrays: true }) as object) } as Row;
  },
};

/** A decoded message: only the fields the sender set; the three response-code lists are always present. */
export type Row = { template_id: number; rp_code: string[]; rq_handler_rp_code: string[]; user_msg: string[] } & Record<string, any>;

export const GATEWAYS: Record<string, { host: string; label: string }> = {
  test: { host: 'rituz00100', label: 'Rithmic Test' },
  chicago: { host: 'rprotocol', label: 'Chicago' },
  nyc: { host: 'rprotocol-nyc', label: 'New York' },
  mumbai: { host: 'rprotocol-in', label: 'Mumbai' },
  singapore: { host: 'rprotocol-sg', label: 'Singapore' },
  ireland: { host: 'rprotocol-ie', label: 'Ireland' },
  frankfurt: { host: 'rprotocol-de', label: 'Frankfurt' },
  saopaulo: { host: 'rprotocol-br', label: 'Sao Paulo' },
  capetown: { host: 'rprotocol-za', label: 'Cape Town' },
  hongkong: { host: 'rprotocol-hk', label: 'Hong Kong' },
  seoul: { host: 'rprotocol-kr', label: 'Seoul' },
  tokyo: { host: 'rprotocol-jp', label: 'Tokyo' },
  sydney: { host: 'rprotocol-au', label: 'Sydney' },
};

/** The gateways `RITHMIC_GATEWAYS` turns on; unset or empty means Rithmic is hidden. */
export const enabledGateways = (): { id: string; label: string }[] =>
  (process.env.RITHMIC_GATEWAYS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id in GATEWAYS)
    .map((id) => ({ id, label: GATEWAYS[id].label }));

export const isEnabledGateway = (id: unknown): id is string => typeof id === 'string' && enabledGateways().some((g) => g.id === id);

const urlOf = (deps: PullDeps, gateway: string): string => {
  if (deps.rithmicUrl) return deps.rithmicUrl(gateway);
  const g = GATEWAYS[gateway];
  if (!g) throw new TransientError('Rithmic did not answer. Will retry.');
  return `wss://${g.host}.rithmic.com:443`;
};

const DID_NOT_ANSWER = 'Rithmic did not answer. Will retry.';
const FORCED = 'Rithmic ended the session. Another login with this username may have taken it.';

const scrub = (text: string, cred: RithmicCredential) => [cred.username, cred.password].filter(Boolean).reduce((t, secret) => t.split(secret).join('***'), text);

/** CONTRACT §12.6. Live Rithmic Test answers: unknown user -> `13 permission denied`; unknown system -> `1067 Rithmic System name received is invalid`. */
function loginProblem(cred: RithmicCredential, rpCode: string[]): Error {
  const code = rpCode[0] ?? '';
  const text = scrub(rpCode.slice(1).join(' '), cred);
  makeLogger().warn('rithmic-login-refused', { rpCode: code, rpText: text, systemName: cred.systemName, gateway: cred.gateway });
  if (/system name/i.test(text)) return new TokenError('Rithmic does not know that system name. Choose it from the list.');
  if (/user|password|login|credential/i.test(text)) return new TokenError('Rithmic rejected the username or password.');
  if (/permission|denied|entitle|api/i.test(text)) return new TokenError('Rithmic refused this login. Check the username, password and system, and ask your broker or prop firm to enable R|Protocol API access.');
  return new TransientError(`Rithmic login failed: ${text || `code ${code}`}`);
}

interface Opened {
  fcmId: string;
  ibId: string;
}

/** One WebSocket to a Rithmic gateway. Messages are read in order; `ForcedLogout` or a closed socket fails every later read. */
export class RithmicSession {
  private queue: Row[] = [];
  private waiter: { resolve: (r: Row) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  private failure: Error | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private loggedIn = false;
  /** Set by `login`. */
  ids: Opened = { fcmId: '', ibId: '' };

  private constructor(private ws: WebSocket) {
    ws.on('message', (data) => {
      const frame = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      let row: Row | null;
      try {
        row = wire.decode(frame);
      } catch {
        return;
      }
      if (!row || row.template_id === TEMPLATE.HEARTBEAT_REPLY) return;
      if (row.template_id === TEMPLATE.FORCED_LOGOUT) return this.fail(new TransientError(FORCED));
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        clearTimeout(w.timer);
        w.resolve(row);
      } else this.queue.push(row);
    });
    ws.on('error', () => this.fail(new TransientError(DID_NOT_ANSWER)));
    ws.on('close', () => this.fail(new TransientError(DID_NOT_ANSWER)));
  }

  /** Opens the socket; certificates are always verified. */
  static open(deps: PullDeps, gateway: string): Promise<RithmicSession> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(urlOf(deps, gateway), { perMessageDeflate: false, handshakeTimeout: HANDSHAKE_MS });
      } catch (err) {
        return reject(err instanceof TransientError ? err : new TransientError(DID_NOT_ANSWER));
      }
      ws.once('open', () => {
        ws.removeAllListeners('error');
        resolve(new RithmicSession(ws));
      });
      ws.once('error', () => reject(new TransientError(DID_NOT_ANSWER)));
    });
  }

  private fail(err: Error) {
    this.failure ??= err;
    this.queue = [];
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.reject(this.failure);
    }
  }

  send(templateId: number, fields: Record<string, unknown> = {}) {
    if (this.failure) throw this.failure;
    this.ws.send(wire.encode(templateId, fields));
  }

  private next(timeoutMs = ANSWER_MS): Promise<Row> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new TransientError(DID_NOT_ANSWER));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }

  /**
   * Sends one request and reads until `end` arrives. A `reply` message with `rq_handler_rp_code` is a row; one with `rp_code` ends the answer
   * (it may carry the last row too). Messages of `rowTemplate` (the order-history summary streams notifications) are rows as well.
   * A `reply` message that `accept` turns down is skipped.
   */
  async request(templateId: number, fields: Record<string, unknown>, reply: number, rowTemplate?: number, accept?: (row: Row) => boolean): Promise<{ rows: Row[]; end: Row }> {
    this.send(templateId, fields);
    const rows: Row[] = [];
    for (;;) {
      const row = await this.next();
      if (rowTemplate !== undefined && row.template_id === rowTemplate) rows.push(row);
      if (row.template_id !== reply || (accept && !accept(row))) continue;
      if (row.rq_handler_rp_code.length) rows.push(row);
      if (row.rp_code.length) return { rows, end: row };
    }
  }

  async login(cred: RithmicCredential): Promise<void> {
    const { end } = await this.request(
      TEMPLATE.LOGIN,
      {
        template_version: TEMPLATE_VERSION, user: cred.username, password: cred.password, system_name: cred.systemName, infra_type: 2,
        app_name: process.env.RITHMIC_APP_NAME || 'TradeQut', app_version: process.env.RITHMIC_APP_VERSION || '1.0.0',
      },
      TEMPLATE.LOGIN_REPLY,
    );
    if (end.rp_code[0] !== '0') throw loginProblem(cred, end.rp_code);
    this.loggedIn = true;
    this.ids = { fcmId: end.fcm_id ?? '', ibId: end.ib_id ?? '' };
    const everyMs = Math.max(1, (end.heartbeat_interval || DEFAULT_HEARTBEAT_S) / 2) * 1000;
    this.heartbeat = setInterval(() => {
      try {
        this.send(TEMPLATE.HEARTBEAT);
      } catch {
        // The failure is already recorded and surfaces on the next read.
      }
    }, everyMs);
    this.heartbeat.unref();
  }

  /** Logs out when logged in and closes the socket; never throws. */
  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.loggedIn && !this.failure) {
      try {
        this.loggedIn = false;
        this.send(TEMPLATE.LOGOUT);
        const until = Date.now() + LOGOUT_MS;
        // Unread frames (a duplicate reference-data answer) can still be queued ahead of the logout reply.
        while ((await this.next(Math.max(1, until - Date.now()))).template_id !== TEMPLATE.LOGOUT_REPLY);
      } catch {
        // Closing anyway.
      }
    }
    this.ws.removeAllListeners('message');
    this.ws.on('error', () => undefined);
    this.ws.terminate();
  }
}

/** Runs `fn` on a logged-in session and always logs out. */
export async function withSession<T>(deps: PullDeps, cred: RithmicCredential, fn: (s: RithmicSession) => Promise<T>): Promise<T> {
  const session = await RithmicSession.open(deps, cred.gateway);
  try {
    await session.login(cred);
    return await fn(session);
  } finally {
    await session.close();
  }
}

const systemsCache = new Map<string, { at: number; systems: string[] }>();

/** System names a gateway offers (`RequestRithmicSystemInfo`, no login), cached for an hour. */
export async function rithmicSystems(gateway: string, deps: PullDeps): Promise<string[]> {
  const url = urlOf(deps, gateway);
  const hit = systemsCache.get(url);
  if (hit && deps.now().getTime() - hit.at < SYSTEMS_TTL_MS) return hit.systems;
  const session = await RithmicSession.open(deps, gateway);
  try {
    const { end } = await session.request(TEMPLATE.SYSTEM_INFO, {}, TEMPLATE.SYSTEM_INFO_REPLY);
    if (end.rp_code[0] !== '0') throw new TransientError(DID_NOT_ANSWER);
    const systems: string[] = end.system_name ?? [];
    systemsCache.set(url, { at: deps.now().getTime(), systems });
    return systems;
  } finally {
    await session.close();
  }
}

export const clearSystemsCache = () => systemsCache.clear();
