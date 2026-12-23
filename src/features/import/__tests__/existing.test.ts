import { describe, expect, it } from 'vitest';
import { tradeSource, trade } from '../../__tests__/helpers';
import type { LedgerState } from '../../sync/ledger';
import { markExisting } from '../existing';
import { importKey } from '../service';
import type { NormalizedTrade } from '../types';

const nt = (p: Partial<NormalizedTrade> & { externalId: string }): NormalizedTrade => ({
  symbol: 'EURUSD', side: 'BUY', quantity: 0.1, entryPrice: 1.1, exitPrice: 1.2, openDate: '2026-12-01T09:00:00.000Z', closeDate: '2026-12-01T10:00:00.000Z',
  outcome: 'TP', pnl: 10, stopLoss: null, takeProfit: null, tags: [], assetClass: 'forex', fees: 0, grossPnl: 10, importSource: 'mt5', ...p,
});
const ledgerOf = (m: Record<string, { state: LedgerState; tradeId: string }>) => ({ keyStates: async (_u: string, keys: string[]) => new Map(keys.filter((k) => m[k]).map((k) => [k, m[k]])) });

describe('markExisting', () => {
  it('marks active ledger keys duplicate and deleted or discarded keys deletedEarlier', async () => {
    const [a, b, c, d] = ['mt5:1', 'mt5:2', 'mt5:3', 'mt5:4'].map((externalId) => nt({ externalId }));
    const ledger = ledgerOf({
      [importKey('acc1', a)]: { state: 'active', tradeId: 'T1' },
      [importKey('acc1', b)]: { state: 'deleted', tradeId: 'T2' },
      [importKey('acc1', c)]: { state: 'discarded', tradeId: 'T3' },
    });
    const r = await markExisting('u1', 'acc1', [a, b, c, d], { ledger, trades: tradeSource([]), backfillDone: true });
    expect(a.duplicate).toBe(true);
    expect([b, c].map((t) => t.deletedEarlier)).toEqual([true, true]);
    expect(d.duplicate).toBeUndefined();
    expect(r).toEqual({ duplicates: 1, deletedEarlier: 2 });
  });

  it('before the backfill the old idempotency index counts too', async () => {
    const a = nt({ externalId: 'mt5:1' });
    const src = tradeSource([], [importKey('acc1', a)]);
    expect((await markExisting('u1', 'acc1', [a], { ledger: ledgerOf({}), trades: src, backfillDone: false })).duplicates).toBe(1);
    const b = nt({ externalId: 'mt5:1' });
    expect((await markExisting('u1', 'acc1', [b], { ledger: ledgerOf({}), trades: src, backfillDone: true })).duplicates).toBe(0);
  });

  it('a fills trade is a duplicate when all its fill keys exist, a possible duplicate when only some do', async () => {
    const all = nt({ externalId: 'zerodha:F1:F2', importSource: 'zerodha', fillKeys: ['fill|acc1|zerodha|2026-12-01|F1', 'fill|acc1|zerodha|2026-12-01|F2'] });
    const some = nt({ externalId: 'zerodha:F2:F3', importSource: 'zerodha', fillKeys: ['fill|acc1|zerodha|2026-12-01|F2', 'fill|acc1|zerodha|2026-12-01|F3'] });
    const ledger = ledgerOf({
      'fill|acc1|zerodha|2026-12-01|F1': { state: 'active', tradeId: 'T1' },
      'fill|acc1|zerodha|2026-12-01|F2': { state: 'active', tradeId: 'T1' },
    });
    await markExisting('u1', 'acc1', [all, some], { ledger, trades: tradeSource([]), backfillDone: true });
    expect(all.duplicate).toBe(true);
    expect(some.duplicate).toBeUndefined();
    expect(some.possibleDuplicateOf).toBe('T1');
  });

  it('flags a trade within two minutes of a live trade that came from another route, and not one of the same route', async () => {
    const manual = trade({ id: 'M1', accountId: 'acc1', symbol: 'EURUSD', side: 'BUY', quantity: 0.1, pnl: 1, openDate: '2026-12-01T09:01:00.000Z' });
    const sameRoute = trade({ id: 'S1', accountId: 'acc1', symbol: 'EURUSD', side: 'BUY', quantity: 0.1, pnl: 1, openDate: '2026-12-01T09:00:30.000Z', ingestKeys: ['imp|acc1|mt5|mt5:77'] });
    const t = nt({ externalId: 'mt5:9' });
    await markExisting('u1', 'acc1', [t], { ledger: ledgerOf({}), trades: tradeSource([manual, sameRoute]), backfillDone: true });
    expect(t.possibleDuplicateOf).toBe('M1');
    const far = nt({ externalId: 'mt5:10', openDate: '2026-12-01T09:05:00.000Z' });
    await markExisting('u1', 'acc1', [far], { ledger: ledgerOf({}), trades: tradeSource([manual]), backfillDone: true });
    expect(far.possibleDuplicateOf).toBeUndefined();
  });
});
