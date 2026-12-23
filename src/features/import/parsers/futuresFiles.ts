import { num, parseLocalDateTime, toUtcIso, toUtcIsoInZone, type LocalDateTime } from '../table';
import type { Charges, ParseContext } from '../types';

/** Dollars per point (price × quantity × this = P&L) for the contract roots the samples or CME specs confirm. */
export const POINT_VALUE: Record<string, number> = { ES: 50, MES: 5, NQ: 20, MNQ: 2, YM: 5, MYM: 0.5, RTY: 50, M2K: 5, CL: 1000, MCL: 100, GC: 100 };

/** Month-first (US) unless some date has a first part above 12; these files carry no other sign of the Windows region. */
export const dayFirst = (dates: string[]) => dates.some((d) => /^(\d{1,2})[/.-]\d{1,2}[/.-]\d{4}/.test(d) && +/^(\d{1,2})/.exec(d)![1] > 12);

export function readDate(raw: string, dmy: boolean): LocalDateTime | null {
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(.*)$/.exec(raw.trim());
  if (!m) return parseLocalDateTime(raw);
  const [d, mo] = dmy ? [m[1], m[2]] : [m[2], m[1]];
  return parseLocalDateTime(`${m[3]}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}${m[4]}`);
}

export const money = (v: string) => {
  const n = num(v);
  return n == null ? null : Math.abs(n);
};

export const toCharges = (commission: number | null): Charges | undefined =>
  commission == null ? undefined : { brokerage: commission, stt: 0, exchange: 0, sebi: 0, stamp: 0, gst: 0, other: 0 };

/** Platform wall-clock → UTC: the chosen IANA zone, else the fixed offset (these files name no zone). */
export const utcOf = (ctx: ParseContext) => (d: LocalDateTime) => (ctx.timeZone ? toUtcIsoInZone(d, ctx.timeZone) : toUtcIso(d, ctx.utcOffsetMinutes));

export const CLOCK_NOTE = 'Times in this file have no time zone. Choose the time zone of the platform clock (the one you trade in) so open and close times are correct.';
