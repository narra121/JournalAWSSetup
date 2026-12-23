import type { Hono } from 'hono';
import type { AppEnv } from '../app/types';
import { dynamoAccounts, userTimeZone } from './analysis/load';
import { analysisApp } from './analysis/routes';
import { chatApp } from './chat/routes';
import { importApp } from './import/routes';
import { insightsApp } from './insights/routes';
import { reportsApp } from './reports/routes';
import { ingestApp } from './sync/ingestRoutes';
import { syncApp } from './sync/syncRoutes';
import { dynamoTradeSource } from './trades-repo';

/** Mounted by src/app under `/v1<basePath>` behind the auth + entitlements middleware (CONTRACT §3). */
export const featureRoutes: { basePath: string; app: Hono<AppEnv>; auth?: 'user' | 'apiKey' }[] = [
  { basePath: '/import', app: importApp() },
  { basePath: '/insights', app: insightsApp() },
  { basePath: '/chat', app: chatApp() },
  { basePath: '/reports', app: reportsApp() },
  { basePath: '/sync', app: syncApp() },
  { basePath: '/ingest', app: ingestApp(), auth: 'apiKey' },
  { basePath: '/analysis', app: analysisApp({ trades: dynamoTradeSource, accounts: dynamoAccounts, timeZone: userTimeZone }) },
];

export { generateInsight } from './insights/service';
export { defaultInsightDeps } from './insights/routes';
