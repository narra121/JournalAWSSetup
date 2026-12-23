import { QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb } from '../../../shared/dynamo';
import { connectionRefOf } from '../ingest';
import type { Connection } from '../connections';
import { sealCredential, type MasterKeySource } from './crypto';
import type { Credential, PullPlatform } from './types';

export const DUE_INDEX = 'pull-due-gsi';
const table = () => process.env.INGEST_TABLE!;
const connKey = (ref: string) => `CONN#${ref}`;

export interface NewPullConnection {
  userId: string;
  platform: PullPlatform;
  brokerServer: string;
  brokerAccount: string;
  brokerName: string | null;
  accountCurrency: string | null;
  accountId: string;
  accountName: string;
  backfillFrom: string | null;
  credential: Credential;
  tokenExpiresAt: string | null;
  /** Rithmic connect-point id, kept in the clear so the app can prefill the form. */
  gateway?: string;
  now: Date;
  masterKey?: MasterKeySource;
}

/** Creates the connection already bound and due now, or takes over an existing one (same platform, server and account) with the new credential and history, keeping its counters. */
export async function putPullConnection(p: NewPullConnection): Promise<Connection> {
  const ref = connectionRefOf(p.platform, p.brokerServer, p.brokerAccount);
  const at = p.now.toISOString();
  const cred = await sealCredential({ userId: p.userId, connectionRef: ref }, p.credential, p.masterKey);
  const r = await ddb.send(
    new UpdateCommand({
      TableName: table(),
      Key: { userId: p.userId, key: connKey(ref) },
      UpdateExpression:
        'SET #connectionRef = :ref, #platform = :platform, #brokerServer = :server, #brokerAccount = :account, #brokerName = :brokerName, #accountCurrency = :currency, #status = :bound, #accountId = :accountId, #accountName = :accountName, ' +
        '#backfillFrom = :backfillFrom, #route = :pull, #cred = :cred, #needsToken = :false, #tokenExpiresAt = :expires, #lastHeartbeatAt = :now, #addonVersion = :version, #pullShard = :shard, #nextPollAt = :now, #lastError = :null, #failCount = :zero, ' +
        '#firstSeenAt = if_not_exists(#firstSeenAt, :now), #counters = if_not_exists(#counters, :counters), #cursor = :null, #lastSyncAt = if_not_exists(#lastSyncAt, :null)' + (p.gateway ? ', #gateway = :gateway' : ''),
      ExpressionAttributeNames: Object.fromEntries(
        ['connectionRef', 'platform', 'brokerServer', 'brokerAccount', 'brokerName', 'accountCurrency', 'status', 'accountId', 'accountName', 'backfillFrom', 'route', 'cred', 'needsToken', 'tokenExpiresAt', 'lastHeartbeatAt', 'addonVersion', 'pullShard', 'nextPollAt', 'lastError', 'failCount', 'firstSeenAt', 'counters', 'cursor', 'lastSyncAt', ...(p.gateway ? ['gateway'] : [])].map((n) => [`#${n}`, n]),
      ),
      ExpressionAttributeValues: {
        ':ref': ref, ':platform': p.platform, ':server': p.brokerServer, ':account': p.brokerAccount, ':brokerName': p.brokerName, ':currency': p.accountCurrency, ':bound': 'bound', ':accountId': p.accountId,
        ':accountName': p.accountName, ':backfillFrom': p.backfillFrom, ':pull': 'pull', ':cred': cred, ':false': false, ':expires': p.tokenExpiresAt, ':now': at, ':version': 'pull', ':shard': 'pull',
        ':null': null, ':zero': 0, ':counters': { received: 0, created: 0, duplicates: 0, held: 0, rejected: 0 }, ...(p.gateway ? { ':gateway': p.gateway } : {}),
      },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return r.Attributes as Connection;
}

/**
 * What a poll saw: its writes apply only while the connection is still bound and holds that credential (`cred.iv`) and, when `claimedUntil` is
 * given, while `nextPollAt` is still the value the poll's claim wrote, so any user write to the schedule (backfill, token, test) supersedes the poll.
 */
export interface PollGuard {
  iv: string;
  claimedUntil?: string;
}

/** SET and REMOVE fields of an existing connection; false when it no longer exists or the `guard` no longer holds. */
export async function patchConnection(userId: string, ref: string, set: Record<string, unknown>, remove: string[] = [], guard?: PollGuard): Promise<boolean> {
  const names = [...Object.keys(set), ...remove];
  const values: Record<string, unknown> = { ...Object.fromEntries(Object.entries(set).map(([n, v]) => [`:${n}`, v])), ...(guard ? { ':guardBound': 'bound', ':guardIv': guard.iv, ...(guard.claimedUntil ? { ':guardUntil': guard.claimedUntil } : {}) } : {}) };
  const expr = [Object.keys(set).length ? `SET ${Object.keys(set).map((n) => `#${n} = :${n}`).join(', ')}` : '', remove.length ? `REMOVE ${remove.map((n) => `#${n}`).join(', ')}` : ''].filter(Boolean).join(' ');
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: { userId, key: connKey(ref) },
        UpdateExpression: expr,
        ConditionExpression: guard ? `attribute_exists(#connectionRef) AND #guardStatus = :guardBound AND #guardCred.#guardIv = :guardIv${guard.claimedUntil ? ' AND #guardNext = :guardUntil' : ''}` : 'attribute_exists(#connectionRef)',
        ExpressionAttributeNames: { ...Object.fromEntries(names.map((n) => [`#${n}`, n])), '#connectionRef': 'connectionRef', ...(guard ? { '#guardStatus': 'status', '#guardCred': 'cred', '#guardIv': 'iv', ...(guard.claimedUntil ? { '#guardNext': 'nextPollAt' } : {}) } : {}) },
        ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
      }),
    );
    return true;
  } catch (err: any) {
    if (err?.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/** Takes the due connection for one poller run: false when another run already moved `nextPollAt` off `seen`. */
export async function claim(userId: string, ref: string, seen: string, until: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table(),
        Key: { userId, key: connKey(ref) },
        UpdateExpression: 'SET #nextPollAt = :until',
        ConditionExpression: '#nextPollAt = :seen',
        ExpressionAttributeNames: { '#nextPollAt': 'nextPollAt' },
        ExpressionAttributeValues: { ':until': until, ':seen': seen },
      }),
    );
    return true;
  } catch (err: any) {
    if (err?.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/** Takes the connection off the due index; its credential and history stay. */
export const unschedule = (userId: string, ref: string) => patchConnection(userId, ref, {}, ['pullShard', 'nextPollAt']);

export const schedule = (userId: string, ref: string, nextPollAt: string) => patchConnection(userId, ref, { pullShard: 'pull', nextPollAt });

/** A new credential after the user pasted a token again: not flagged any more, polled now. */
export async function replaceCredential(userId: string, ref: string, credential: Credential, tokenExpiresAt: string | null, now: Date, masterKey?: MasterKeySource, extra: Record<string, unknown> = {}): Promise<boolean> {
  const cred = await sealCredential({ userId, connectionRef: ref }, credential, masterKey);
  return patchConnection(userId, ref, { cred, tokenExpiresAt, needsToken: false, lastError: null, failCount: 0, pullShard: 'pull', nextPollAt: now.toISOString(), ...extra });
}

export interface DueRef {
  userId: string;
  key: string;
}

/** Connections whose `nextPollAt` has passed, oldest first. */
export async function listDue(now: Date, limit: number): Promise<DueRef[]> {
  const r = await ddb.send(
    new QueryCommand({
      TableName: table(),
      IndexName: DUE_INDEX,
      KeyConditionExpression: 'pullShard = :s AND nextPollAt <= :now',
      ExpressionAttributeValues: { ':s': 'pull', ':now': now.toISOString() },
      Limit: limit,
    }),
  );
  return (r.Items ?? []).map((i) => ({ userId: i.userId, key: i.key }));
}
