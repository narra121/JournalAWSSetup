import { createHash } from 'node:crypto';

const ZONE = 'America/Chicago';
const HOUR = 16;
const MINUTE = 15;
const STAGGER_MINUTES = 30;
const DAY_MS = 86_400_000;

const parts = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });

/** Chicago wall-clock time of an instant, as the UTC time it would be if Chicago were UTC. */
const wall = (ms: number): number => {
  const p = Object.fromEntries(parts.formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
};

/** The instant at which Chicago's clock shows `wallMs` (a time near 16:00 never falls in a DST gap). */
const instantOf = (wallMs: number): number => {
  const guess = wallMs - (wall(wallMs) - wallMs);
  return wallMs - (wall(guess) - guess);
};

/** 0..29, fixed per connection so the accounts of one login do not log in together. */
const staggerOf = (connectionRef: string): number => createHash('sha256').update(connectionRef).digest().readUInt32BE(0) % STAGGER_MINUTES;

/** CONTRACT §12.7: the next Mon-Fri 16:15 America/Chicago plus the connection's 0..29 minute stagger, strictly after `now`. */
export function nextRithmicPoll(now: Date, connectionRef: string): Date {
  const stagger = staggerOf(connectionRef) * 60_000;
  const day0 = wall(now.getTime()) - (wall(now.getTime()) % DAY_MS);
  for (let n = 0; n < 8; n++) {
    const day = day0 + n * DAY_MS;
    const weekday = new Date(day).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const at = instantOf(day + (HOUR * 60 + MINUTE) * 60_000 + stagger);
    if (at > now.getTime()) return new Date(at);
  }
  throw new Error('unreachable: every week has a weekday');
}
