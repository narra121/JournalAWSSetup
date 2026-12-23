// Shapes from the OANDA v20 REST docs:
//   transactions   https://developer.oanda.com/rest-live-v20/transaction-ep/   GET /v3/accounts/{accountID}/transactions/sinceid?id=<id>  -> {transactions, lastTransactionID}
//   definitions    https://developer.oanda.com/rest-live-v20/transaction-df/   OrderFillTransaction, TradeOpen, TradeReduce (DecimalNumber and AccountUnits are JSON strings; DateTime is RFC3339 with Accept-Datetime-Format)
//   trade          https://developer.oanda.com/rest-live-v20/trade-df/         Trade (id, instrument, price, openTime, state, initialUnits, currentUnits, realizedPL, closeTime)
//   accounts       https://developer.oanda.com/rest-live-v20/account-ep/       GET /v3/accounts -> {accounts:[{id,tags}]}; GET /v3/accounts/{id}/summary -> {account, lastTransactionID}
//   hosts          https://developer.oanda.com/rest-live-v20/development-guide/ api-fxpractice.oanda.com, api-fxtrade.oanda.com
// Field values are illustrative. UNVERIFIED against a live account: the `type=ORDER_FILL` filter, the page cap of sinceid, and that
// GET /trades/{id} answers for CLOSED trades.

export const ACCOUNT = '101-001-1234567-001';

export const ACCOUNTS = { accounts: [{ id: ACCOUNT, tags: [] }] };
export const TWO_ACCOUNTS = { accounts: [{ id: ACCOUNT, tags: [] }, { id: '101-001-1234567-002', tags: [] }] };
export const SUMMARY = { account: { id: ACCOUNT, alias: 'Primary', currency: 'USD', balance: '10038.00', lastTransactionID: '6445' }, lastTransactionID: '6445' };

const fill = (o: Record<string, unknown>) => ({ accountID: ACCOUNT, userID: 1234567, batchID: '1', requestID: '1', type: 'ORDER_FILL', commission: '0.0000', guaranteedExecutionFee: '0.0000', financing: '0.0000', pl: '0.0000', accountBalance: '10000.00', ...o });

/** EUR_USD long 10000 units opened at 1.0812. */
export const OPEN_LONG = fill({ id: '6430', time: '2026-12-01T09:00:00.123456789Z', orderID: '6429', instrument: 'EUR_USD', units: '10000', price: '1.0812', reason: 'MARKET_ORDER', tradeOpened: { tradeID: '6430', units: '10000', price: '1.0812', halfSpreadCost: '0.5' } });
/** That trade closed in full at 1.0850 by a take profit. */
export const CLOSE_LONG = fill({
  id: '6440', time: '2026-12-01T11:30:00.000000000Z', orderID: '6438', instrument: 'EUR_USD', units: '-10000', price: '1.0850', reason: 'TAKE_PROFIT_ORDER', pl: '38.0000', financing: '-0.1200', commission: '-0.0000',
  tradesClosed: [{ tradeID: '6430', units: '-10000', price: '1.0850', realizedPL: '38.0000', financing: '-0.1200', guaranteedExecutionFee: '0.0000', halfSpreadCost: '0.5' }],
});
/** A short opened on GBP_USD and half of it closed by a market order (tradeReduced). */
export const OPEN_SHORT = fill({ id: '6441', time: '2026-12-01T12:00:00.000000000Z', orderID: '6441', instrument: 'GBP_USD', units: '-20000', price: '1.2700', reason: 'MARKET_ORDER', tradeOpened: { tradeID: '6441', units: '-20000', price: '1.2700' } });
export const REDUCE_SHORT = fill({
  id: '6444', time: '2026-12-01T13:00:00.000000000Z', orderID: '6443', instrument: 'GBP_USD', units: '10000', price: '1.2650', reason: 'MARKET_ORDER_TRADE_CLOSE', pl: '50.0000', commission: '0.4000',
  tradeReduced: { tradeID: '6441', units: '10000', price: '1.2650', realizedPL: '50.0000', financing: '0.0000', guaranteedExecutionFee: '0.0000' },
});
/** Gold long opened before the scan window; only its close is in the batch. */
export const CLOSE_GOLD = fill({
  id: '6450', time: '2026-12-02T08:00:00.000000000Z', orderID: '6449', instrument: 'XAU_USD', units: '-2', price: '2050.50', reason: 'MARKET_ORDER_TRADE_CLOSE', pl: '10.0000',
  tradesClosed: [{ tradeID: '6300', units: '-2', price: '2050.50', realizedPL: '10.0000', financing: '0.0000', guaranteedExecutionFee: '0.0000' }],
});
export const GOLD_TRADE = { trade: { id: '6300', instrument: 'XAU_USD', price: '2045.50', openTime: '2026-11-20T10:00:00.000000000Z', state: 'CLOSED', initialUnits: '2', currentUnits: '0', realizedPL: '10.0000', closeTime: '2026-12-02T08:00:00.000000000Z' }, lastTransactionID: '6450' };
