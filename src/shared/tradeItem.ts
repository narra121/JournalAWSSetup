import { calcPnL } from './utils/pnl';
import { contractFields } from './tradeFields';

/** Shared risk/reward calculation for both bulk and single paths */
function calculateRiskReward(t: { riskRewardRatio?: any; entryPrice?: any; exitPrice?: any; stopLoss?: any }): number | null {
  const num = (v: any) => (v === undefined || v === null || v === '' ? null : Number(v));
  const rr = num(t.riskRewardRatio);
  if (rr != null) return rr;
  const entry = num(t.entryPrice);
  const exit = num(t.exitPrice);
  if (entry != null && exit != null) {
    const sl = num(t.stopLoss);
    if (sl != null && sl !== entry) {
      const risk = Math.abs(entry - sl);
      const reward = Math.abs(exit - entry);
      return risk > 0 ? Number((reward / risk).toFixed(4)) : 0;
    }
    return 0;
  }
  return null;
}

const num = (v: any) => (v === undefined || v === null || v === '' ? null : Number(v));

/** The stored item of one account. P&L is the client's value, else the shared formula (undefined side or prices leave it null). */
export function buildItem(userId: string, t: any, o: { tradeId: string; accountId: string; images: any[]; now: string; idempotencyKey?: string }): any {
  const entryPrice = num(t.entryPrice);
  const exitPrice = num(t.exitPrice);
  const quantity = Number(t.quantity);
  const pnl = num(t.pnl) ?? (Number.isNaN(quantity) ? undefined : calcPnL({ side: t.side, entryPrice, exitPrice, quantity, contractMultiplier: t.contractMultiplier })) ?? null;
  const item: any = {
    userId,
    tradeId: o.tradeId,
    accountId: o.accountId || '-1',
    symbol: t.symbol,
    side: t.side,
    quantity,
    openDate: t.openDate,
    closeDate: t.closeDate || null,
    entryPrice,
    exitPrice,
    stopLoss: num(t.stopLoss),
    takeProfit: num(t.takeProfit),
    pnl,
    riskRewardRatio: calculateRiskReward(t),
    setupType: t.setupType || null,
    marketCondition: t.marketCondition || null,
    tradingSession: t.tradingSession || null,
    tradeNotes: t.tradeNotes || null,
    mistakes: Array.isArray(t.mistakes) ? t.mistakes : [],
    lessons: Array.isArray(t.lessons) ? t.lessons : [],
    newsEvents: Array.isArray(t.newsEvents) ? t.newsEvents : [],
    outcome: t.outcome,
    tags: Array.isArray(t.tags) ? t.tags : [],
    brokenRuleIds: Array.isArray(t.brokenRuleIds) ? t.brokenRuleIds : [],
    reviewed: t.reviewed === true,
    ...contractFields(t),
    images: o.images,
    createdAt: o.now,
    updatedAt: o.now,
  };
  if (o.idempotencyKey) item.idempotencyKey = `${o.idempotencyKey}-${item.accountId}`;
  return item;
}
