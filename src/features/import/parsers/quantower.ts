import { cellGetter, findHeaderRow, num } from '../table';
import type { Fill, ImportParser, ParserOutput, Tabular } from '../types';
import { parseSide } from './fills';
import { CLOCK_NOTE, dayFirst, money, readDate, toCharges, utcOf } from './futuresFiles';

const REQUIRED = ['account', 'date time', 'symbol', 'side', 'quantity', 'price', 'gross p l', 'fee', 'trade value', 'trade id'];

function find(t: Tabular) {
  for (const s of t.sheets) {
    const m = findHeaderRow(s.rows, REQUIRED);
    if (m) return { m, rows: s.rows };
  }
  return null;
}

export const quantower: ImportParser = {
  id: 'quantower',
  name: 'Quantower',
  assetClasses: ['futures'],
  fileTypes: ['csv'],
  howToExport: 'Quantower → Trades panel (Portfolio) → set the date range → right-click the grid → Export to CSV. The Trades export is read, not Orders history.',
  sampleColumns: ['Account', 'Date/Time', 'Symbol', 'Description', 'Symbol type', 'Side', 'Order type', 'Quantity', 'Price', 'Gross P/L', 'Fee', 'Net P/L', 'Trade value', 'Trade ID', 'Order ID', 'Position ID'],
  defaultUtcOffsetMinutes: 0,
  detect: (t) => (find(t) ? 20 : 0),
  parse(t, ctx): ParserOutput {
    const { m, rows } = find(t)!;
    const data = rows.slice(m.index + 1).filter((r) => r.some((c) => c !== ''));
    const timeCol = m.col.get('date time')!;
    const dmy = dayFirst(data.map((r) => r[timeCol] ?? ''));
    const toUtc = utcOf(ctx);
    const fills: Fill[] = [];
    let skipped = 0;
    let notFutures = 0;
    let unpriced = 0;
    for (const r of data) {
      const get = cellGetter(m, r);
      const side = parseSide(get('side'));
      const quantity = Math.abs(num(get('quantity')) ?? 0);
      const price = num(get('price'));
      const local = readDate(get('date time'), dmy);
      const tradeId = get('trade id');
      if (!side || !quantity || price == null || !local || !tradeId || !get('symbol')) {
        skipped++;
        continue;
      }
      // Only futures exports are verified; other instruments would take the cash-equity rules of the pairing code.
      if (get('symbol type').toLowerCase() !== 'futures') {
        notFutures++;
        continue;
      }
      // Trade value is quantity × price × point value, so the file states the point value itself.
      const value = num(get('trade value'));
      const multiplier = value ? Math.round((Math.abs(value) / (quantity * price)) * 1e6) / 1e6 : undefined;
      if (!multiplier) unpriced++;
      fills.push({
        symbol: get('symbol').toUpperCase(), assetClass: 'futures', contractMultiplier: multiplier, side, quantity, price,
        time: toUtc(local), tradeId, orderId: get('order id') || undefined, account: get('account') || undefined, charges: toCharges(money(get('fee'))),
      });
    }
    if (notFutures) ctx.warnings.push(`${notFutures} rows are not futures and were skipped; only Quantower futures exports are supported.`);
    if (unpriced) ctx.warnings.push(`${unpriced} fills have no Trade value, so their point value is unknown and P&L is in price points.`);
    if (fills.length) ctx.warnings.push(CLOCK_NOTE);
    return { kind: 'fills', fills, skipped: skipped + notFutures };
  },
};
