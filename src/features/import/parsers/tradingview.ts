import { cellGetter, findHeaderRow, num } from '../table';
import type { Fill, ImportParser, ParserOutput, Tabular } from '../types';
import { parseSide } from './fills';
import { CLOCK_NOTE, dayFirst, money, POINT_VALUE, readDate, toCharges, utcOf } from './futuresFiles';

const REQUIRED = ['symbol', 'side', 'type', 'quantity', 'fill price', 'status', 'order id', 'closing time'];

/** "CME_MINI:MES1!" (continuous) or "CME_MINI:MESM2026" (one expiry) → root "MES". */
const FUTURES = /^(?:[A-Z0-9_]+:)?([A-Z0-9]+?)(?:\d+!|[FGHJKMNQUVXZ]\d{4})$/;

function find(t: Tabular) {
  for (const s of t.sheets) {
    const m = findHeaderRow(s.rows, REQUIRED);
    if (m) return { m, rows: s.rows };
  }
  return null;
}

export const tradingview: ImportParser = {
  id: 'tradingview',
  name: 'TradingView (paper / broker)',
  assetClasses: ['futures'],
  fileTypes: ['csv'],
  howToExport:
    'TradingView → Trading Panel → History tab → show the Fill price, Status, Closing time and Order ID columns (column menu, all boxes) → logo menu → Export data → History → Export. The Order history CSV is read.',
  sampleColumns: ['Symbol', 'Side', 'Type', 'Quantity', 'Limit price', 'Stop price', 'Fill price', 'Status', 'Commission', 'Placing time', 'Closing time', 'Order ID'],
  defaultUtcOffsetMinutes: 0,
  detect: (t) => (find(t) ? 20 : 0),
  parse(t, ctx): ParserOutput {
    const { m, rows } = find(t)!;
    const data = rows.slice(m.index + 1).filter((r) => r.some((c) => c !== ''));
    const timeCol = m.col.get('closing time')!;
    const dmy = dayFirst(data.map((r) => r[timeCol] ?? ''));
    const toUtc = utcOf(ctx);
    const fills: Fill[] = [];
    let skipped = 0;
    let unfilled = 0;
    let notFutures = 0;
    const unknownRoots = new Set<string>();
    for (const r of data) {
      const get = cellGetter(m, r);
      if (get('status').toLowerCase() !== 'filled') {
        unfilled++;
        continue;
      }
      const side = parseSide(get('side'));
      const quantity = num(get('quantity'));
      const price = num(get('fill price'));
      const local = readDate(get('closing time'), dmy);
      const tradeId = get('order id');
      const raw = get('symbol');
      if (!side || !quantity || quantity <= 0 || price == null || !local || !tradeId || !raw) {
        skipped++;
        continue;
      }
      // Only futures exports are verified; other instruments would take the cash-equity rules of the pairing code.
      const root = FUTURES.exec(raw.toUpperCase())?.[1];
      if (!root) {
        notFutures++;
        continue;
      }
      if (POINT_VALUE[root] == null) unknownRoots.add(root);
      fills.push({
        symbol: raw.slice(raw.indexOf(':') + 1).toUpperCase(), assetClass: 'futures', contractMultiplier: POINT_VALUE[root], side, quantity, price,
        time: toUtc(local), tradeId, charges: toCharges(money(get('commission'))),
      });
    }
    if (unfilled) ctx.warnings.push(`${unfilled} orders were not filled (cancelled or still working) and were skipped.`);
    if (notFutures) ctx.warnings.push(`${notFutures} filled orders are not futures and were skipped; only TradingView futures exports are supported.`);
    for (const root of unknownRoots) ctx.warnings.push(`${root}: point value unknown, so P&L is in price points. Set the contract multiplier on those trades.`);
    if (fills.length) ctx.warnings.push(CLOCK_NOTE);
    return { kind: 'fills', fills, skipped: skipped + notFutures };
  },
};
