import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { Context } from 'hono';
import { v4 as uuid } from 'uuid';
import type { AppEnv } from '../../app/types';
import { normalizeCurrency } from '../../shared/currency';
import { ddb } from '../../shared/dynamo';
import { loadFullRecords } from '../../shared/tradeRecords';
import { fail } from '../http';
import { listConnections, type Connection } from './connections';

export const HISTORY = ['all', 'last_30_days', 'from_last_imported', 'from_date'] as const;
export type History = (typeof HISTORY)[number];
const DAY = 86_400_000;
export const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

export const syncBrokerAccountOf = (c: Pick<Connection, 'brokerServer' | 'brokerAccount'>) => `${c.brokerServer.toLowerCase()}|${c.brokerAccount}`;

/** Newest open date among the account's keyed (imported) trades; the idempotency index holds live trades only. */
async function newestImportedOpenDate(userId: string, accountId: string): Promise<string | undefined> {
  const ids: Record<string, any>[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: process.env.TRADES_TABLE!,
        IndexName: 'user-idempotency-gsi',
        KeyConditionExpression: 'userId = :u AND begins_with(idempotencyKey, :p)',
        ExpressionAttributeValues: { ':u': userId, ':p': `imp|${accountId}|` },
        ExclusiveStartKey: startKey,
      }),
    );
    ids.push(...(r.Items ?? []));
    startKey = r.LastEvaluatedKey;
  } while (startKey);
  const full = await loadFullRecords(userId, ids);
  return [...full.values()].map((t) => String(t.openDate)).sort().at(-1);
}

async function backfillFromFor(userId: string, accountId: string, history: History, fromDate: string | undefined, now: Date): Promise<string> {
  if (history === 'all') return '1970-01-01T00:00:00Z';
  if (history === 'last_30_days') return new Date(now.getTime() - 30 * DAY).toISOString();
  if (history === 'from_date') return `${fromDate}T00:00:00Z`;
  return (await newestImportedOpenDate(userId, accountId)) ?? new Date(now.getTime() - 7 * DAY).toISOString();
}

/**
 * CONTRACT §12.2: a Rithmic account is synced by one source. 409 when another bound connection (`rithmicPullOnly`: another bound Rithmic pull connection)
 * already holds the same `brokerServer|brokerAccount` as `broker`; the connection being (re)connected itself does not count.
 */
export async function sourceConflict(c: Context<AppEnv>, userId: string, broker: Pick<Connection, 'connectionRef' | 'brokerServer' | 'brokerAccount'>, rithmicPullOnly = false): Promise<Response | null> {
  const key = syncBrokerAccountOf(broker);
  const other = (await listConnections(userId)).find((o) => o.status === 'bound' && o.connectionRef !== broker.connectionRef && syncBrokerAccountOf(o) === key && (!rithmicPullOnly || (o.route === 'pull' && o.platform === 'rithmic')));
  return other ? fail(c, 409, 'SOURCE_ALREADY_SYNCING', `This account is already synced through ${other.platform}. Disconnect that connection first.`, { platform: other.platform }) : null;
}

export const notFound = (c: Context<AppEnv>, what: string) => fail(c, 404, 'NOT_FOUND', `We couldn't find that ${what}.`);

/** The checks every request that binds a broker account to a TradeQut account shares (bind and pull connect). */
export function bindingRequestProblem(body: Record<string, unknown> | null): string | null {
  const { accountId, newAccountName, history, fromDate } = body ?? {};
  const hasAccount = typeof accountId === 'string' && accountId.length > 0;
  const hasName = typeof newAccountName === 'string' && newAccountName.trim().length > 0 && newAccountName.length <= 100;
  if (hasAccount === hasName) return 'Send exactly one of accountId or newAccountName (up to 100 characters).';
  if (!HISTORY.includes(history as History)) return `history must be one of ${HISTORY.join(', ')}.`;
  if (history === 'from_date' && !isDate(fromDate)) return 'fromDate must be a date like 2026-12-01.';
  return null;
}

export type Binding = { accountId: string; accountName: string; backfillFrom: string } | { response: Response };

/**
 * Binds the broker account to an existing TradeQut account (stored as `syncBrokerAccount`) or to a new one, and works out
 * `backfillFrom` for the chosen history. The body has passed `bindingRequestProblem`.
 */
export async function resolveBinding(
  c: Context<AppEnv>,
  userId: string,
  broker: Pick<Connection, 'brokerServer' | 'brokerAccount' | 'brokerName' | 'accountCurrency'>,
  body: Record<string, unknown>,
  now: Date,
): Promise<Binding> {
  const { accountId, newAccountName, history, fromDate } = body;
  const sync = syncBrokerAccountOf(broker);
  const table = process.env.ACCOUNTS_TABLE!;

  let targetId: string;
  let accountName: string;
  if (typeof accountId === 'string' && accountId.length > 0) {
    const acct = (await ddb.send(new GetCommand({ TableName: table, Key: { userId, accountId } }))).Item;
    if (!acct) return { response: notFound(c, 'account') };
    if (acct.syncBrokerAccount && acct.syncBrokerAccount !== sync) {
      return { response: fail(c, 409, 'BROKER_ACCOUNT_CONFLICT', `This account already syncs ${String(acct.syncBrokerAccount).replace('|', ' ')}. Pick another account or create a new one.`) };
    }
    try {
      await ddb.send(
        new UpdateCommand({
          TableName: table,
          Key: { userId, accountId },
          UpdateExpression: 'SET #sync = :sync, #updatedAt = :now',
          ConditionExpression: 'attribute_not_exists(#sync) OR #sync = :sync',
          ExpressionAttributeNames: { '#sync': 'syncBrokerAccount', '#updatedAt': 'updatedAt' },
          ExpressionAttributeValues: { ':sync': sync, ':now': now.toISOString() },
        }),
      );
    } catch (err: any) {
      if (err?.name === 'ConditionalCheckFailedException') return { response: fail(c, 409, 'BROKER_ACCOUNT_CONFLICT', 'This account already syncs a different broker account. Pick another account or create a new one.') };
      throw err;
    }
    targetId = accountId;
    accountName = acct.name;
  } else {
    targetId = uuid();
    accountName = (newAccountName as string).trim();
    const at = now.toISOString();
    await ddb.send(
      new PutCommand({
        TableName: table,
        Item: {
          userId, accountId: targetId, name: accountName, broker: broker.brokerName ?? broker.brokerServer, type: 'personal', status: 'active', balance: 0, initialBalance: 0,
          currency: normalizeCurrency(broker.accountCurrency ?? 'USD') ?? 'USD', notes: null, tradeCount: 0, syncBrokerAccount: sync, createdAt: at, updatedAt: at,
        },
      }),
    );
  }
  return { accountId: targetId, accountName, backfillFrom: await backfillFromFor(userId, targetId, history as History, fromDate as string | undefined, now) };
}
