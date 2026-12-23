// Ledger keys an existing Trades item stands for (CONTRACT §1, §7 backfill). Pure; used by scripts/backfill-ingest-ledger.mjs.
export const FILL_SOURCES = ['zerodha', 'dhan', 'upstox', 'angelone', 'groww'];
const IST_OFFSET_MS = 330 * 60_000;

/** The trading day of a fill in a ledger key: IST for the Indian fill sources. */
export const tradingDay = (source, iso) => (FILL_SOURCES.includes(source) ? new Date(Date.parse(iso) + IST_OFFSET_MS) : new Date(Date.parse(iso))).toISOString().slice(0, 10);

/** The Trades GSI stores `<key>-<accountId>`; the ledger key has no suffix. */
export const stripAccountSuffix = (key, accountId) => {
  const suffix = `-${accountId || '-1'}`;
  return key.endsWith(suffix) ? key.slice(0, -suffix.length) : key;
};

/** `[{ key, state: 'active'|'deleted', tradeId }]` for one stored trade: its idempotency keys and the first and last fill keys of a fills episode. */
export function ledgerKeysOf(t) {
  const state = t.deletedAt ? 'deleted' : 'active';
  const out = [];
  if (t.idempotencyKey) out.push({ key: stripAccountSuffix(t.idempotencyKey, t.accountId), state, tradeId: t.tradeId });
  if (t.deletedIdempotencyKey) out.push({ key: stripAccountSuffix(t.deletedIdempotencyKey, t.accountId), state: 'deleted', tradeId: t.tradeId });
  const parts = typeof t.externalId === 'string' ? t.externalId.split(':') : [];
  if (FILL_SOURCES.includes(t.importSource) && parts.length === 3 && parts[0] === t.importSource && t.accountId && t.accountId !== '-1' && t.openDate && t.closeDate) {
    const fill = (id, at) => `fill|${t.accountId}|${t.importSource}|${tradingDay(t.importSource, at)}|${id}`;
    out.push({ key: fill(parts[1], t.openDate), state, tradeId: t.tradeId }, { key: fill(parts[2], t.closeDate), state, tradeId: t.tradeId });
  }
  return out;
}

/** Adds entries to `map` (`<userId>\u0000<key>` -> entry); a key held by a live trade stays active even when a deleted trade has it too. */
export function mergeKeys(map, userId, entries) {
  let conflicts = 0;
  for (const e of entries) {
    const id = `${userId}\u0000${e.key}`;
    const cur = map.get(id);
    if (!cur) map.set(id, { userId, ...e });
    else if (cur.state !== e.state) {
      conflicts++;
      if (e.state === 'active') map.set(id, { userId, ...e });
    }
  }
  return conflicts;
}
