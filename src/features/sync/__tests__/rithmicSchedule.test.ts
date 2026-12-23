import { describe, expect, it } from 'vitest';
import { nextRithmicPoll } from '../pull/rithmic/schedule';

const MIN = 60_000;
/** Minutes past the 16:15 Chicago slot (the connection's stagger) of a result whose slot instant is `slot`. */
const stagger = (result: Date, slot: string) => (result.getTime() - Date.parse(slot)) / MIN;

describe('nextRithmicPoll', () => {
  it('picks the same Chicago weekday after 16:15 when polled in the morning (winter, UTC-6)', () => {
    const at = nextRithmicPoll(new Date('2026-12-02T10:00:00Z'), 'c_aaaa');
    expect(stagger(at, '2026-12-02T22:15:00Z')).toBeGreaterThanOrEqual(0);
    expect(stagger(at, '2026-12-02T22:15:00Z')).toBeLessThan(30);
  });

  it('moves to the next weekday after the slot has passed', () => {
    const at = nextRithmicPoll(new Date('2026-12-02T23:30:00Z'), 'c_aaaa');
    expect(stagger(at, '2026-12-03T22:15:00Z')).toBeLessThan(30);
    expect(stagger(at, '2026-12-03T22:15:00Z')).toBeGreaterThanOrEqual(0);
  });

  it('skips the weekend: Friday evening and Saturday both give Monday', () => {
    for (const now of ['2026-12-04T23:30:00Z', '2026-12-05T15:00:00Z', '2026-12-06T20:00:00Z']) {
      const at = nextRithmicPoll(new Date(now), 'c_aaaa');
      expect(stagger(at, '2026-12-07T22:15:00Z')).toBeGreaterThanOrEqual(0);
      expect(stagger(at, '2026-12-07T22:15:00Z')).toBeLessThan(30);
    }
  });

  it('follows daylight saving: Monday after the March change is 16:15 CDT (21:15 UTC), Monday after the November change 16:15 CST (22:15 UTC)', () => {
    const spring = nextRithmicPoll(new Date('2026-03-06T23:30:00Z'), 'c_aaaa');
    expect(stagger(spring, '2026-03-09T21:15:00Z')).toBeLessThan(30);
    expect(stagger(spring, '2026-03-09T21:15:00Z')).toBeGreaterThanOrEqual(0);
    const fall = nextRithmicPoll(new Date('2026-10-30T22:30:00Z'), 'c_aaaa');
    expect(stagger(fall, '2026-11-02T22:15:00Z')).toBeLessThan(30);
    expect(stagger(fall, '2026-11-02T22:15:00Z')).toBeGreaterThanOrEqual(0);
  });

  it('uses the same stagger every day for one connection and spreads connections over the half hour', () => {
    const a = nextRithmicPoll(new Date('2026-12-02T10:00:00Z'), 'c_aaaa');
    const b = nextRithmicPoll(new Date('2026-12-03T10:00:00Z'), 'c_aaaa');
    expect(b.getTime() - a.getTime()).toBe(24 * 60 * MIN);
    const offsets = new Set(Array.from({ length: 200 }, (_, i) => stagger(nextRithmicPoll(new Date('2026-12-02T10:00:00Z'), `c_${i}`), '2026-12-02T22:15:00Z')));
    expect(offsets.size).toBeGreaterThan(20);
    expect([...offsets].every((m) => m >= 0 && m < 30 && Number.isInteger(m))).toBe(true);
  });

  it('is strictly after now', () => {
    const slot = nextRithmicPoll(new Date('2026-12-02T10:00:00Z'), 'c_aaaa');
    expect(nextRithmicPoll(slot, 'c_aaaa').getTime()).toBeGreaterThan(slot.getTime());
  });
});
