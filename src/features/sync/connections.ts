import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../shared/dynamo';
import { getItem, getItems, queryPrefix } from './ledger';
import { connectionRefOf, type ConnPlatform, type Platform } from './ingest';
import type { SealedCredential } from './pull/crypto';

export type ConnectionStatus = 'pending' | 'bound' | 'ignored' | 'disconnected';
export interface Counters {
  received: number;
  created: number;
  duplicates: number;
  held: number;
  rejected: number;
}

/** The stored `CONN#<ref>` item (CONTRACT §1, §5). */
export interface Connection {
  userId: string;
  key: string;
  connectionRef: string;
  platform: ConnPlatform;
  brokerServer: string;
  brokerAccount: string;
  brokerName: string | null;
  accountCurrency: string | null;
  status: ConnectionStatus;
  accountId: string | null;
  accountName: string | null;
  firstSeenAt: string;
  lastHeartbeatAt: string;
  addonVersion: string;
  backfillFrom: string | null;
  counters: Counters;
  lastError: string | null;
  /** Server-pull connections only (src/features/sync/pull). */
  route?: 'pull';
  needsToken?: boolean;
  tokenExpiresAt?: string | null;
  lastSyncAt?: string | null;
  /** Rithmic pull connections: the connect-point id; not secret. */
  gateway?: string;
  lastPolledAt?: string | null;
  failCount?: number;
  cursor?: Record<string, any> | null;
  /** The sealed credential; never part of a view. */
  cred?: SealedCredential;
  /** Both set while the connection is polled: the sparse `pull-due-gsi` key. */
  pullShard?: 'pull';
  nextPollAt?: string;
}

export interface Heartbeat {
  platform: Platform;
  addonVersion: string;
  brokerServer: string;
  brokerAccount: string;
  brokerName?: string;
  accountCurrency?: string;
  serverUtcOffsetMin?: number;
}

const connKey = (ref: string) => `CONN#${ref}`;
const table = () => process.env.INGEST_TABLE!;

export const toConnectionView = (c: Connection) => ({
  connectionRef: c.connectionRef, platform: c.platform, brokerServer: c.brokerServer, brokerAccount: c.brokerAccount,
  brokerName: c.brokerName ?? null, accountCurrency: c.accountCurrency ?? null, status: c.status, accountId: c.accountId ?? null,
  accountName: c.accountName ?? null, firstSeenAt: c.firstSeenAt, lastHeartbeatAt: c.lastHeartbeatAt, addonVersion: c.addonVersion,
  backfillFrom: c.backfillFrom ?? null, counters: c.counters, lastError: c.lastError ?? null,
  ...(c.route === 'pull' ? { route: 'pull' as const, needsToken: c.needsToken ?? false, tokenExpiresAt: c.tokenExpiresAt ?? null, lastSyncAt: c.lastSyncAt ?? null, ...(c.gateway ? { gateway: c.gateway } : {}) } : {}),
});

/** Creates the connection as pending on the first sight of its platform, server and account; every call refreshes the heartbeat. */
export async function recordHeartbeat(userId: string, hb: Heartbeat): Promise<Connection> {
  const ref = connectionRefOf(hb.platform, hb.brokerServer, hb.brokerAccount);
  const now = new Date().toISOString();
  const optional: [string, unknown][] = [['brokerName', hb.brokerName], ['accountCurrency', hb.accountCurrency], ['serverUtcOffsetMin', hb.serverUtcOffsetMin]];
  const given = optional.filter(([, v]) => v !== undefined);
  const always: [string, string][] = [
    ['connectionRef', ':ref'], ['platform', ':platform'], ['brokerServer', ':server'], ['brokerAccount', ':account'], ['lastHeartbeatAt', ':now'], ['addonVersion', ':version'],
    ['firstSeenAt', 'if_not_exists(#firstSeenAt, :now)'], ['status', 'if_not_exists(#status, :pending)'], ['counters', 'if_not_exists(#counters, :zero)'],
    ['backfillFrom', 'if_not_exists(#backfillFrom, :null)'], ['accountId', 'if_not_exists(#accountId, :null)'], ['accountName', 'if_not_exists(#accountName, :null)'], ['lastError', 'if_not_exists(#lastError, :null)'],
    ...given.map(([k]): [string, string] => [k, `:${k}`]),
  ];
  const r = await ddb.send(
    new UpdateCommand({
      TableName: table(),
      Key: { userId, key: connKey(ref) },
      UpdateExpression: `SET ${always.map(([n, v]) => `#${n} = ${v}`).join(', ')}`,
      ExpressionAttributeNames: Object.fromEntries(always.map(([n]) => [`#${n}`, n])),
      ExpressionAttributeValues: {
        ':ref': ref, ':platform': hb.platform, ':server': hb.brokerServer, ':account': hb.brokerAccount, ':now': now, ':version': hb.addonVersion,
        ':pending': 'pending', ':zero': { received: 0, created: 0, duplicates: 0, held: 0, rejected: 0 }, ':null': null,
        ...Object.fromEntries(given.map(([k, v]) => [`:${k}`, v])),
      },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return r.Attributes as Connection;
}

export async function getConnection(userId: string, ref: string): Promise<Connection | undefined> {
  return (await getItem(userId, connKey(ref))) as Connection | undefined;
}

export async function listConnections(userId: string): Promise<Connection[]> {
  return (await queryPrefix(userId, 'CONN#')) as Connection[];
}

export async function connectionsByRef(userId: string, refs: string[]): Promise<Map<string, Connection>> {
  const items = await getItems(userId, refs.map(connKey));
  return new Map([...items].map(([k, v]) => [k.slice(5), v as Connection]));
}

/** Plain field updates on a connection (status, binding, backfill). */
export async function updateConnection(userId: string, ref: string, set: Record<string, unknown>): Promise<Connection> {
  const names = Object.keys(set);
  const r = await ddb.send(
    new UpdateCommand({
      TableName: table(),
      Key: { userId, key: connKey(ref) },
      UpdateExpression: `SET ${names.map((n) => `#${n} = :${n}`).join(', ')}`,
      ConditionExpression: 'attribute_exists(#connectionRef)',
      ExpressionAttributeNames: { ...Object.fromEntries(names.map((n) => [`#${n}`, n])), '#connectionRef': 'connectionRef' },
      ExpressionAttributeValues: Object.fromEntries(names.map((n) => [`:${n}`, set[n]])),
      ReturnValues: 'ALL_NEW',
    }),
  );
  return r.Attributes as Connection;
}

/** Adds one request's counts (CONTRACT §4); `lastError` is set on a rejection and `clearBackfill` ends a backfill sweep. */
export async function addCounters(userId: string, ref: string, delta: Counters, opts: { lastError?: string; clearBackfill?: boolean } = {}): Promise<void> {
  const keys = (Object.keys(delta) as (keyof Counters)[]).filter((k) => delta[k] !== 0);
  const sets = [...(opts.lastError ? ['#lastError = :lastError'] : []), ...(opts.clearBackfill ? ['#backfillFrom = :null'] : [])];
  if (!keys.length && !sets.length) return;
  await ddb.send(
    new UpdateCommand({
      TableName: table(),
      Key: { userId, key: connKey(ref) },
      UpdateExpression: [sets.length ? `SET ${sets.join(', ')}` : '', keys.length ? `ADD ${keys.map((k) => `#counters.#${k} :${k}`).join(', ')}` : ''].filter(Boolean).join(' '),
      ExpressionAttributeNames: {
        ...(keys.length ? { '#counters': 'counters' } : {}),
        ...Object.fromEntries(keys.map((k) => [`#${k}`, k])),
        ...(opts.lastError ? { '#lastError': 'lastError' } : {}),
        ...(opts.clearBackfill ? { '#backfillFrom': 'backfillFrom' } : {}),
      },
      ExpressionAttributeValues: {
        ...Object.fromEntries(keys.map((k) => [`:${k}`, delta[k]])),
        ...(opts.lastError ? { ':lastError': opts.lastError } : {}),
        ...(opts.clearBackfill ? { ':null': null } : {}),
      },
    }),
  );
}
