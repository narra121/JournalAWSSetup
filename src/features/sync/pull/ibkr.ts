import { toUtcIsoInZone } from '../../import/table';
import { addDays, send } from './http';
import { TokenError, TransientError, type Connector, type IbkrCredential, type PollResult, type PullDeps } from './types';

const BASE = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
const USER_AGENT = 'TradeQut/1.0';
/** Flex dateTime has no zone in the statement; US Eastern is assumed (UNVERIFIED). */
const FLEX_ZONE = 'America/New_York';
const MAX_DAYS = 365;
const SLICE_DAYS = 31;
const PENDING_MAX_MS = 30 * 60_000;
const RETRY_MS = 5 * 60_000;
const DAILY_UTC_MINUTES = 9 * 60 + 30;
const GENERATE_WAIT_MS = 3000;

const ASSET_CLASS: Record<string, string> = { STK: 'stock', OPT: 'options', FOP: 'options', FUT: 'futures', CASH: 'forex', CFD: 'cfd', CMDTY: 'commodity', CRYPTO: 'crypto' };

/** Errors that mean the pasted token or query ID must be replaced. */
const REFUSED: Record<string, string> = {
  '1012': 'IBKR says the Flex token has expired. Paste a new token.',
  '1013': 'The Flex token is restricted to another IP address. Remove the IP restriction on the token in Client Portal.',
  '1014': 'IBKR says the Flex query ID is invalid.',
  '1015': 'IBKR says the Flex token is invalid.',
};
/** 1020 is IBKR's answer to a malformed token, so it refuses a pasted one; on a poll the token already passed, so it is retried. */
const REFUSED_ON_VERIFY: Record<string, string> = { ...REFUSED, '1020': 'IBKR could not validate the request. Check the Flex token and query ID.' };
/** "Try again shortly" answers to GetStatement: the statement exists but is not ready. */
const NOT_READY = new Set(['1001', '1004', '1005', '1006', '1007', '1008', '1009', '1019', '1021']);

const ymd = (date: string) => date.replace(/-/g, '');
const unescapeXml = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = unescapeXml(m[2] ?? m[3] ?? '');
  return out;
}

const isoDate = (v: string | undefined): string | undefined => {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(v ?? '');
  return m ? `${m[1]}-${m[2]}-${m[3]}` : undefined;
};

function flexTime(v: string | undefined): string | undefined {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})[;,T ]\s*(\d{2}):?(\d{2}):?(\d{2})$/.exec((v ?? '').trim());
  return m ? toUtcIsoInZone({ y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] }, FLEX_ZONE) : undefined;
}

export interface ParsedFlex {
  items: Record<string, any>[];
  /** Rows of this account that were cancels or an unsupported class. */
  skipped: number;
  /** Accounts the statement covers. */
  accounts: string[];
}

/** Execution rows of one account from a Flex statement → CONTRACT §4 FillItems, oldest first. */
export function parseFlexTrades(xml: string, accountId: string): ParsedFlex {
  const accounts = new Set<string>();
  for (const m of xml.matchAll(/<FlexStatement\b([^>]*)>/g)) {
    const id = attrs(m[1]).accountId;
    if (id) accounts.add(id);
  }
  const items: Record<string, any>[] = [];
  let skipped = 0;
  for (const m of xml.matchAll(/<Trade\b([^>]*?)\/?>/g)) {
    const a = attrs(m[1]);
    if (a.accountId) accounts.add(a.accountId);
    if (a.accountId && a.accountId !== accountId) continue;
    if (a.levelOfDetail && a.levelOfDetail !== 'EXECUTION') continue;
    const assetClass = ASSET_CLASS[a.assetCategory];
    const time = flexTime(a.dateTime);
    if (!assetClass || (a.buySell !== 'BUY' && a.buySell !== 'SELL') || !time) {
      skipped++;
      continue;
    }
    const id = a.tradeID || a.ibExecID || '';
    const multiplier = Number(a.multiplier);
    const commission = Number(a.ibCommission);
    const putCall = a.putCall === 'C' ? 'call' : a.putCall === 'P' ? 'put' : undefined;
    const expiry = isoDate(a.expiry);
    items.push({
      kind: 'fill',
      ref: id,
      fillId: id,
      ...(a.ibOrderID ? { orderId: a.ibOrderID } : {}),
      symbol: (assetClass === 'forex' ? a.symbol.replace('.', '') : a.symbol).replace(/\s+/g, ' ').trim(),
      ...(a.exchange && a.exchange.length <= 20 ? { exchange: a.exchange } : {}),
      side: a.buySell,
      quantity: Math.abs(Number(a.quantity)),
      price: Number(a.tradePrice),
      time,
      assetClass,
      ...(multiplier > 1 ? { contractMultiplier: multiplier } : {}),
      ...(a.underlyingSymbol ? { underlying: a.underlyingSymbol } : {}),
      ...(putCall ? { optionType: putCall } : {}),
      ...(putCall && a.strike ? { strike: Number(a.strike) } : {}),
      ...(putCall && expiry ? { expiry } : {}),
      ...(commission < 0 ? { fee: -commission } : {}),
    });
  }
  items.sort((x, y) => (x.time < y.time ? -1 : x.time > y.time ? 1 : x.fillId < y.fillId ? -1 : 1));
  return { items, skipped, accounts: [...accounts] };
}

/** Daily at 09:30 UTC, after the US trading day's statement is built. */
export function nextIbkrPoll(now: Date): string {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAILY_UTC_MINUTES * 60_000);
  return (today > now ? today : new Date(today.getTime() + 86_400_000)).toISOString();
}

const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

/** A refused credential or a vendor error from a Status/ErrorCode answer; returns the reply when it is a success. */
function checked(xml: string, whenNotReady?: 'pending', refused = REFUSED): { ready: boolean; code?: string } {
  const code = tag(xml, 'ErrorCode');
  if (!code && tag(xml, 'Status') !== 'Fail') return { ready: true, code: tag(xml, 'ReferenceCode') };
  if (refused[code ?? '']) throw new TokenError(refused[code!]);
  if (whenNotReady && NOT_READY.has(code ?? '')) return { ready: false };
  throw new TransientError(`IBKR: ${(tag(xml, 'ErrorMessage') ?? `error ${code}`).slice(0, 200)}`);
}

const qs = (t: string, q: string, extra = '') => `t=${encodeURIComponent(t)}&q=${encodeURIComponent(q)}&v=3${extra}`;
const headers = { 'User-Agent': USER_AGENT };

async function sendRequest(cred: IbkrCredential, deps: PullDeps, from: string, to: string, refused = REFUSED): Promise<string> {
  const r = await send(deps, 'IBKR', `${BASE}/SendRequest?${qs(cred.token, cred.queryId, `&fd=${ymd(from)}&td=${ymd(to)}`)}`, headers);
  const c = checked(r.text, undefined, refused);
  if (!c.code) throw new TransientError('IBKR returned no reference code. Will retry.');
  return c.code;
}

/** The statement XML, or null while IBKR is still building it. */
async function getStatement(cred: IbkrCredential, deps: PullDeps, code: string): Promise<string | null> {
  const r = await send(deps, 'IBKR', `${BASE}/GetStatement?${qs(cred.token, code)}`, headers);
  if (!checked(r.text, 'pending').ready) return null;
  if (!/<FlexQueryResponse[\s>]|<FlexStatement[\s>]/.test(r.text)) throw new TransientError('IBKR returned no statement. Will retry.');
  return r.text;
}

/** SendRequest only: proves the token and query ID without waiting for a statement. */
/** `strict` also refuses 1020 (a malformed pasted token); a stored token that already passed connect is checked with `strict` false. */
export async function verifyIbkr(cred: IbkrCredential, deps: PullDeps, strict = true): Promise<void> {
  const today = deps.now().toISOString().slice(0, 10);
  await sendRequest(cred, deps, addDays(today, -1), today, strict ? REFUSED_ON_VERIFY : REFUSED);
}

export const ibkrConnector: Connector<IbkrCredential> = {
  async poll({ state, credential, deps }): Promise<PollResult> {
    const now = deps.now();
    const today = now.toISOString().slice(0, 10);
    const sweeping = state.backfillFrom != null;
    const rest = { ...(state.cursor ?? {}) };
    delete rest.pending;

    let pending = state.cursor?.pending as { code: string; from: string; to: string; at: string } | undefined;
    if (pending && now.getTime() - Date.parse(pending.at) > PENDING_MAX_MS) pending = undefined;
    if (!pending) {
      const floor = addDays(today, -MAX_DAYS);
      const start = sweeping ? state.cursor?.sweepFrom ?? state.backfillFrom!.slice(0, 10) : state.cursor?.from ? addDays(state.cursor.from, -1) : addDays(today, -7);
      const from = start < floor ? floor : start;
      const to = sweeping && addDays(from, SLICE_DAYS - 1) < today ? addDays(from, SLICE_DAYS - 1) : today;
      pending = { code: await sendRequest(credential, deps, from, to), from, to, at: now.toISOString() };
      await deps.sleep?.(GENERATE_WAIT_MS);
    }

    const xml = await getStatement(credential, deps, pending.code);
    if (xml == null) return { kind: 'fills', items: [], cursor: { ...rest, pending }, nextPollAt: new Date(now.getTime() + RETRY_MS).toISOString() };

    const parsed = parseFlexTrades(xml, state.brokerAccount);
    const warning = !parsed.items.length && parsed.accounts.length && !parsed.accounts.includes(state.brokerAccount) ? `The Flex query returned account ${parsed.accounts.join(', ')}, not ${state.brokerAccount}.` : undefined;
    const more = sweeping && pending.to < today;
    return {
      kind: 'fills',
      items: parsed.items,
      cursor: more ? { sweepFrom: addDays(pending.to, 1) } : { from: pending.to },
      ...(more ? { more: true } : {}),
      ...(sweeping && !more ? { backfillDone: true } : {}),
      ...(warning ? { warning } : {}),
      nextPollAt: more ? now.toISOString() : nextIbkrPoll(now),
    };
  },
};
