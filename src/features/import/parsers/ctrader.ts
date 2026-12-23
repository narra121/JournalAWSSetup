import type { Row } from '../csv';
import { normHeader, num, parseLocalDateTime, toUtcIso } from '../table';
import { mtAssetClass } from '../symbols';
import type { ClosedTrade, ImportParser, ParseContext, ParserOutput, Tabular } from '../types';
import { contractSize } from './mt';
import { parseSide } from './fills';

interface Layout {
  headerIndex: number;
  rows: Row[];
  col: { id: number; symbol: number; side: number; open: number; close: number; entry: number; exit: number; qty: number; commission: number; net: number };
  /** Minutes east of UTC named in the time headers, "Opening time (UTC+8)". */
  offsetMinutes: number;
}

const indexOf = (h: string[], pred: (s: string) => boolean) => h.findIndex(pred);

function utcOffset(header: string): number {
  const m = /utc\s*([+-]\d{1,2})?(?::(\d{2}))?/i.exec(header);
  if (!m?.[1]) return 0;
  return Math.sign(+m[1]) * (Math.abs(+m[1]) * 60 + +(m[2] ?? 0));
}

/** The statement's Deals block: the other sections (Positions, Orders, Transactions, Summary) have other headers. */
function layout(t: Tabular): Layout | null {
  for (const s of t.sheets) {
    for (let i = 0; i < Math.min(s.rows.length, 60); i++) {
      const raw = s.rows[i];
      const h = raw.map(normHeader);
      const col = {
        id: h.indexOf('deal id'), symbol: h.indexOf('symbol'), side: h.indexOf('opening direction'),
        open: indexOf(h, (x) => x.startsWith('opening time')), close: indexOf(h, (x) => x.startsWith('closing time')),
        entry: h.indexOf('entry price'), exit: h.indexOf('closing price'), qty: h.indexOf('closing quantity'),
        commission: h.indexOf('commissions'), net: indexOf(h, (x) => /^net [a-z]{3}$/.test(x)),
      };
      if (h.includes('closing direction') && Object.values(col).every((c) => c >= 0)) return { headerIndex: i, rows: s.rows, col, offsetMinutes: utcOffset(raw[col.close]) };
    }
  }
  return null;
}

function parseCtrader(t: Tabular, _ctx: ParseContext): ParserOutput {
  const L = layout(t)!;
  const c = L.col;
  const trades: ClosedTrade[] = [];
  let skipped = 0;
  for (const r of L.rows.slice(L.headerIndex + 1)) {
    // The Deals block ends where the next section title starts; the row before it holds the totals and has no Deal ID.
    if (r.length <= c.net) break;
    if (!r[c.id]) continue;
    const side = parseSide(r[c.side]);
    const open = parseLocalDateTime(r[c.open]);
    const close = parseLocalDateTime(r[c.close]);
    const quantity = num(r[c.qty].replace(/\s*lots?$/i, ''));
    const entry = num(r[c.entry]);
    const exit = num(r[c.exit]);
    const net = num(r[c.net]);
    if (!side || !open || !close || !quantity || entry == null || exit == null || net == null) {
      skipped++;
      continue;
    }
    const commission = num(r[c.commission]) ?? 0;
    const symbol = r[c.symbol].trim();
    trades.push({
      symbol, assetClass: mtAssetClass(symbol), contractMultiplier: contractSize(symbol), side, quantity,
      entryPrice: entry, exitPrice: exit, openTime: toUtcIso(open, L.offsetMinutes), closeTime: toUtcIso(close, L.offsetMinutes),
      externalId: r[c.id], grossProfit: net - commission, fees: -commission,
    });
  }
  return { kind: 'closed', trades, skipped };
}

export const ctrader: ImportParser = {
  id: 'ctrader',
  name: 'cTrader',
  assetClasses: ['forex', 'commodity', 'cfd', 'crypto'],
  fileTypes: ['csv'],
  howToExport: 'cTrader → History (or the account statement page) → pick the period → Save / Export as CSV. The Deals table is read; quantities are in lots.',
  sampleColumns: ['Deal ID', 'Order ID', 'Symbol', 'Opening Direction', 'Closing Direction', 'Opening time (UTC+8)', 'Closing Time (UTC+8)', 'Entry price', 'Closing price', 'Closing quantity', 'Commissions', 'Pips', 'Net USD', 'Channel', 'Balance USD'],
  defaultUtcOffsetMinutes: 0,
  detect: (t) => (layout(t) ? 20 : 0),
  parse: parseCtrader,
};
