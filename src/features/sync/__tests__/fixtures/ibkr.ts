// Shapes from the IBKR Flex Web Service guide, https://www.ibkrguides.com/clientportal/performanceandstatements/flex3.htm
//   SendRequest   https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest?t=<token>&q=<queryId>&v=3[&fd=yyyymmdd&td=yyyymmdd]
//   GetStatement  https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement?t=<token>&q=<referenceCode>&v=3
// Error codes: https://www.ibkrguides.com/clientportal/performanceandstatements/flex3error.htm (1012 expired, 1013 IP restriction,
// 1014 invalid query, 1015 invalid token, 1018 rate limit, 1019 in progress). Trade attributes: https://www.ibkrguides.com/reportingreference/reportguide/tradesfq.htm
// The <Trade> rows are built from that attribute list; the dateTime layout (yyyyMMdd;HHmmss) is the Flex default, its time zone
// and the surrounding wrapper elements are UNVERIFIED against a live statement.

export const SEND_OK = `<FlexStatementResponse timestamp='01 December, 2026 10:12 AM EST'><Status>Success</Status><ReferenceCode>1234567890</ReferenceCode><Url>https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement</Url></FlexStatementResponse>`;

export const fail = (code: number, message: string, status = 'Fail') =>
  `<FlexStatementResponse timestamp='01 December, 2026 10:12 AM EST'><Status>${status}</Status><ErrorCode>${code}</ErrorCode><ErrorMessage>${message}</ErrorMessage></FlexStatementResponse>`;

export const IN_PROGRESS = fail(1019, 'Statement generation in progress. Please try again shortly.', 'Warn');
export const TOKEN_EXPIRED = fail(1012, 'Token has expired.');
export const TOKEN_INVALID = fail(1015, 'Token is invalid.');
/** Seen live on api-dev for a malformed token (2026-12-07). */
export const INVALID_REQUEST = fail(1020, 'Invalid request or unable to validate request.');

const trade = (a: Record<string, string>) => `<Trade ${Object.entries({ accountId: 'U1234567', currency: 'USD', levelOfDetail: 'EXECUTION', transactionType: 'ExchTrade', ...a }).map(([k, v]) => `${k}="${v}"`).join(' ')} />`;

export const STK_BUY = { assetCategory: 'STK', symbol: 'AAPL', description: 'APPLE INC', multiplier: '1', exchange: 'NASDAQ', tradeDate: '20261201', dateTime: '20261201;093001', quantity: '100', tradePrice: '150.25', ibCommission: '-1.00', ibCommissionCurrency: 'USD', buySell: 'BUY', openCloseIndicator: 'O', tradeID: '9000000001', ibExecID: '0000e0d5.65f00001.01.01', ibOrderID: '777001' };
export const STK_SELL = { ...STK_BUY, tradeDate: '20261201', dateTime: '20261201;101500', quantity: '-100', tradePrice: '152.00', buySell: 'SELL', openCloseIndicator: 'C', tradeID: '9000000002', ibExecID: '0000e0d5.65f00002.01.01', ibOrderID: '777002', ibCommission: '-1.10' };
export const FUT_BUY = { assetCategory: 'FUT', symbol: 'ESZ6', description: 'ES DEC26', multiplier: '50', exchange: 'CME', tradeDate: '20261201', dateTime: '20261201;110000', quantity: '2', tradePrice: '5000.25', ibCommission: '-4.20', ibCommissionCurrency: 'USD', buySell: 'BUY', openCloseIndicator: 'O', tradeID: '9000000003', ibOrderID: '777003' };
export const OPT_BUY = { assetCategory: 'OPT', symbol: 'AAPL  261218C00200000', underlyingSymbol: 'AAPL', multiplier: '100', strike: '200', expiry: '20261218', putCall: 'C', exchange: 'CBOE', tradeDate: '20261201', dateTime: '20261201;120000', quantity: '1', tradePrice: '2.35', ibCommission: '-0.65', ibCommissionCurrency: 'USD', buySell: 'BUY', openCloseIndicator: 'O', tradeID: '9000000004', ibOrderID: '777004' };
export const ORDER_LEVEL = { ...STK_BUY, levelOfDetail: 'ORDER', tradeID: '9000000099' };
export const REBATE = { ...STK_BUY, tradeID: '9000000005', ibCommission: '0.35' };
export const CANCEL = { ...STK_BUY, tradeID: '9000000006', buySell: 'BUY (Ca.)' };
export const BOND = { ...STK_BUY, tradeID: '9000000007', assetCategory: 'BOND' };
export const OTHER_ACCOUNT = { ...STK_BUY, tradeID: '9000000008', accountId: 'U7654321' };

export const statement = (rows: Record<string, string>[], accountId = 'U1234567') =>
  `<FlexQueryResponse queryName="TradeQut" type="AF"><FlexStatements count="1"><FlexStatement accountId="${accountId}" fromDate="20261125" toDate="20261201" period="Last7Days" whenGenerated="20261202;010101"><Trades>${rows.map(trade).join('')}</Trades></FlexStatement></FlexStatements></FlexQueryResponse>`;
