import { importKey } from '../import/service';
import type { NormalizedTrade } from '../import/types';
import { deleteItems, getItem, putItem, queryPrefix, saveKeyed, setKeysState, type Channel } from './ledger';
import { toStoredTrade } from './ingest';

export type HeldReason = 'possible_duplicate' | 'overlap' | 'orphan';

/** The stored `HELD#<heldId>` item (CONTRACT §1, §6). `keys` are the ledger keys the trade would own. */
export interface HeldRow {
  userId: string;
  key: string;
  heldId: string;
  accountId: string;
  connectionRef: string | null;
  reason: HeldReason;
  trade: NormalizedTrade;
  candidateTradeId: string | null;
  keys: string[];
  channel: Channel;
  createdAt: string;
}

export const heldKey = (heldId: string) => `HELD#${heldId}`;

export const getHeld = async (userId: string, heldId: string): Promise<HeldRow | undefined> => (await getItem(userId, heldKey(heldId))) as HeldRow | undefined;
export const listHeld = async (userId: string): Promise<HeldRow[]> => ((await queryPrefix(userId, 'HELD#')) as HeldRow[]).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

export async function putHeld(userId: string, row: Omit<HeldRow, 'userId' | 'key' | 'createdAt'>): Promise<void> {
  await putItem({ ...row, userId, key: heldKey(row.heldId), createdAt: new Date().toISOString() });
}

export const toHeldView = (r: HeldRow, accountName: string | null) => ({
  heldId: r.heldId, accountId: r.accountId, accountName, connectionRef: r.connectionRef, reason: r.reason, trade: r.trade, candidateTradeId: r.candidateTradeId, createdAt: r.createdAt,
});

export type KeepResult = { tradeId: string } | { error: 'NOT_KEEPABLE' };

/**
 * Creates the held trade with its ledger keys as active (keys that already exist stay with their trade), then removes the row.
 * An orphan closing fill has no opening on record, so there is no whole trade to keep.
 */
export async function keepHeld(userId: string, row: HeldRow): Promise<KeepResult> {
  if (row.reason === 'orphan') return { error: 'NOT_KEEPABLE' };
  const item = toStoredTrade(userId, row.accountId, { ...row.trade }, importKey(row.accountId, row.trade));
  const res = await saveKeyed(userId, item, row.keys, row.channel, { skipExisting: true });
  await deleteItems(userId, [heldKey(row.heldId)]);
  return { tradeId: res.tradeId ?? item.tradeId };
}

/** Writes the keys as discarded (a re-send then answers `deleted_earlier`), then removes the row. */
export async function discardHeld(userId: string, row: HeldRow): Promise<void> {
  await setKeysState(userId, row.keys, 'discarded', undefined, row.channel);
  await deleteItems(userId, [heldKey(row.heldId)]);
}
