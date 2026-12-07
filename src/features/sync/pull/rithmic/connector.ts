import { POINT_VALUE } from '../../../import/parsers/futuresFiles';
import { connectionRefOf } from '../../ingest';
import { DAY_MS, MIN_MS_LEFT } from '../http';
import { TransientError, type Connector, type PollResult, type PullDeps, type RithmicCredential } from '../types';
import { nextRithmicPoll } from './schedule';
import { TEMPLATE, withSession, type RithmicSession, type Row } from './session';

const WINDOW_S = 30 * 86_400;
/** `max_record_count` ceiling; a window that returns this many rows may hold more and is split. */
const MAX_ROWS = 10_000;
const OVERLAP_MS = 3 * DAY_MS;
const FIRST_POLL_MS = 7 * DAY_MS;
const NO_HISTORY_MS = 400 * DAY_MS;
const NO_DATA = '7';

export interface RithmicAccount {
  accountId: string;
  fcmId: string;
  ibId: string;
  currency: string | null;
  /** `account_creation_ssboe`; null when Rithmic does not send it. */
  createdS: number | null;
}

async function listAccounts(s: RithmicSession): Promise<RithmicAccount[]> {
  const { rows } = await s.request(TEMPLATE.ACCOUNT_LIST, { fcm_id: s.ids.fcmId, ib_id: s.ids.ibId, user_type: 3 }, TEMPLATE.ACCOUNT_LIST_REPLY);
  return rows
    .filter((r) => r.account_id)
    .map((r) => ({ accountId: r.account_id, fcmId: r.fcm_id ?? s.ids.fcmId, ibId: r.ib_id ?? s.ids.ibId, currency: r.account_currency ?? null, createdS: r.account_creation_ssboe > 0 ? r.account_creation_ssboe : null }));
}

/** Logs in and lists the accounts the login holds, then logs out. */
export const verifyRithmic = (cred: RithmicCredential, deps: PullDeps): Promise<RithmicAccount[]> => withSession(deps, cred, listAccounts);

/** Logs in and out. */
export const testRithmic = (cred: RithmicCredential, deps: PullDeps): Promise<void> => withSession(deps, cred, async () => undefined);

const MONTH_CODES = 'FGHJKMNQUVXZ';
const CONTRACT = /^([A-Z0-9]+?)([FGHJKMNQUVXZ])(\d{1,2})$/;

/** "ESZ6" → root `ES` and the NinjaTrader file form `ES 12-26` (the year digit is the first such year not before the fill). */
export function contractOf(symbol: string, fillMs: number): { root: string; symbol: string } | null {
  const m = CONTRACT.exec(symbol.toUpperCase());
  if (!m) return null;
  const fillYear = new Date(fillMs).getUTCFullYear();
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : fillYear + ((Number(m[3]) - (fillYear % 10) + 10) % 10);
  const month = String(MONTH_CODES.indexOf(m[2]) + 1).padStart(2, '0');
  return { root: m[1], symbol: `${m[1]} ${month}-${String(year % 100).padStart(2, '0')}` };
}

const sideOf = (v: unknown): 'BUY' | 'SELL' | null => {
  const t = String(v ?? '').trim().toUpperCase();
  if (['BUY', 'B', '1'].includes(t)) return 'BUY';
  if (['SELL', 'S', 'SS', '2', '3'].includes(t)) return 'SELL';
  return null;
};

const timeOf = (r: Row): number | null => (typeof r.ssboe === 'number' ? r.ssboe * 1000 + Math.floor((r.usecs ?? 0) / 1000) : null);

/** One FillItem (CONTRACT §4, §12.7), or one that processFills rejects with `rejectReason`. */
function toItem(r: Row, fees: Map<string, number>): Record<string, any> | null {
  const at = timeOf(r);
  const basket = r.basket_id;
  const fillId = r.fill_id;
  if (at === null || !basket || !fillId || !r.symbol) return null;
  const ref = `${basket}:${fillId}`;
  const quantity = Number(r.fill_size_64 ?? r.fill_size);
  const side = sideOf(r.transaction_type);
  const contract = contractOf(r.symbol, at);
  const base = { kind: 'fill', ref, fillId: ref, orderId: basket, symbol: contract?.symbol ?? r.symbol, exchange: r.exchange, assetClass: 'futures', side, quantity, price: r.fill_price, time: new Date(at).toISOString() };
  const root = contract?.root ?? r.symbol;
  if (POINT_VALUE[root] == null) return { ...base, rejectReason: `Unknown futures contract ${root}: its point value is missing.` };
  if (!side) return { ...base, rejectReason: `Unknown buy/sell value "${r.transaction_type}".` };
  const rate = fees.get(root);
  return { ...base, contractMultiplier: POINT_VALUE[root], ...(rate !== undefined ? { fee: rate * quantity } : {}) };
}

/** Commission per contract by product code (RMS rows whose presence bit 64 is set). */
async function commissionRates(s: RithmicSession, a: RithmicAccount): Promise<Map<string, number>> {
  const { rows, end } = await s.request(TEMPLATE.PRODUCT_RMS, { fcm_id: a.fcmId, ib_id: a.ibId, account_id: a.accountId }, TEMPLATE.PRODUCT_RMS_REPLY);
  if (end.rp_code[0] !== '0') throw new TransientError('Rithmic commission rates were unavailable.');
  return new Map(rows.filter((r) => r.product_code && (r.presence_bits & 64) && typeof r.commission_fill_rate === 'number' && r.commission_fill_rate >= 0).map((r) => [r.product_code as string, r.commission_fill_rate as number]));
}

/** Fill rows of [start, end] seconds; a window that fills the page is halved and read again. */
async function fillWindow(s: RithmicSession, a: RithmicAccount, start: number, end: number, into: Map<string, Row>, notes: Set<string>): Promise<boolean> {
  const { rows, end: last } = await s.request(
    TEMPLATE.FILL_HISTORY,
    { fcm_id: a.fcmId, ib_id: a.ibId, account_id: a.accountId, index_format: 'ssboe', start_index: start, finish_index: end, max_record_count: MAX_ROWS },
    TEMPLATE.FILL_HISTORY_REPLY,
  );
  const code = last.rp_code[0];
  if (code !== '0' && code !== NO_DATA) notes.add(`Rithmic fill history answered: ${last.rp_code.slice(1).join(' ') || `code ${code}`}`);
  const data = rows.filter((r) => r.fill_id);
  if (data.length >= MAX_ROWS && end - start > 1) {
    const mid = Math.floor((start + end) / 2);
    const lower = await fillWindow(s, a, start, mid, into, notes);
    return (await fillWindow(s, a, mid, end, into, notes)) || lower;
  }
  for (const r of data) into.set(`${r.basket_id}:${r.fill_id}`, r);
  return data.length > 0;
}

const ymd = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10).replaceAll('-', '');

/** FILL notifications of the order-history days that fall in the windows fill history left empty (prop-firm plants keep orders, not fills). */
async function orderHistoryFills(s: RithmicSession, a: RithmicAccount, empty: [number, number][]): Promise<Row[]> {
  const { rows, end } = await s.request(TEMPLATE.ORDER_DATES, {}, TEMPLATE.ORDER_DATES_REPLY);
  const dates = new Set([...rows, end].flatMap((r) => r.date ?? []));
  const out: Row[] = [];
  for (const date of [...dates].sort()) {
    if (!empty.some(([from, to]) => date >= ymd(from) && date <= ymd(to))) continue;
    const day = await s.request(TEMPLATE.ORDER_SUMMARY, { fcm_id: a.fcmId, ib_id: a.ibId, account_id: a.accountId, date }, TEMPLATE.ORDER_SUMMARY_REPLY, TEMPLATE.ORDER_NOTIFICATION);
    out.push(...day.rows.filter((r) => r.notify_type === 'FILL' && (!r.account_id || r.account_id === a.accountId)));
  }
  return out;
}

/**
 * Earliest second worth asking fill history for (CONTRACT §12.5): the account's creation, else its first order-history day,
 * else 400 days back. Null when `fromS` is recent enough that no clamp is needed and the account does not say.
 */
async function historyFloor(s: RithmicSession, a: RithmicAccount, fromS: number, nowS: number): Promise<number | null> {
  if (a.createdS !== null) return a.createdS;
  if (fromS >= nowS - NO_HISTORY_MS / 1000) return null;
  const { rows, end } = await s.request(TEMPLATE.ORDER_DATES, {}, TEMPLATE.ORDER_DATES_REPLY);
  const first = [...rows, end].flatMap((r) => r.date ?? []).sort()[0] as string | undefined;
  return first ? Date.UTC(+first.slice(0, 4), +first.slice(4, 6) - 1, +first.slice(6, 8)) / 1000 : nowS - NO_HISTORY_MS / 1000;
}

export const rithmicConnector: Connector<RithmicCredential> = {
  async poll({ state, credential, deps }): Promise<PollResult> {
    const now = deps.now();
    const nowS = Math.floor(now.getTime() / 1000);
    const sweeping = state.backfillFrom != null;
    const cursor: Record<string, any> = { ...(state.cursor ?? {}) };
    const fromMs = sweeping ? Math.max(Date.parse(state.backfillFrom!), cursor.sweep ? Date.parse(cursor.sweep) : 0) : cursor.through ? Date.parse(cursor.through) - OVERLAP_MS : now.getTime() - FIRST_POLL_MS;

    const { fills, fees, notes, reachedS } = await withSession(deps, credential, async (s) => {
      const account = (await listAccounts(s)).find((a) => a.accountId === state.brokerAccount);
      if (!account) throw new TransientError(`Rithmic account ${state.brokerAccount} is not on this login.`);
      const notes = new Set<string>();
      const fees = await commissionRates(s, account).catch((err) => {
        if (!(err instanceof TransientError)) throw err;
        notes.add(err.message);
        return new Map<string, number>();
      });
      const fills = new Map<string, Row>();
      const empty: [number, number][] = [];
      const fromS = Math.floor(fromMs / 1000);
      let start = Math.max(fromS, (await historyFloor(s, account, fromS, nowS)) ?? 0);
      for (let n = 0; start < nowS; n++) {
        if (n > 0 && (deps.msLeft?.() ?? Infinity) < MIN_MS_LEFT) break;
        const end = Math.min(start + WINDOW_S, nowS);
        if (!(await fillWindow(s, account, start, end, fills, notes))) empty.push([start, end]);
        start = end;
      }
      if (empty.length) for (const r of await orderHistoryFills(s, account, empty)) fills.set(`${r.basket_id}:${r.fill_id}`, r);
      return { fills, fees, notes, reachedS: start };
    });

    const items = [...fills.values()].map((r) => toItem(r, fees)).filter((i): i is Record<string, any> => i !== null).sort((a, b) => a.time.localeCompare(b.time) || a.ref.localeCompare(b.ref));
    const warning = notes.size ? { warning: [...notes].join(' ') } : {};
    if (reachedS < nowS) {
      const reached = new Date(reachedS * 1000).toISOString();
      return { kind: 'fills', items, cursor: sweeping ? { ...cursor, sweep: reached } : { through: reached }, more: true, ...warning, nextPollAt: now.toISOString() };
    }
    const ref = connectionRefOf('rithmic', 'rithmic', state.brokerAccount);
    return { kind: 'fills', items, cursor: { through: now.toISOString() }, ...(sweeping ? { backfillDone: true } : {}), ...warning, nextPollAt: nextRithmicPoll(now, ref).toISOString() };
  },
};
