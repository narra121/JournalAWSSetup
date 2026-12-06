import { describe, expect, it } from 'vitest';

// Loaded through a variable so the untyped .mjs is not part of the TypeScript program.
const path = '../../scripts/lib/ledger-keys.mjs';
const lib: any = await import(path);
const { ledgerKeysOf, mergeKeys, tradingDay } = lib;

describe('ledgerKeysOf', () => {
  it('an MT trade yields its idempotency key without the account suffix', () => {
    expect(ledgerKeysOf({ tradeId: 't1', accountId: 'acc1', idempotencyKey: 'imp|acc1|mt5|mt5:77-acc1' })).toEqual([{ key: 'imp|acc1|mt5|mt5:77', state: 'active', tradeId: 't1' }]);
  });

  it('a deleted trade yields its deletedIdempotencyKey as deleted', () => {
    expect(ledgerKeysOf({ tradeId: 't1', accountId: 'acc1', deletedAt: 'x', deletedIdempotencyKey: 'imp|acc1|mt5|mt5:77-acc1' })).toEqual([{ key: 'imp|acc1|mt5|mt5:77', state: 'deleted', tradeId: 't1' }]);
  });

  it('a fills trade also yields its first and last fill keys, with the IST day of the open and close time', () => {
    const keys = ledgerKeysOf({
      tradeId: 't2', accountId: 'acc1', idempotencyKey: 'imp|acc1|zerodha|zerodha:F1:F9-acc1', externalId: 'zerodha:F1:F9', importSource: 'zerodha',
      openDate: '2026-12-01T19:00:00.000Z', closeDate: '2026-12-02T05:00:00.000Z',
    });
    expect(keys.map((k: any) => k.key)).toEqual(['imp|acc1|zerodha|zerodha:F1:F9', 'fill|acc1|zerodha|2026-12-02|F1', 'fill|acc1|zerodha|2026-12-02|F9']);
  });

  it('a fills source with an externalId that is not <source>:<first>:<last> gets no fill keys', () => {
    expect(ledgerKeysOf({ tradeId: 't', accountId: 'a', importSource: 'dhan', externalId: 'dhan:ONLY', openDate: '2026-12-01T00:00:00Z', closeDate: '2026-12-01T00:00:00Z' })).toEqual([]);
  });

  it('a trade without a key yields nothing', () => {
    expect(ledgerKeysOf({ tradeId: 't', accountId: 'a' })).toEqual([]);
  });

  it('tradingDay is IST for Indian sources and UTC otherwise', () => {
    expect(tradingDay('zerodha', '2026-12-01T19:00:00Z')).toBe('2026-12-02');
    expect(tradingDay('mt5', '2026-12-01T19:00:00Z')).toBe('2026-12-01');
  });
});

describe('mergeKeys', () => {
  it('a key held by a live trade stays active when an older deleted trade has it too, in either order', () => {
    const live = { key: 'k', state: 'active', tradeId: 'live' };
    const gone = { key: 'k', state: 'deleted', tradeId: 'gone' };
    for (const order of [[live, gone], [gone, live]]) {
      const m = new Map();
      for (const e of order) mergeKeys(m, 'u1', [e]);
      expect(m.get('u1\u0000k')).toMatchObject({ state: 'active', tradeId: 'live' });
    }
  });

  it('keys of two users stay apart', () => {
    const m = new Map();
    mergeKeys(m, 'u1', [{ key: 'k', state: 'active', tradeId: 'a' }]);
    mergeKeys(m, 'u2', [{ key: 'k', state: 'deleted', tradeId: 'b' }]);
    expect(m.size).toBe(2);
  });
});
