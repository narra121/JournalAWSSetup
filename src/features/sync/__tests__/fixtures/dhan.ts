// Recorded shapes from the official DhanHQ v2 docs export, https://docs.dhanhq.co/docs-export.md (generated 2026-11-25):
//   Trade History     GET https://api.dhan.co/v2/trades/{from-date}/{to-date}/{page-number}   header access-token
//   Renew Token       GET https://api.dhan.co/v2/RenewToken                                   headers access-token, dhanClientId
//   Trading API Error DH-901 invalid or expired token, DH-904 rate limit, DH-905 input exception, DH-907 no data
// The equity row is the docs' sample response. The option and future rows follow the documented field list; their values
// (customSymbol text, drvExpiryDate format) are illustrative and UNVERIFIED against a live account.

export const EQUITY_BUY = {
  dhanClientId: '1000000132', orderId: '112111182198', exchangeOrderId: '1100000012345678', exchangeTradeId: '50012345',
  transactionType: 'BUY', exchangeSegment: 'NSE_EQ', productType: 'INTRADAY', orderType: 'MARKET', customSymbol: 'Vodafone Idea',
  securityId: '14366', tradedQuantity: 100, tradedPrice: 12.97, isin: 'INE669E01016', instrument: 'EQUITY', sebiTax: 0, stt: 0.01,
  brokerageCharges: 0, serviceTax: 0, exchangeTransactionCharges: 0, stampDuty: 0, createTime: '2026-11-13 09:15:02', updateTime: '2026-11-13 09:15:03',
  exchangeTime: '2026-11-13 09:15:03', drvExpiryDate: 'NA', drvOptionType: 'NA', drvStrikePrice: 0,
};

export const EQUITY_SELL = { ...EQUITY_BUY, orderId: '112111182199', exchangeTradeId: '50012399', transactionType: 'SELL', tradedPrice: 13.4, exchangeTime: '2026-11-13 10:02:41' };

export const OPTION_BUY = {
  ...EQUITY_BUY, orderId: '112111182300', exchangeTradeId: '60000001', exchangeSegment: 'NSE_FNO', customSymbol: 'NIFTY 25 DEC 24000 CALL', securityId: '45678',
  tradedQuantity: 75, tradedPrice: 102.5, isin: 'NA', instrument: 'OPTIDX', exchangeTime: '2026-12-01 09:31:00', drvExpiryDate: '2026-12-25', drvOptionType: 'CALL', drvStrikePrice: 24000,
};

export const DH901 = { errorType: 'Invalid_Authentication', errorCode: 'DH-901', errorMessage: 'Client ID or user generated access token is invalid or expired.' };
export const DH907 = { errorType: 'Data_Error', errorCode: 'DH-907', errorMessage: 'Unable to fetch data due to incorrect parameters or no data present' };

export const RENEWED = {
  dhanClientId: '1000000132', dhanClientName: 'JOHN DOE', dhanClientUcc: 'ABCD12345E', givenPowerOfAttorney: true,
  accessToken: 'renewed-token-value', expiryTime: '2026-12-08T09:00:00.000',
};
