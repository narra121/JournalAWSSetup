// In-process Rithmic gateway: a `ws` server that speaks the same descriptor as the pull code (one protobuf message per binary frame).
import { WebSocketServer, type WebSocket } from 'ws';
import { TEMPLATE, wire, type Row } from '../pull/rithmic/session';

export interface FakeFill {
  account: string;
  basket: string;
  fillId: string;
  symbol: string;
  exchange?: string;
  side: string;
  size: number;
  price: number;
  ssboe: number;
  usecs?: number;
  instrumentType?: string;
}

export interface FakeAccount {
  id: string;
  currency?: string;
  fcm?: string;
  ib?: string;
  /** `account_creation_ssboe`. */
  created?: number;
}

export interface FakeRithmic {
  url: string;
  /** Every request the server received, decoded. */
  requests: Row[];
  /** `rp_code` of the login answer; `['0']` accepts. */
  loginCode: string[];
  loginReply: Record<string, unknown>;
  systems: string[];
  accounts: FakeAccount[];
  /** Commission per contract by product code; `null` makes the RMS request fail. */
  rates: Record<string, number> | null;
  /** ResponseReferenceData fields by symbol; a symbol not listed is answered with rp_code 7. */
  reference: Record<string, Record<string, unknown>>;
  /** Fill history rows; a request returns the rows of its account inside [start, finish], at most `max_record_count`. */
  fills: FakeFill[];
  /** Order-history days (CCYYMMDD → fills), served only by the 318/324 requests. */
  orderDays: Record<string, FakeFill[]>;
  /** Answer a template with a message that makes the session fail, e.g. ForcedLogout after the fill request. */
  forceLogoutOn: number | null;
  /** Close the socket on this template instead of answering. */
  dropOn: number | null;
  /** Delay (ms) before answering a fill-history request. */
  fillDelayMs: number;
  connections: number;
  close(): Promise<void>;
}

const fillRow = (f: FakeFill) => ({
  rq_handler_rp_code: ['0'], basket_id: f.basket, fill_id: f.fillId, account_id: f.account, symbol: f.symbol, exchange: f.exchange ?? 'CME', transaction_type: f.side,
  fill_price: f.price, fill_size: f.size, ssboe: f.ssboe, usecs: f.usecs ?? 0, ...(f.instrumentType ? { instrument_type: f.instrumentType } : {}),
});

const notification = (f: FakeFill) => ({
  notify_type: 'FILL', basket_id: f.basket, fill_id: f.fillId, account_id: f.account, symbol: f.symbol, exchange: f.exchange ?? 'CME', transaction_type: f.side === 'SELL' ? 2 : 1,
  fill_price: f.price, fill_size_64: f.size, ssboe: f.ssboe, usecs: f.usecs ?? 0,
});

export async function startFakeRithmic(init: Partial<Pick<FakeRithmic, 'systems' | 'accounts' | 'fills' | 'rates' | 'orderDays' | 'reference'>> = {}): Promise<FakeRithmic> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: false });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const port = (wss.address() as { port: number }).port;
  const fake: FakeRithmic = {
    url: `ws://127.0.0.1:${port}`,
    requests: [],
    loginCode: ['0'],
    loginReply: { fcm_id: 'FCM1', ib_id: 'IB1', heartbeat_interval: 60 },
    systems: init.systems ?? ['Rithmic Test'],
    accounts: init.accounts ?? [{ id: 'ACC1', currency: 'USD' }],
    rates: init.rates === undefined ? { ES: 2.5 } : init.rates,
    reference: init.reference ?? {},
    fills: init.fills ?? [],
    orderDays: init.orderDays ?? {},
    forceLogoutOn: null,
    dropOn: null,
    fillDelayMs: 0,
    connections: 0,
    close: () =>
      new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };

  wss.on('connection', (ws: WebSocket) => {
    fake.connections++;
    const send = (template: number, fields: Record<string, unknown>) => ws.send(wire.encode(template, fields));
    ws.on('message', async (data) => {
      const req = wire.decode(Buffer.from(data as Buffer))!;
      fake.requests.push(req);
      const t = req.template_id;
      if (fake.dropOn === t) return ws.terminate();
      if (fake.forceLogoutOn === t) return send(TEMPLATE.FORCED_LOGOUT, {});
      if (t === TEMPLATE.SYSTEM_INFO) send(TEMPLATE.SYSTEM_INFO_REPLY, { rp_code: ['0'], system_name: fake.systems });
      else if (t === TEMPLATE.LOGIN) send(TEMPLATE.LOGIN_REPLY, fake.loginCode[0] === '0' ? { rp_code: ['0'], ...fake.loginReply } : { rp_code: fake.loginCode });
      else if (t === TEMPLATE.LOGOUT) send(TEMPLATE.LOGOUT_REPLY, { rp_code: ['0'] });
      else if (t === TEMPLATE.HEARTBEAT) send(TEMPLATE.HEARTBEAT_REPLY, { rp_code: ['0'] });
      else if (t === TEMPLATE.ACCOUNT_LIST) {
        for (const a of fake.accounts) send(TEMPLATE.ACCOUNT_LIST_REPLY, { rq_handler_rp_code: ['0'], fcm_id: a.fcm ?? 'FCM1', ib_id: a.ib ?? 'IB1', account_id: a.id, account_currency: a.currency, account_creation_ssboe: a.created });
        send(TEMPLATE.ACCOUNT_LIST_REPLY, { rp_code: ['0'] });
      } else if (t === TEMPLATE.PRODUCT_RMS) {
        if (!fake.rates) return send(TEMPLATE.PRODUCT_RMS_REPLY, { rp_code: ['5', 'not entitled'] });
        for (const [code, rate] of Object.entries(fake.rates)) send(TEMPLATE.PRODUCT_RMS_REPLY, { rq_handler_rp_code: ['0'], presence_bits: 64, product_code: code, commission_fill_rate: rate });
        send(TEMPLATE.PRODUCT_RMS_REPLY, { rp_code: ['0'] });
      } else if (t === TEMPLATE.FILL_HISTORY) {
        if (fake.fillDelayMs) await new Promise((r) => setTimeout(r, fake.fillDelayMs));
        const rows = fake.fills
          .filter((f) => f.account === req.account_id && f.ssboe >= req.start_index && f.ssboe <= req.finish_index)
          .sort((a, b) => a.ssboe - b.ssboe)
          .slice(0, req.max_record_count);
        for (const f of rows) send(TEMPLATE.FILL_HISTORY_REPLY, fillRow(f));
        send(TEMPLATE.FILL_HISTORY_REPLY, { rp_code: [rows.length ? '0' : '7'] });
      } else if (t === TEMPLATE.REFERENCE_DATA) {
        // Rithmic Test answers every 14 with two identical 15s, the "no data" one included.
        const c = fake.reference[req.symbol];
        const answer = { symbol: req.symbol, exchange: req.exchange, ...(c ? { rp_code: ['0'], ...c } : { rp_code: ['7', 'no data'] }) };
        send(TEMPLATE.REFERENCE_DATA_REPLY, answer);
        send(TEMPLATE.REFERENCE_DATA_REPLY, answer);
      } else if (t === TEMPLATE.ORDER_DATES) {
        send(TEMPLATE.ORDER_DATES_REPLY, { rq_handler_rp_code: ['0'], date: Object.keys(fake.orderDays) });
        send(TEMPLATE.ORDER_DATES_REPLY, { rp_code: ['0'] });
      } else if (t === TEMPLATE.ORDER_SUMMARY) {
        for (const f of fake.orderDays[req.date] ?? []) send(TEMPLATE.ORDER_NOTIFICATION, notification(f));
        send(TEMPLATE.ORDER_NOTIFICATION, { notify_type: 'STATUS', basket_id: 'ignored', account_id: req.account_id });
        send(TEMPLATE.ORDER_SUMMARY_REPLY, { rp_code: ['0'] });
      }
    });
  });
  return fake;
}

export const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
