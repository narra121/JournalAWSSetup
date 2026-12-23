import { isPossibleDuplicate, POSSIBLE_DUPLICATE_WINDOW_MS } from '../sync/candidates';
import type { LedgerState } from '../sync/ledger';
import type { TradeSource } from '../trades-repo';
import { importKey, importKeyPrefix } from './service';
import type { NormalizedTrade } from './types';

export interface LedgerReader {
  keyStates(userId: string, keys: string[]): Promise<Map<string, { state: LedgerState; tradeId: string }>>;
}

export interface ExistingDeps {
  ledger?: LedgerReader;
  trades: TradeSource;
  /** `INGEST_BACKFILL_DONE`: once true the old idempotency index is no longer read. */
  backfillDone: boolean;
}

/**
 * Sets `duplicate`, `deletedEarlier` and `possibleDuplicateOf` on parsed trades from the ledger (and, until the backfill
 * has run, the old idempotency index). A fills trade is a duplicate when all its fill keys exist and a possible duplicate
 * of that trade when only some do.
 */
export async function markExisting(userId: string, accountId: string, trades: NormalizedTrade[], deps: ExistingDeps): Promise<{ duplicates: number; deletedEarlier: number }> {
  const primary = new Map(trades.map((t) => [t, importKey(accountId, t)]));
  const states = deps.ledger ? await deps.ledger.keyStates(userId, trades.flatMap((t) => [primary.get(t)!, ...(t.fillKeys ?? [])])) : new Map();
  const imported = deps.backfillDone ? new Set<string>() : await deps.trades.importedKeys(userId, accountId, importKeyPrefix(accountId));

  let duplicates = 0;
  let deletedEarlier = 0;
  for (const t of trades) {
    const own = states.get(primary.get(t)!);
    const fills = (t.fillKeys ?? []).map((k) => states.get(k)).filter((s): s is NonNullable<typeof s> => !!s);
    const allFills = !!t.fillKeys?.length && fills.length === t.fillKeys.length;
    const live = own?.state === 'active' || imported.has(primary.get(t)!) || (!own && allFills && fills.some((f) => f.state === 'active'));
    if (live) {
      t.duplicate = true;
      duplicates++;
    } else if (own || allFills) {
      t.deletedEarlier = true;
      deletedEarlier++;
    } else if (fills.length) t.possibleDuplicateOf = fills[0].tradeId;
  }

  const fresh = trades.filter((t) => !t.duplicate && !t.deletedEarlier && !t.possibleDuplicateOf);
  if (fresh.length) {
    const opens = fresh.map((t) => Date.parse(t.openDate));
    const from = new Date(Math.min(...opens) - POSSIBLE_DUPLICATE_WINDOW_MS).toISOString();
    const to = new Date(Math.max(...opens) + POSSIBLE_DUPLICATE_WINDOW_MS).toISOString();
    const existing = await deps.trades.loadTrades(userId, { from, to, accountId });
    if (!existing.truncated) {
      for (const t of fresh) {
        const ns = [t.importSource];
        const hit = existing.trades.find((row) => isPossibleDuplicate(t, row, ns));
        if (hit) t.possibleDuplicateOf = hit.id;
      }
    }
  }
  return { duplicates, deletedEarlier };
}
