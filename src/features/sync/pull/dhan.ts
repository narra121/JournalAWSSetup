import { contractInstrument } from '../../import/symbols';
import { istDate } from '../../import/table';
import { addDays, DAY_MS, MIN_MS_LEFT, send } from './http';
import { TokenError, TransientError, type Connector, type DhanCredential, type PollResult, type PullDeps } from './types';

const BASE = 'https://api.dhan.co/v2';
const IST_MS = 330 * 60_000;
const MIN_MS = 60_000;
const RENEW_WITHIN_MS = 12 * 3_600_000;
/** Dhan documents no limit on the date range or the history depth; sweeps are cut into slices and clamped to two years (UNVERIFIED). */
const SLICE_DAYS = 31;
const SLICES_PER_POLL = 6;
const MAX_PAGES = 50;
const MAX_HISTORY_DAYS = 730;
const OPEN = 9 * 60 + 15;
const CLOSE = 15 * 60 + 30;
const AFTER_CLOSE = 15 * 60 + 45;

const EXCHANGES: Record<string, string> = { NSE_EQ: 'NSE', NSE_FNO: 'NFO', BSE_EQ: 'BSE', BSE_FNO: 'BFO', MCX_COMM: 'MCX', NSE_COMM: 'NSE' };

/** `exchangeTime` carries no zone; IST is assumed (UNVERIFIED). */
const istToUtc = (s: string): string => new Date(Date.parse(`${s.trim().replace(' ', 'T')}+05:30`)).toISOString();

/** One Trade History row → a CONTRACT §4 FillItem. Charges are left to the Dhan plan estimate (CONTRACT §10). */
export function dhanTradeToFill(row: Record<string, any>): Record<string, any> {
  const exchange = EXCHANGES[row.exchangeSegment] ?? undefined;
  const custom = String(row.customSymbol ?? '').trim().toUpperCase();
  const kind = String(row.instrument ?? '');
  const derivative = /^(OPT|FUT)/.test(kind);
  const optionType = row.drvOptionType === 'CALL' ? 'call' : row.drvOptionType === 'PUT' ? 'put' : undefined;
  const contract = derivative
    ? contractInstrument({ underlying: custom.split(/\s+/)[0] ?? '', expiry: String(row.drvExpiryDate ?? ''), optionType, strike: optionType ? Number(row.drvStrikePrice) : undefined, exchange })
    : null;
  const inst = contract ?? { symbol: custom, assetClass: derivative ? (kind.startsWith('OPT') ? 'options' : kind === 'FUTCOM' ? 'commodity' : 'futures') : 'stock' };
  return {
    kind: 'fill',
    ref: String(row.exchangeTradeId ?? ''),
    fillId: String(row.exchangeTradeId ?? ''),
    ...(row.orderId ? { orderId: String(row.orderId) } : {}),
    symbol: inst.symbol,
    ...(exchange ? { exchange } : {}),
    side: row.transactionType,
    quantity: row.tradedQuantity,
    price: row.tradedPrice,
    time: istToUtc(String(row.exchangeTime ?? '')),
    assetClass: inst.assetClass,
    ...('underlying' in inst && inst.underlying ? { underlying: inst.underlying } : {}),
    ...('optionType' in inst && inst.optionType ? { optionType: inst.optionType } : {}),
    ...('strike' in inst && inst.strike != null ? { strike: inst.strike } : {}),
    ...('expiry' in inst && inst.expiry ? { expiry: inst.expiry } : {}),
  };
}

/** The `exp` claim when the token is a readable JWT, else 24 hours from now (the documented web-token life). */
export function tokenExpiryOf(token: string, now: Date): string {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).exp;
    if (typeof exp === 'number' && Number.isFinite(exp)) return new Date(exp * 1000).toISOString();
  } catch {
    // Not a JWT.
  }
  return new Date(now.getTime() + 24 * 3_600_000).toISOString();
}

/** Every 15 minutes 09:15-15:30 IST on weekdays, once at 15:45, and early enough to renew the token 12 hours before it ends (also on weekends and holidays). */
export function nextDhanPoll(now: Date, tokenExpiresAt: string | null): string {
  const ist = new Date(now.getTime() + IST_MS);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const at = (dayOffset: number, minutes: number) => new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + dayOffset) + minutes * MIN_MS - IST_MS);
  const weekday = (offset: number) => ((ist.getUTCDay() + offset) % 7) % 6 !== 0;
  let slot: Date;
  if (weekday(0) && mins < OPEN) slot = at(0, OPEN);
  else if (weekday(0) && mins < CLOSE) {
    const next = new Date(now.getTime() + 15 * MIN_MS);
    const nextMins = new Date(next.getTime() + IST_MS);
    slot = nextMins.getUTCHours() * 60 + nextMins.getUTCMinutes() >= CLOSE ? at(0, AFTER_CLOSE) : next;
  } else if (weekday(0) && mins < AFTER_CLOSE) slot = at(0, AFTER_CLOSE);
  else {
    let offset = 1;
    while (!weekday(offset)) offset++;
    slot = at(offset, OPEN);
  }
  if (!tokenExpiresAt) return slot.toISOString();
  const renew = new Date(Math.max(Date.parse(tokenExpiresAt) - RENEW_WITHIN_MS, now.getTime() + 15 * MIN_MS));
  return (renew < slot ? renew : slot).toISOString();
}

async function get(deps: PullDeps, path: string, headers: Record<string, string>): Promise<any> {
  const r = await send(deps, 'Dhan', `${BASE}${path}`, headers, { raw: true });
  const code = r.json?.errorCode;
  if (r.status === 401 || code === 'DH-901') throw new TokenError('Dhan rejected the access token. Paste a new one.');
  if (code === 'DH-907') return [];
  if (r.status < 200 || r.status > 299) throw new TransientError(`Dhan answered ${r.status}${code ? ` (${code})` : ''}. Will retry.`);
  return r.json;
}

const authHeaders = (c: DhanCredential) => ({ 'access-token': c.accessToken });

/** Checks the token with the cheapest documented read (today's trades). */
export async function verifyDhan(cred: DhanCredential, deps: PullDeps): Promise<{ tokenExpiresAt: string }> {
  const today = istDate(deps.now().toISOString());
  await get(deps, `/trades/${today}/${today}/0`, authHeaders(cred));
  return { tokenExpiresAt: tokenExpiryOf(cred.accessToken, deps.now()) };
}

async function renew(cred: DhanCredential, deps: PullDeps): Promise<{ credential: DhanCredential; tokenExpiresAt: string }> {
  const body = await get(deps, '/RenewToken', { 'access-token': cred.accessToken, dhanClientId: cred.clientId });
  if (typeof body?.accessToken !== 'string' || !body.accessToken) throw new TransientError('Dhan renewal returned no token. Will retry.');
  const expires = typeof body.expiryTime === 'string' ? istToUtc(body.expiryTime) : tokenExpiryOf(body.accessToken, deps.now());
  return { credential: { ...cred, accessToken: body.accessToken }, tokenExpiresAt: expires };
}

/** A slice that still has pages at the cap: the caller retries it with fewer days. */
class TooManyPages extends TransientError {}

/** Ledger keys carry the trading day, so the same exchange trade id on two days is two fills. */
const rowKey = (r: Record<string, any>) => `${String(r.exchangeTime ?? '').slice(0, 10)}|${r.exchangeTradeId}`;

/** All pages of one slice. Anything short of a clean end (error, cap, no time) throws, so the cursor never moves past rows that were not read. */
async function fetchRange(cred: DhanCredential, deps: PullDeps, from: string, to: string): Promise<Record<string, any>[]> {
  const rows = new Map<string, Record<string, any>>();
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) throw new TooManyPages('Dhan returned more pages than expected. Will retry.');
    if (page > 0 && (deps.msLeft?.() ?? Infinity) < MIN_MS_LEFT) throw new TransientError('Ran out of time reading Dhan trades. Will retry.');
    const body = await get(deps, `/trades/${from}/${to}/${page}`, authHeaders(cred));
    if (!Array.isArray(body)) throw new TransientError('Dhan returned an unexpected answer. Will retry.');
    const fresh = body.filter((r) => !rows.has(rowKey(r)));
    if (fresh.length === 0) return [...rows.values()];
    for (const r of fresh) rows.set(rowKey(r), r);
  }
}

export const dhanConnector: Connector<DhanCredential> = {
  async poll({ state, credential, deps }): Promise<PollResult> {
    const now = deps.now();
    let cred = credential;
    let tokenExpiresAt = state.tokenExpiresAt;
    let needsToken = false;
    let renewed: DhanCredential | undefined;
    let warning: string | undefined;

    const left = tokenExpiresAt ? Date.parse(tokenExpiresAt) - now.getTime() : Infinity;
    if (left > 0 && left <= RENEW_WITHIN_MS) {
      try {
        const r = await renew(cred, deps);
        cred = renewed = r.credential;
        tokenExpiresAt = r.tokenExpiresAt;
        await deps.onRenewed?.(r.credential, r.tokenExpiresAt);
      } catch (err) {
        if (err instanceof TokenError) needsToken = true;
        else if (err instanceof TransientError) warning = err.message;
        else throw err;
      }
    }

    const today = istDate(now.toISOString());
    const sweeping = state.backfillFrom != null;
    const floor = addDays(today, -MAX_HISTORY_DAYS);
    const start = sweeping ? state.cursor?.sweepFrom ?? istDate(state.backfillFrom!) : state.cursor?.from ?? addDays(today, -7);
    let from = start < floor ? floor : start;
    const rows: Record<string, any>[] = [];
    let slices = 0;
    while (from <= today && slices < SLICES_PER_POLL && rows.length < 100 && (slices === 0 || (deps.msLeft?.() ?? Infinity) >= MIN_MS_LEFT)) {
      let to = addDays(from, SLICE_DAYS - 1) < today ? addDays(from, SLICE_DAYS - 1) : today;
      for (;;) {
        try {
          rows.push(...(await fetchRange(cred, deps, from, to)));
          break;
        } catch (err) {
          if (!(err instanceof TooManyPages) || to === from) throw err;
          to = addDays(from, Math.ceil(((Date.parse(to) - Date.parse(from)) / DAY_MS + 1) / 2) - 1);
        }
      }
      from = addDays(to, 1);
      slices++;
    }
    const finished = from > today;

    const items = rows.map(dhanTradeToFill).sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.fillId < b.fillId ? -1 : 1));
    return {
      kind: 'fills',
      items,
      cursor: finished ? { from: today } : sweeping ? { sweepFrom: from } : { from },
      ...(finished ? {} : { more: true }),
      ...(sweeping && finished ? { backfillDone: true } : {}),
      ...(renewed ? { credential: renewed } : {}),
      tokenExpiresAt,
      ...(needsToken ? { needsToken: true } : {}),
      ...(warning ? { warning } : {}),
      nextPollAt: nextDhanPoll(now, tokenExpiresAt),
    };
  },
};
