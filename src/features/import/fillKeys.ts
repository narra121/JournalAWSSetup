import { fillKey } from '../sync/ledger';
import type { Episode } from './roundtrip';
import { istDate } from './table';

const INDIAN_BROKERS = new Set(['zerodha', 'dhan', 'upstox', 'angelone', 'groww']);

/** The day a fill belongs to in its ledger key (CONTRACT §1): IST for Indian brokers, UTC otherwise. */
export const tradingDay = (broker: string, time: string): string => (INDIAN_BROKERS.has(broker) ? istDate(time) : time.slice(0, 10));

/**
 * Ledger keys of each episode's fills. A fill that reverses a position is in two episodes; its first episode owns the
 * plain key and each later one gets `~<n>`, so every episode has keys of its own and a rebuild of the same fills repeats them.
 */
export function episodeFillKeys(episodes: Episode[], accountId: string, broker: string, timeOf: Map<string, string>): string[][] {
  const seen = new Map<string, number>();
  return episodes.map((e) =>
    e.fillIds.map((id) => {
      const n = seen.get(id) ?? 0;
      seen.set(id, n + 1);
      const key = fillKey(accountId, broker, tradingDay(broker, timeOf.get(id) ?? e.openTime), id);
      return n ? `${key}~${n + 1}` : key;
    }),
  );
}
