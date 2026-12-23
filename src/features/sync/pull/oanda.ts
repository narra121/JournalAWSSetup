import { send } from './http';
import { TokenError, TransientError, type Connector, type OandaCredential, type PollResult, type PullDeps } from './types';

/** Fixed hosts per environment; nothing from a request ever becomes a URL. */
const HOSTS = { practice: 'https://api-fxpractice.oanda.com', live: 'https://api-fxtrade.oanda.com' } as const;
const POLL_MS = 15 * 60_000;
const LOT = 100_000;
const COMMODITY_BASES = new Set(['XAU', 'XAG', 'XPT', 'XPD', 'XCU', 'BCO', 'WTICO', 'NATGAS', 'CORN', 'SOYBN', 'SUGAR', 'WHEAT']);

const headers = (token: string) => ({ Authorization: `Bearer ${token}`, 'Accept-Datetime-Format': 'RFC3339' });

async function get(deps: PullDeps, env: OandaCredential['environment'], token: string, path: string): Promise<any> {
  const r = await send(deps, 'OANDA', `${HOSTS[env]}${path}`, headers(token));
  if (r.status === 401 || r.status === 403) throw new TokenError('OANDA rejected the API token. Paste a new one.');
  if (r.status < 200 || r.status > 299) throw Object.assign(new TransientError(`OANDA answered ${r.status}. Will retry.`), { status: r.status });
  return r.json;
}

/** The account ids a token can use. */
export async function oandaAccounts(token: string, env: OandaCredential['environment'], deps: PullDeps): Promise<string[]> {
  const body = await get(deps, env, token, '/v3/accounts');
  return (body?.accounts ?? []).map((a: { id: string }) => a.id);
}

export async function oandaSummary(cred: OandaCredential, deps: PullDeps): Promise<{ currency: string | null; alias: string | null }> {
  const body = await get(deps, cred.environment, cred.token, `/v3/accounts/${encodeURIComponent(cred.accountId)}/summary`);
  return { currency: body?.account?.currency ?? null, alias: body?.account?.alias ?? null };
}

const num = (v: unknown): number => Number(v);
const idOf = (v: string | undefined): number => (v ? Number(v) : 0);

interface Opening {
  instrument: string;
  side: 'BUY' | 'SELL';
  price: number;
  time: string;
}

/** EUR_USD → EURUSD (the MT symbol the rest of TradeQut uses); other instruments only lose the underscore. */
const symbolOf = (instrument: string) => instrument.replace('_', '');
const isFxPair = (instrument: string) => /^[A-Z]{3}_[A-Z]{3}$/.test(instrument) && !COMMODITY_BASES.has(instrument.slice(0, 3));
const assetClassOf = (instrument: string) => (isFxPair(instrument) ? 'forex' : COMMODITY_BASES.has(instrument.split('_')[0]) ? 'commodity' : 'cfd');

const iso = (v: string) => new Date(Date.parse(v)).toISOString();

export const oandaConnector: Connector<OandaCredential> = {
  async poll({ state, credential, deps }): Promise<PollResult> {
    const now = deps.now();
    const sweeping = state.backfillFrom != null;
    const cursor = { ...(state.cursor ?? {}) };
    const from: string = (sweeping ? cursor.sweepId : cursor.lastTxId) ?? '1';
    const base = `/v3/accounts/${encodeURIComponent(credential.accountId)}`;
    const body = await get(deps, credential.environment, credential.token, `${base}/transactions/sinceid?id=${encodeURIComponent(from)}&type=ORDER_FILL`);
    const txs: Record<string, any>[] = Array.isArray(body?.transactions) ? body.transactions : [];

    if (txs.length === 0) {
      return {
        kind: 'closed',
        items: [],
        cursor: sweeping ? { lastTxId: String(Math.max(idOf(cursor.lastTxId), idOf(cursor.sweepId))) } : cursor,
        ...(sweeping ? { backfillDone: true } : {}),
        nextPollAt: new Date(now.getTime() + POLL_MS).toISOString(),
      };
    }

    const since = sweeping ? Date.parse(state.backfillFrom!) : -Infinity;
    const openings = new Map<string, Opening>();
    const missing: string[] = [];
    const items: Record<string, any>[] = [];
    let lastId = idOf(from);
    for (const tx of txs) {
      lastId = Math.max(lastId, idOf(tx.id));
      if (tx.type !== 'ORDER_FILL') continue;
      const opened = tx.tradeOpened;
      if (opened) openings.set(String(opened.tradeID), { instrument: tx.instrument, side: num(opened.units) > 0 ? 'BUY' : 'SELL', price: num(opened.price), time: iso(tx.time) });
      const closes: Record<string, any>[] = [...(tx.tradesClosed ?? []), ...(tx.tradeReduced ? [tx.tradeReduced] : [])];
      for (const close of closes) {
        if (Date.parse(tx.time) < since) continue;
        const id = String(close.tradeID);
        let open = openings.get(id);
        if (!open) {
          try {
            const t = (await get(deps, credential.environment, credential.token, `${base}/trades/${encodeURIComponent(id)}`))?.trade;
            if (t) openings.set(id, (open = { instrument: t.instrument, side: num(t.initialUnits) > 0 ? 'BUY' : 'SELL', price: num(t.price), time: iso(t.openTime) }));
          } catch (err) {
            if (!(err instanceof TransientError) || (err as any).status !== 404) throw err;
          }
        }
        if (!open) {
          missing.push(id);
          continue;
        }
        const units = Math.abs(num(close.units));
        const commission = Math.abs(num(tx.commission ?? 0)) * (units / Math.abs(num(tx.units)));
        const fx = isFxPair(open.instrument);
        const gef = Math.abs(num(close.guaranteedExecutionFee ?? 0));
        items.push({
          kind: 'closed',
          ref: `${id}-${tx.id}`,
          positionId: `${id}-${tx.id}`,
          symbol: symbolOf(open.instrument),
          side: open.side,
          volume: fx ? units / LOT : units,
          contractSize: fx ? LOT : 1,
          assetClass: assetClassOf(open.instrument),
          entryPrice: open.price,
          exitPrice: num(close.price),
          openTime: open.time,
          closeTime: iso(tx.time),
          grossProfit: num(close.realizedPL),
          commission: commission ? -commission : 0,
          swap: num(close.financing ?? 0),
          fee: gef ? -gef : 0,
          stopLoss: null,
          takeProfit: null,
        });
      }
    }
    return {
      kind: 'closed',
      items,
      cursor: sweeping ? { ...cursor, sweepId: String(lastId) } : { ...cursor, lastTxId: String(lastId) },
      more: true,
      ...(missing.length ? { warning: `Could not read the opening of OANDA trade ${missing.join(', ')}; its close was skipped.` } : {}),
      nextPollAt: now.toISOString(),
    };
  },
};
