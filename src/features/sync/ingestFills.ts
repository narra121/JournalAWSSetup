import { buildEpisodes } from '../import/roundtrip';
import { fillsToTrades, importKey } from '../import/service';
import { istDate } from '../import/table';
import { fillKey as plainFillKey } from './ledger';
import { tradingDay } from '../import/fillKeys';
import type { BrokerPlan, Fill, NormalizedTrade, SourceId } from '../import/types';
import { findCandidate } from './candidates';
import type { Connection } from './connections';
import { fillItemToFill, heldIdOf, ItemError, toStoredTrade } from './ingest';
import { getHeld, putHeld, type HeldReason } from './held';
import { deleteItems, keyStates, putItem, queryPrefix, saveKeyed, type Channel } from './ledger';
import { type ItemResult, type ItemStatus, mapConcurrently, refOf } from './results';

const BROKER_PLANS: readonly string[] = ['zerodha', 'dhan', 'upstox', 'angelone', 'groww'];

const openFillKey = (accountId: string, symbol: string, day: string, fillId: string) => `OPENFILL#${accountId}#${symbol.replace(/[#|]/g, '_')}#${day}#${fillId}`;
const openFillPrefix = (accountId: string, symbol: string) => `OPENFILL#${accountId}#${symbol.replace(/[#|]/g, '_')}#`;

/** Higher wins when one fill is reported by two episodes (a fill that reverses a position is in both). */
const RANK: ItemStatus[] = ['created', 'held', 'duplicate', 'deleted_earlier', 'orphan', 'open'];

const orphanTrade = (f: Fill, platform: string): NormalizedTrade => ({
  symbol: f.symbol, side: f.side, quantity: f.quantity, entryPrice: f.price, exitPrice: f.price, openDate: f.time, closeDate: f.time, outcome: 'BREAKEVEN', pnl: 0,
  stopLoss: null, takeProfit: null, tags: [], assetClass: f.assetClass, fees: 0, grossPnl: 0, externalId: `${platform}:${f.tradeId}`, importSource: platform as SourceId,
});

/**
 * Results for CONTRACT §4 FillItems (CONTRACT §4, DESIGN §5.3). Per symbol the new fills join the stored open fills
 * (`OPENFILL#` rows), `buildEpisodes` pairs them, and each flat-to-flat episode goes through the ledger.
 * A closing stock sale with no opening fill is an `orphan` once its IST day has ended; the builder reports it as
 * unmatched, which is the only case it can tell (a derivative sale from flat opens a short).
 */
export async function processFills(userId: string, conn: Connection & { accountId: string }, items: Record<string, any>[], now: Date, channel: Channel = 'addon'): Promise<ItemResult[]> {
  const { accountId, platform } = conn;
  // NinjaTrader mints the execution id whatever the data connection, so its keys match an Executions-file import (CONTRACT §10).
  const broker = platform === 'ninjatrader' ? 'ninjatrader' : conn.brokerServer.toLowerCase();
  const out: ItemResult[] = items.map((raw) => ({ ref: refOf(raw), status: 'rejected' as const }));
  const bySymbol = new Map<string, { i: number; fill: Fill }[]>();
  items.forEach((raw, i) => {
    try {
      if (raw.kind !== 'fill') throw new ItemError(`${platform} sends fills (kind "fill")`);
      // A pull connector marks a fill it cannot price; the item is rejected with this text.
      if (typeof raw.rejectReason === 'string') throw new ItemError(raw.rejectReason);
      const fill = fillItemToFill(raw);
      bySymbol.set(fill.symbol, [...(bySymbol.get(fill.symbol) ?? []), { i, fill }]);
    } catch (err) {
      if (!(err instanceof ItemError)) throw err;
      out[i] = { ref: refOf(raw), status: 'rejected', error: err.message };
    }
  });

  await mapConcurrently([...bySymbol], 3, async ([symbol, sent]) => {
    const status = new Map<string, ItemResult>();
    const set = (fillId: string, r: Omit<ItemResult, 'ref'>) => {
      const cur = status.get(fillId);
      if (!cur || RANK.indexOf(r.status) < RANK.indexOf(cur.status)) status.set(fillId, { ref: fillId, ...r });
    };

    const storedRows = await queryPrefix(userId, openFillPrefix(accountId, symbol));
    const byId = new Map<string, Fill>(storedRows.map((r) => [r.fill.tradeId, r.fill as Fill]));
    for (const { fill } of sent) if (!byId.has(fill.tradeId)) byId.set(fill.tradeId, fill);
    const sentIds = new Set(sent.map((x) => x.fill.tradeId));

    const plainKey = (f: Fill) => plainFillKey(accountId, broker, tradingDay(broker, f.time), f.tradeId);
    const plain = await keyStates(userId, [...byId.values()].map(plainKey));
    let pairing = [...byId.values()].filter((f) => {
      const st = plain.get(plainKey(f));
      if (st?.state !== 'discarded') return true;
      set(f.tradeId, { status: 'deleted_earlier' });
      return false;
    });
    let rt = buildEpisodes(pairing);

    // A fill sent again after the episode it closed was saved (its open rows are gone) pairs with nothing: it is a re-send, not an open position or an orphan.
    const stored = new Set(storedRows.map((r) => r.fill.tradeId as string));
    const resent = [...rt.openFillIds, ...rt.unmatchedFillIds].filter((id) => sentIds.has(id) && !stored.has(id) && plain.has(plainKey(byId.get(id)!)));
    if (resent.length) {
      for (const id of resent) {
        const st = plain.get(plainKey(byId.get(id)!))!;
        set(id, { status: st.state === 'active' ? 'duplicate' : 'deleted_earlier', tradeId: st.tradeId });
      }
      pairing = pairing.filter((f) => !resent.includes(f.tradeId));
      rt = buildEpisodes(pairing);
    }
    const trades = pairing.length ? fillsToTrades({ kind: 'fills', fills: pairing, skipped: 0, ...(BROKER_PLANS.includes(broker) ? { plan: broker as BrokerPlan } : {}) }, platform as SourceId, [], accountId, broker) : [];
    const keysOf = (t: NormalizedTrade) => [importKey(accountId, t), ...(t.fillKeys ?? [])];
    const states = await keyStates(userId, trades.flatMap(keysOf));

    for (const [n, ep] of rt.episodes.entries()) {
      const trade = trades[n];
      const keys = keysOf(trade);
      const [primary, ...fills] = keys;
      const present = fills.filter((k) => states.has(k));
      const decided = (key: string): Omit<ItemResult, 'ref'> => {
        const st = states.get(key)!;
        return { status: st.state === 'active' ? 'duplicate' : 'deleted_earlier', tradeId: st.tradeId };
      };
      const hold = async (reason: HeldReason, candidateTradeId: string | null): Promise<Omit<ItemResult, 'ref'>> => {
        const heldId = heldIdOf(primary);
        if (!(await getHeld(userId, heldId))) await putHeld(userId, { heldId, accountId, connectionRef: conn.connectionRef, reason, trade, candidateTradeId, keys, channel });
        return { status: 'held' };
      };

      let res: Omit<ItemResult, 'ref'>;
      if (fills.length && present.length === fills.length) {
        res = decided(present.find((k) => states.get(k)!.state === 'active') ?? present[0]);
      } else if (states.has(primary)) res = decided(primary);
      else if (present.length) res = await hold('overlap', states.get(present[0])!.tradeId);
      else if (await getHeld(userId, heldIdOf(primary))) res = { status: 'held' };
      else {
        const candidate = await findCandidate(userId, accountId, trade, [platform, broker]);
        if (candidate) res = await hold('possible_duplicate', candidate);
        else {
          const saved = await saveKeyed(userId, toStoredTrade(userId, accountId, trade, primary), keys, channel);
          res = saved.status === 'created' ? { status: 'created', tradeId: saved.tradeId } : { status: saved.status, ...(saved.tradeId ? { tradeId: saved.tradeId } : {}) };
        }
      }
      for (const id of ep.fillIds) set(id, res);
    }

    const today = istDate(now.toISOString());
    const stillOpen = new Set(rt.openFillIds);
    for (const id of rt.unmatchedFillIds) {
      const f = byId.get(id)!;
      if (istDate(f.time) >= today) {
        stillOpen.add(id);
        continue;
      }
      const key = plainKey(f);
      const heldId = heldIdOf(key);
      if (!(await getHeld(userId, heldId))) {
        await putHeld(userId, { heldId, accountId, connectionRef: conn.connectionRef, reason: 'orphan', trade: orphanTrade(f, platform), candidateTradeId: null, keys: [key], channel });
      }
      set(id, { status: 'orphan' });
    }
    for (const id of stillOpen) set(id, { status: 'open' });

    // Rows stay while any position of the symbol is open: a later rebuild needs every fill of it, closed episodes included.
    const keep = stillOpen.size > 0 ? pairing.filter((f) => !rt.unmatchedFillIds.includes(f.tradeId) || stillOpen.has(f.tradeId)) : [];
    const wantedKeys = new Set(keep.map((f) => openFillKey(accountId, symbol, tradingDay(broker, f.time), f.tradeId)));
    const storedKeys = new Set(storedRows.map((r) => r.key as string));
    await mapConcurrently(keep.filter((f) => !storedKeys.has(openFillKey(accountId, symbol, tradingDay(broker, f.time), f.tradeId))), 5, (f) =>
      putItem({ userId, key: openFillKey(accountId, symbol, tradingDay(broker, f.time), f.tradeId), accountId, symbol, fill: f, createdAt: now.toISOString() }),
    );
    await deleteItems(userId, [...storedKeys].filter((k) => !wantedKeys.has(k)));

    for (const { i, fill } of sent) out[i] = { ...(status.get(fill.tradeId) ?? { status: 'rejected' as const, error: 'The fill could not be paired' }), ref: out[i].ref };
  });
  return out;
}


