import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TABLES } from './fakeDdb';

const fake = await vi.hoisted(async () => (await import('./fakeDdb')).createFakeDdb());
vi.mock('../../../shared/dynamo', () => ({ ddb: fake.ddb }));

const { loadHarness } = await import('./harness');
const { connectionRefOf } = await import('../ingest');
const { parseImport } = await import('../../import/service');
const h = await loadHarness(fake);

// The first round trip of the real TradeFoundry Executions export (MES 06-23, Sim101): Execution IDs in the "ID" column.
const ENTRY = '2f4fdf57e5d643e9a56503dfbbf109cd';
const EXIT = 'eb07c1c39d524fa38813efd83eaa5b8f';
const NT = { platform: 'ninjatrader', addonVersion: '1.0.0', brokerServer: 'Tradovate', brokerAccount: 'Sim101' };
const REF = connectionRefOf('ninjatrader', 'Tradovate', 'Sim101');

beforeEach(async () => {
  fake.reset();
  fake.put(TABLES.SUBSCRIPTIONS_TABLE, { userId: 'u1', plansVersion: 2, status: 'trial', trialEnd: new Date(Date.now() + 86_400_000).toISOString() });
  await h.addon('/heartbeat', NT);
  h.putAccount('acc1', { name: 'NT' });
  await h.user('POST', `/connections/${REF}/bind`, { accountId: 'acc1', history: 'all' });
});
afterEach(() => vi.useRealTimers());

describe('ninjatrader fill keys', () => {
  it('an Executions file and the add-on key the same Execution IDs identically, whatever the connection brand', async () => {
    const file = readFileSync(join(__dirname, '..', '..', 'import', 'fixtures', 'ninjatrader', 'tradefoundry_executions.csv'));
    const parsed = parseImport({ source: 'auto', fileName: 'x.csv', contentBase64: file.toString('base64'), accountId: 'acc1' });
    const fromFile = parsed.trades.find((t) => t.externalId === `ninjatrader:${ENTRY}:${EXIT}`)!;
    expect(fromFile.fillKeys).toEqual([`fill|acc1|ninjatrader|2023-05-23|${ENTRY}`, `fill|acc1|ninjatrader|2023-05-23|${EXIT}`]);

    const item = (fillId: string, side: string, price: number, time: string) => ({ kind: 'fill', ref: fillId, fillId, symbol: 'MES 06-23', assetClass: 'futures', contractMultiplier: 5, side, quantity: 1, price, time, fee: 0 });
    const r = await h.addon('/trades', { ...NT, items: [item(ENTRY, 'SELL', 4169.25, '2023-05-23T14:16:59Z'), item(EXIT, 'BUY', 4158.25, '2023-05-23T14:26:28Z')] });
    expect(r.body.data.results.map((x: any) => x.status)).toEqual(['created', 'created']);
    const saved = fake.all(TABLES.TRADES_TABLE).find((t) => !t.deletedAt)!;
    expect(saved.ingestKeys).toEqual([`imp|acc1|ninjatrader|${fromFile.externalId}`, ...fromFile.fillKeys!]);
  });
});
