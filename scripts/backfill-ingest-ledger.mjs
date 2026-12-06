// Writes ingest-ledger items for every existing trade (CONTRACT §7).
// Usage: node scripts/backfill-ingest-ledger.mjs --stage dev|prod [--dry-run]
// Idempotent: a key already in the ledger (written by live code or an earlier run) is never overwritten.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { aws, REGION } from './lib/aws.mjs';
import { ledgerKeysOf, mergeKeys } from './lib/ledger-keys.mjs';

const arg = (n) => process.argv[process.argv.indexOf(`--${n}`) + 1];
const stage = arg('stage');
const dryRun = process.argv.includes('--dry-run');
if (!['dev', 'prod'].includes(stage)) throw new Error('usage: node scripts/backfill-ingest-ledger.mjs --stage dev|prod [--dry-run]');

const resources = aws(['cloudformation', 'list-stack-resources', '--stack-name', `tradequt-${stage}`]).StackResourceSummaries;
const physical = (logical) => resources.find((r) => r.LogicalResourceId === logical)?.PhysicalResourceId;
const tradesTable = physical('TradesTable');
const ingestTable = physical('IngestTable');
if (!tradesTable || !ingestTable) throw new Error('TradesTable or IngestTable is not in the stack yet; deploy first.');

process.env.AWS_PROFILE ||= 'personal';
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

const keys = new Map();
const fields = ['userId', 'tradeId', 'accountId', 'idempotencyKey', 'deletedIdempotencyKey', 'deletedAt', 'externalId', 'importSource', 'openDate', 'closeDate'];
let scanned = 0;
let withKeys = 0;
let conflicts = 0;
let startKey;
do {
  const page = await ddb.send(
    new ScanCommand({
      TableName: tradesTable,
      ProjectionExpression: fields.map((f) => `#${f}`).join(', '),
      ExpressionAttributeNames: Object.fromEntries(fields.map((f) => [`#${f}`, f])),
      ExclusiveStartKey: startKey,
    }),
  );
  for (const t of page.Items ?? []) {
    scanned++;
    const entries = ledgerKeysOf(t);
    if (entries.length) withKeys++;
    conflicts += mergeKeys(keys, t.userId, entries);
  }
  startKey = page.LastEvaluatedKey;
} while (startKey);

const all = [...keys.values()];
const count = (f) => all.filter(f).length;
const summary = {
  stage, tradesTable, ingestTable, dryRun, tradesScanned: scanned, tradesWithKeys: withKeys, ledgerKeys: all.length,
  active: count((e) => e.state === 'active'), deleted: count((e) => e.state === 'deleted'),
  fillKeys: count((e) => e.key.startsWith('fill|')), keysOnLiveAndDeletedTrades: conflicts,
};

if (!dryRun) {
  let created = 0;
  let existed = 0;
  const firstSeenAt = new Date().toISOString();
  const queue = [...all];
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      for (let e = queue.pop(); e; e = queue.pop()) {
        try {
          await ddb.send(
            new PutCommand({
              TableName: ingestTable,
              Item: { userId: e.userId, key: e.key, tradeId: e.tradeId, state: e.state, channel: 'file', firstSeenAt },
              ConditionExpression: 'attribute_not_exists(#k)',
              ExpressionAttributeNames: { '#k': 'key' },
            }),
          );
          created++;
        } catch (err) {
          if (err.name !== 'ConditionalCheckFailedException') throw err;
          existed++;
        }
      }
    }),
  );
  Object.assign(summary, { created, alreadyInLedger: existed });
}
console.log(JSON.stringify(summary, null, 2));
