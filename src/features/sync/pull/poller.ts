import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { computeEntitlements, effectiveSubscription } from '../../../app/billing/entitlements';
import { ddb } from '../../../shared/dynamo';
import { makeLogger } from '../../../shared/logger';
import { addCounters, type Connection, type Counters } from '../connections';
import { MAX_ITEMS } from '../ingestRoutes';
import { processClosed } from '../ingestClosed';
import { processFills } from '../ingestFills';
import { getItem } from '../ledger';
import { mapConcurrently, type ItemResult } from '../results';
import { openCredential, sealCredential, type MasterKeySource } from './crypto';
import { dhanConnector } from './dhan';
import { MIN_MS_LEFT } from './http';
import { ibkrConnector } from './ibkr';
import { oandaConnector } from './oanda';
import { rithmicConnector } from './rithmic/connector';
import { claim, listDue, patchConnection, unschedule, type PollGuard } from './store';
import { TokenError, TransientError, type Connector, type Credential, type PollResult, type PullDeps, type PullPlatform } from './types';

const CONNECTORS: Record<PullPlatform, Connector<any>> = { dhan: dhanConnector, ibkr: ibkrConnector, oanda: oandaConnector, rithmic: rithmicConnector };

const MAX_ROUNDS = 4;
const MAX_DUE = 200;
const CONCURRENCY = 3;
const RETRY_BASE_MS = 15 * 60_000;
const RETRY_MAX_MS = 4 * 3_600_000;
const PAUSED_RECHECK_MS = 3_600_000;
/** A claimed connection is not polled by another run until this has passed; a poll that dies leaves the claim to expire. */
const CLAIM_MS = 10 * 60_000;
const PAUSED_MESSAGE = 'Sync paused: TradeQut Pro needed.';
const GENERIC_ERROR = 'Sync failed unexpectedly. Will retry.';
const TOKEN_MESSAGE = 'The broker rejected the saved token. Paste a new one.';

export interface PollerOptions {
  deps: PullDeps;
  masterKey?: MasterKeySource;
  /** Milliseconds left in this invocation (Lambda `getRemainingTimeInMillis`). */
  msLeft?: () => number;
  connectors?: Partial<Record<PullPlatform, Connector<any>>>;
}

export interface PollSummary {
  due: number;
  ok: number;
  needsToken: number;
  failed: number;
  skipped: number;
}

type Outcome = keyof Omit<PollSummary, 'due'>;

/** The user disconnected or replaced the token while this poll ran; whatever it still holds is dropped. */
class Superseded extends Error {}

async function autoSyncAllowed(userId: string, now: Date): Promise<boolean> {
  const sub = (await ddb.send(new GetCommand({ TableName: process.env.SUBSCRIPTIONS_TABLE!, Key: { userId } }))).Item;
  return computeEntitlements(effectiveSubscription(sub as any, now), now).features.auto_sync;
}

async function ingest(userId: string, conn: Connection & { accountId: string }, res: PollResult, now: Date): Promise<ItemResult[]> {
  const results: ItemResult[] = [];
  for (let i = 0; i < res.items.length; i += MAX_ITEMS) {
    const chunk = res.items.slice(i, i + MAX_ITEMS);
    results.push(...(res.kind === 'closed' ? await processClosed(userId, conn, chunk, 'pull') : await processFills(userId, conn, chunk, now, 'pull')));
  }
  return results;
}

async function pollOne(userId: string, key: string, opts: PollerOptions, log: ReturnType<typeof makeLogger>): Promise<Outcome> {
  const now = opts.deps.now();
  const ref = key.slice('CONN#'.length);
  const conn = (await getItem(userId, key)) as Connection | undefined;
  if (!conn || conn.route !== 'pull' || conn.status !== 'bound' || !conn.accountId) {
    if (conn) await unschedule(userId, ref);
    return 'skipped';
  }
  if (!conn.nextPollAt || conn.nextPollAt > now.toISOString()) return 'skipped';
  const claimedUntil = new Date(now.getTime() + CLAIM_MS).toISOString();
  if (!(await claim(userId, ref, conn.nextPollAt, claimedUntil))) return 'skipped';

  let iv = conn.cred?.iv ?? '';
  /** A write of this poll; Superseded when the connection changed under it. */
  const write = async (set: Record<string, unknown>, remove: string[] = [], guard: PollGuard = { iv, claimedUntil }) => {
    if (!(await patchConnection(userId, ref, set, remove, guard))) throw new Superseded();
  };
  // A renewed token is stored whatever else changed: only a disconnect or a new token (status, iv) drops it.
  const onRenewed = async (renewed: Credential, expiresAt: string | null) => {
    const cred = await sealCredential({ userId, connectionRef: ref }, renewed, opts.masterKey);
    await write({ cred, tokenExpiresAt: expiresAt }, [], { iv });
    iv = cred.iv;
  };
  const deps: PullDeps = { ...opts.deps, msLeft: opts.msLeft, onRenewed };

  const bound = conn as Connection & { accountId: string };
  const connector = opts.connectors?.[conn.platform as PullPlatform] ?? CONNECTORS[conn.platform as PullPlatform];
  const platform = conn.platform;
  try {
    if (!(await autoSyncAllowed(userId, now))) {
      await write({ lastError: PAUSED_MESSAGE, lastPolledAt: now.toISOString(), nextPollAt: new Date(now.getTime() + PAUSED_RECHECK_MS).toISOString() });
      return 'skipped';
    }
    let credential = await openCredential<Credential>({ userId, connectionRef: ref }, conn.cred!, opts.masterKey);
    let cursor = conn.cursor ?? null;
    let tokenExpiresAt = conn.tokenExpiresAt ?? null;
    let backfillFrom = conn.backfillFrom ?? null;
    const total: Counters = { received: 0, created: 0, duplicates: 0, held: 0, rejected: 0 };
    let rejection: string | undefined;
    let warning: string | undefined;
    let needsToken = false;
    let nextPollAt = now.toISOString();

    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (round > 0 && (opts.msLeft?.() ?? Infinity) < MIN_MS_LEFT) break;
      const res = await connector.poll({ state: { accountId: bound.accountId, brokerAccount: conn.brokerAccount, backfillFrom, tokenExpiresAt, cursor }, credential, deps });
      const results = await ingest(userId, bound, res, now);
      const count = (...s: string[]) => results.filter((r) => s.includes(r.status)).length;
      const delta: Counters = { received: results.length, created: count('created'), duplicates: count('duplicate', 'deleted_earlier'), held: count('held', 'orphan'), rejected: count('rejected') };
      for (const k of Object.keys(total) as (keyof Counters)[]) total[k] += delta[k];
      await addCounters(userId, ref, delta);
      rejection ??= results.find((r) => r.status === 'rejected')?.error;
      warning = res.warning ?? warning;
      cursor = res.cursor;
      nextPollAt = res.nextPollAt;
      if (res.credential) credential = res.credential;
      if (res.tokenExpiresAt !== undefined) tokenExpiresAt = res.tokenExpiresAt;
      if (res.backfillDone) backfillFrom = null;
      needsToken ||= !!res.needsToken;
      if (!res.more) break;
    }

    await write(
      {
        cursor, tokenExpiresAt, backfillFrom, lastPolledAt: now.toISOString(), lastSyncAt: now.toISOString(), lastHeartbeatAt: now.toISOString(), failCount: 0,
        lastError: needsToken ? TOKEN_MESSAGE : warning ?? rejection ?? null, needsToken,
        ...(needsToken ? {} : { nextPollAt }),
      },
      needsToken ? ['pullShard', 'nextPollAt'] : [],
    );
    log.info('sync-pull', { connectionRef: ref, platform, outcome: needsToken ? 'needs_token' : 'ok', received: total.received, created: total.created, held: total.held, rejected: total.rejected });
    return needsToken ? 'needsToken' : 'ok';
  } catch (err) {
    if (err instanceof Superseded) {
      log.info('sync-pull', { connectionRef: ref, platform, outcome: 'superseded' });
      return 'skipped';
    }
    const failCount = (conn.failCount ?? 0) + 1;
    try {
      if (err instanceof TokenError) {
        await write({ needsToken: true, lastError: err.message, lastPolledAt: now.toISOString() }, ['pullShard', 'nextPollAt']);
        log.warn('sync-pull', { connectionRef: ref, platform, outcome: 'needs_token' });
        return 'needsToken';
      }
      const message = err instanceof TransientError ? err.message : GENERIC_ERROR;
      const delay = Math.min(RETRY_BASE_MS * 2 ** (failCount - 1), RETRY_MAX_MS);
      await write({ lastError: message, failCount, lastPolledAt: now.toISOString(), nextPollAt: new Date(now.getTime() + delay).toISOString() });
      log.error('sync-pull', { connectionRef: ref, platform, outcome: 'failed', error: err instanceof Error ? err.name : 'unknown', transient: err instanceof TransientError });
      return 'failed';
    } catch (writeErr) {
      if (writeErr instanceof Superseded) return 'skipped';
      throw writeErr;
    }
  }
}

/** One scheduled run: every connection whose `nextPollAt` has passed is polled once, a failure on one never stops the rest. */
export async function runDuePulls(opts: PollerOptions): Promise<PollSummary> {
  const log = makeLogger();
  const due = await listDue(opts.deps.now(), MAX_DUE);
  const summary: PollSummary = { due: due.length, ok: 0, needsToken: 0, failed: 0, skipped: 0 };
  await mapConcurrently(due, CONCURRENCY, async ({ userId, key }) => {
    if ((opts.msLeft?.() ?? Infinity) < MIN_MS_LEFT) return;
    try {
      summary[await pollOne(userId, key, opts, log)]++;
    } catch (err) {
      summary.failed++;
      log.error('sync-pull', { connectionRef: key.slice('CONN#'.length), outcome: 'failed', error: err instanceof Error ? err.name : 'unknown' });
    }
  });
  log.info('sync-pull-run', { ...summary });
  return summary;
}
