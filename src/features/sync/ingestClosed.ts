import { importKey } from '../import/service';
import { findCandidate } from './candidates';
import type { Connection } from './connections';
import { heldIdOf, ItemError, closedItemToTrade, toStoredTrade } from './ingest';
import { getHeld, putHeld } from './held';
import { keyStates, saveKeyed, type Channel } from './ledger';
import { type ItemResult, mapConcurrently, refOf } from './results';

/** Results for CONTRACT §4 ClosedItems: ledger check, held lookup, possible-duplicate check, then one keyed save per new position. */
export async function processClosed(userId: string, conn: Connection & { accountId: string }, items: Record<string, any>[], channel: Channel = 'addon'): Promise<ItemResult[]> {
  const accountId = conn.accountId;
  const out: ItemResult[] = items.map((raw) => ({ ref: refOf(raw), status: 'rejected' as const }));
  const parsed: { i: number; key: string; trade: ReturnType<typeof closedItemToTrade> }[] = [];
  items.forEach((raw, i) => {
    try {
      if (raw.kind !== 'closed') throw new ItemError(`${conn.platform} sends closed positions (kind "closed")`);
      const trade = closedItemToTrade(raw, conn.platform);
      parsed.push({ i, trade, key: importKey(accountId, trade) });
    } catch (err) {
      if (!(err instanceof ItemError)) throw err;
      out[i] = { ref: refOf(raw), status: 'rejected', error: err.message };
    }
  });

  const states = await keyStates(userId, parsed.map((p) => p.key));
  await mapConcurrently(parsed, 5, async ({ i, key, trade }) => {
    const ref = out[i].ref;
    const known = states.get(key);
    if (known) {
      out[i] = { ref, status: known.state === 'active' ? 'duplicate' : 'deleted_earlier', tradeId: known.tradeId };
      return;
    }
    const heldId = heldIdOf(key);
    if (await getHeld(userId, heldId)) {
      out[i] = { ref, status: 'held' };
      return;
    }
    const candidate = await findCandidate(userId, accountId, trade, [conn.platform]);
    if (candidate) {
      await putHeld(userId, { heldId, accountId, connectionRef: conn.connectionRef, reason: 'possible_duplicate', trade, candidateTradeId: candidate, keys: [key], channel });
      out[i] = { ref, status: 'held' };
      return;
    }
    const res = await saveKeyed(userId, toStoredTrade(userId, accountId, trade, key), [key], channel);
    out[i] = res.status === 'created' ? { ref, status: 'created', tradeId: res.tradeId } : { ref, status: res.status, ...(res.tradeId ? { tradeId: res.tradeId } : {}) };
  });
  return out;
}
