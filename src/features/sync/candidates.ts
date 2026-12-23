import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../shared/dynamo';
import { loadFullRecords } from '../../shared/tradeRecords';
import { toTradeRow, type TradeRow } from '../trades-repo';

/** CONTRACT §4: a live trade this close in open time may be the same trade under another route. */
export const POSSIBLE_DUPLICATE_WINDOW_MS = 120_000;

/** What a possible-duplicate check compares; both NormalizedTrade and an ingest conversion fit. */
export interface TradeShape {
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  openDate: string;
}

/** The id namespace of a ledger key (`imp|<acct>|<source>|…`, `fill|<acct>|<broker>|…`). */
const namespaceOf = (key: string): string => key.split('|')[2] ?? '';

/**
 * A candidate is a possible duplicate when symbol, side and quantity match, it opened within the window, and none of its
 * ledger keys come from the namespaces the new trade's keys come from (a trade of that route would have matched by key).
 */
export function isPossibleDuplicate(t: TradeShape, row: TradeRow, namespaces: string[]): boolean {
  if (row.symbol.toUpperCase() !== t.symbol.toUpperCase() || row.side !== t.side) return false;
  if (Math.abs(row.quantity - t.quantity) > 1e-6) return false;
  if (Math.abs(Date.parse(row.openDate) - Date.parse(t.openDate)) > POSSIBLE_DUPLICATE_WINDOW_MS) return false;
  return !(row.ingestKeys ?? []).some((k) => namespaces.includes(namespaceOf(k)));
}

/** The id of a live trade of the account that is a possible duplicate of `t` (CONTRACT �4), or undefined. */
export async function findCandidate(userId: string, accountId: string, t: TradeShape, namespaces: string[]): Promise<string | undefined> {
  const at = Date.parse(t.openDate);
  const r = await ddb.send(
    new QueryCommand({
      TableName: process.env.TRADES_TABLE!,
      IndexName: 'trades-by-date-gsi',
      KeyConditionExpression: 'userId = :u AND #od BETWEEN :a AND :b',
      ExpressionAttributeNames: { '#od': 'openDate' },
      ExpressionAttributeValues: { ':u': userId, ':a': new Date(at - POSSIBLE_DUPLICATE_WINDOW_MS).toISOString(), ':b': new Date(at + POSSIBLE_DUPLICATE_WINDOW_MS).toISOString() },
    }),
  );
  const rows = r.Items ?? [];
  if (!rows.length) return undefined;
  const full = await loadFullRecords(userId, rows);
  return [...full.values()].filter((it) => !it.deletedAt && it.accountId === accountId).map(toTradeRow).find((row) => isPossibleDuplicate(t, row, namespaces))?.id;
}
