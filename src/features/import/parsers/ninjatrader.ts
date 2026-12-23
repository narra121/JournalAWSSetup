import type { Row } from '../csv';
import { cellGetter, findHeaderRow, num, type HeaderMatch } from '../table';
import type { ClosedTrade, Fill, ImportParser, ParseContext, ParserOutput, Tabular } from '../types';
import { parseSide } from './fills';
import { CLOCK_NOTE, dayFirst, money, POINT_VALUE, readDate, toCharges, utcOf } from './futuresFiles';

const EXECUTIONS = ['instrument', 'action', 'quantity', 'price', 'time', 'id', 'e/x'];
const TRADES = ['instrument', 'market pos', 'entry price', 'exit price', 'entry time', 'exit time', 'profit'];

/** NinjaTrader names a futures contract "ES 12-26" or "NQ JUN25". */
const FUTURES = /^([A-Z0-9]{1,6}) (?:\d{2}-\d{2}|[A-Z]{3}\d{2})$/;

type Layout = { kind: 'executions' | 'trades'; headerIndex: number; rows: Row[]; headers: HeaderMatch };

function layout(t: Tabular): Layout | null {
  for (const s of t.sheets) {
    const e = findHeaderRow(s.rows, EXECUTIONS);
    if (e) return { kind: 'executions', headerIndex: e.index, rows: s.rows, headers: e };
    const r = findHeaderRow(s.rows, TRADES);
    if (r && (r.col.has('qty') || r.col.has('quantity'))) return { kind: 'trades', headerIndex: r.index, rows: s.rows, headers: r };
  }
  return null;
}

const root = (symbol: string) => FUTURES.exec(symbol)?.[1];

function parseExecutions(L: Layout, ctx: ParseContext): ParserOutput {
  const data = L.rows.slice(L.headerIndex + 1).filter((r) => r.some((c) => c !== ''));
  const timeCol = L.headers.col.get('time')!;
  const dmy = dayFirst(data.map((r) => r[timeCol] ?? ''));
  const toUtc = utcOf(ctx);
  const seq = new Map<string, number>();
  let skipped = 0;
  let notFutures = 0;
  const parsed: { fill: Fill; exit: boolean }[] = [];
  for (const r of data) {
    const get = cellGetter(L.headers, r);
    const symbol = get('instrument').trim().toUpperCase();
    const side = parseSide(get('action'));
    const quantity = num(get('quantity'));
    const price = num(get('price'));
    const local = readDate(get('time'), dmy);
    if (!symbol || !side || !quantity || quantity <= 0 || price == null || !local) {
      skipped++;
      continue;
    }
    // Only futures exports are verified; other instruments would take the cash-equity rules of the pairing code.
    if (!FUTURES.test(symbol)) {
      notFutures++;
      continue;
    }
    const account = get('account', 'account display name') || undefined;
    let tradeId = get('id');
    if (!tradeId) {
      const k = `${account ?? ''}|${symbol}|${side}|${get('time')}`;
      const n = (seq.get(k) ?? 0) + 1;
      seq.set(k, n);
      tradeId = `${k}#${n}`;
    }
    parsed.push({
      exit: /^exit$/i.test(get('e/x')),
      fill: {
        symbol, assetClass: 'futures', contractMultiplier: POINT_VALUE[root(symbol)!], side, quantity, price, time: toUtc(local),
        tradeId, orderId: get('order id') || undefined, account, charges: toCharges(money(get('commission'))),
      },
    });
  }
  // The grid is not sorted by time, and in a newest-first export same-second fills are listed in reverse.
  const falling = parsed.filter((p, i) => i > 0 && parsed[i - 1].fill.time > p.fill.time).length;
  const rising = parsed.filter((p, i) => i > 0 && parsed[i - 1].fill.time < p.fill.time).length;
  const rank = new Map(parsed.map((p, i) => [p, falling > rising ? parsed.length - i : i]));
  parsed.sort((a, b) => (a.fill.time < b.fill.time ? -1 : a.fill.time > b.fill.time ? 1 : rank.get(a)! - rank.get(b)!));

  // An exit while flat closes a position the file never shows opening; pairing it would open a phantom one.
  const net = new Map<string, number>();
  const fills: Fill[] = [];
  let unmatched = 0;
  for (const { fill, exit } of parsed) {
    const key = `${fill.account ?? ''}|${fill.symbol}`;
    const signed = fill.side === 'BUY' ? fill.quantity : -fill.quantity;
    const held = net.get(key) ?? 0;
    let kept = fill;
    if (exit) {
      const closable = held * signed < 0 ? Math.min(Math.abs(held), fill.quantity) : 0;
      if (closable === 0) {
        unmatched++;
        continue;
      }
      if (closable < fill.quantity) {
        const f = closable / fill.quantity;
        kept = { ...fill, quantity: closable, charges: fill.charges && { ...fill.charges, brokerage: fill.charges.brokerage * f } };
      }
    }
    net.set(key, held + (kept.side === 'BUY' ? kept.quantity : -kept.quantity));
    fills.push(kept);
  }

  if (unmatched) ctx.warnings.push(`${unmatched} closing fills had no opening fill in this file (position opened before the first date in the file). Include earlier dates to import them.`);
  if (notFutures) ctx.warnings.push(`${notFutures} rows are not futures contracts and were skipped; only NinjaTrader futures exports are supported.`);
  const accounts = [...new Set(fills.map((f) => f.account).filter((a): a is string => !!a))].sort();
  if (accounts.length > 1) ctx.warnings.push(`The file has fills from ${accounts.length} accounts: ${accounts.join(', ')}. Each account's positions are paired separately, but every trade goes into the TradeQut account you choose.`);
  for (const r of new Set(fills.map((f) => root(f.symbol)!).filter((x) => POINT_VALUE[x] == null))) {
    ctx.warnings.push(`${r}: point value unknown, so P&L is in price points. Set the contract multiplier on those trades.`);
  }
  if (fills.length) ctx.warnings.push(CLOCK_NOTE);
  return { kind: 'fills', fills, skipped: skipped + notFutures };
}

function parseTrades(L: Layout, ctx: ParseContext): ParserOutput {
  const data = L.rows.slice(L.headerIndex + 1).filter((r) => r.some((c) => c !== ''));
  const col = (name: string) => L.headers.col.get(name);
  const dates = data.flatMap((r) => ['entry time', 'exit time'].map((h) => r[col(h)!] ?? ''));
  const dmy = dayFirst(dates);
  const toUtc = utcOf(ctx);
  const rowSeq = new Map<string, number>();
  const trades: ClosedTrade[] = [];
  let skipped = 0;
  for (const r of data) {
    const get = cellGetter(L.headers, r);
    const symbol = get('instrument').trim().toUpperCase();
    const side = parseSide(get('market pos'));
    const quantity = num(get('qty', 'quantity'));
    const entry = num(get('entry price'));
    const exit = num(get('exit price'));
    const open = readDate(get('entry time'), dmy);
    const close = readDate(get('exit time'), dmy);
    const profit = num(get('profit'));
    if (!symbol || !side || !quantity || quantity <= 0 || entry == null || exit == null || !open || !close || profit == null) {
      skipped++;
      continue;
    }
    const commission = money(get('commission')) ?? 0;
    const openTime = toUtc(open);
    const closeTime = toUtc(close);
    // The Trades grid has no execution id and "Trade number" restarts with every report, so the row itself is the id.
    const k = `row:${get('account')}:${symbol}:${openTime}:${side}:${quantity}:${entry}:${exit}:${closeTime}`;
    const n = (rowSeq.get(k) ?? 0) + 1;
    rowSeq.set(k, n);
    const futures = FUTURES.test(symbol);
    trades.push({
      symbol, assetClass: futures ? 'futures' : 'stock', contractMultiplier: futures ? POINT_VALUE[root(symbol)!] : undefined,
      side, quantity, entryPrice: entry, exitPrice: exit, openTime, closeTime, externalId: n === 1 ? k : `${k}#${n}`,
      // Profit in this grid is net of Commission.
      grossProfit: profit + commission, fees: commission,
    });
  }
  if (trades.length) ctx.warnings.push(CLOCK_NOTE);
  return { kind: 'closed', trades, skipped };
}

export const ninjatrader: ImportParser = {
  id: 'ninjatrader',
  name: 'NinjaTrader 8',
  assetClasses: ['futures'],
  fileTypes: ['csv'],
  howToExport:
    'NinjaTrader 8 → Control Center → New → Trade Performance → Display: Executions (every fill, best for re-importing) or Trades → set the dates → Generate → right-click the grid → Export → save as CSV. The Executions tab of the Control Center exports the same fills.',
  sampleColumns: ['Instrument', 'Action', 'Quantity', 'Price', 'Time', 'ID', 'E/X', 'Position', 'Order ID', 'Name', 'Commission', 'Rate', 'Account', 'Connection'],
  defaultUtcOffsetMinutes: 0,
  detect: (t) => (layout(t) ? 20 : 0),
  parse: (t, ctx) => {
    const L = layout(t)!;
    return L.kind === 'executions' ? parseExecutions(L, ctx) : parseTrades(L, ctx);
  },
};
