export type ItemStatus = 'created' | 'duplicate' | 'deleted_earlier' | 'held' | 'rejected' | 'open' | 'orphan';

/** One entry of `data.results` (CONTRACT §4). */
export interface ItemResult {
  ref: string;
  status: ItemStatus;
  tradeId?: string;
  error?: string;
}

export const refOf = (raw: Record<string, any>): string => String(raw?.ref ?? raw?.positionId ?? raw?.fillId ?? '');

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function mapConcurrently<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}
