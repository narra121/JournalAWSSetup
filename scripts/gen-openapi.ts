// Generates docs/openapi.yaml from the route table (src/app/routes.ts) plus the routes the Hono app adds itself.
// Usage: bun scripts/gen-openapi.ts
import { writeFileSync } from 'node:fs';
import jsYaml from 'js-yaml';
import { LEGACY_ROUTES, type AuthGroup } from '../src/app/routes';

type SpecAuth = AuthGroup | 'apiKey';
type Extra = { method: string; path: string; auth: AuthGroup; summary: string; gated?: 'quota' | 'plan' };

/** Routes registered in src/app/app.ts and the sub-apps under src/app (features' routes are listed after the loop below). */
const EXTRA: Extra[] = [
  { method: 'GET', path: '/v1/me/entitlements', auth: 'cognito', summary: 'Plan, limits, usage this month, reset date, billing currency, writable accounts' },
  { method: 'POST', path: '/v1/billing/checkout', auth: 'cognito', summary: 'Stripe Checkout session for Pro (interval month|year)' },
  { method: 'POST', path: '/v1/billing/portal', auth: 'cognito', summary: 'Stripe Customer Portal session' },
  { method: 'GET', path: '/v1/auth/export', auth: 'cognito', summary: 'Export all account data (JSON download)' },
  { method: 'DELETE', path: '/v1/auth/account', auth: 'cognito', summary: 'Delete the account and all data (irreversible)' },
  { method: 'POST', path: '/v1/auth/logout-all', auth: 'cognito', summary: 'Sign out of every session' },
  { method: 'POST', path: '/v1/uploads/images', auth: 'cognito', summary: 'Presigned PUT for one screenshot (png/jpeg/webp, at most 2 MiB)' },
  { method: 'POST', path: '/v1/trades/restore', auth: 'cognito', summary: 'Restore soft-deleted trades (30-day window)' },
  { method: 'POST', path: '/v1/trades/bulk-update', auth: 'cognito', summary: 'Apply one change set (set/add/remove) to up to 200 trades' },
  { method: 'GET', path: '/v1/goals/history', auth: 'cognito', summary: 'Goal results and rule compliance per past week or month' },
  { method: 'GET', path: '/v1/journal/days', auth: 'cognito', summary: 'Day notes (plan / review) in a date range' },
  { method: 'PUT', path: '/v1/journal/days/{date}', auth: 'cognito', summary: 'Create, update or clear one day note' },
];

const quota402 = { description: 'Monthly quota exhausted (errorCode QUOTA_EXCEEDED) or feature not in the plan (PLAN_REQUIRED)', content: { 'application/json': { schema: { $ref: '#/components/schemas/PaymentRequired' } } } };
const METERED = new Set(['POST /v1/trades/extract', 'POST /v1/enhance-text']);
const GATED = new Set([
  'POST /v1/accounts', 'PUT /v1/accounts/{accountId}', 'PATCH /v1/accounts/{accountId}/status',
  'POST /v1/trades', 'PUT /v1/trades/{tradeId}', 'DELETE /v1/trades/{tradeId}',
  'POST /v1/trades/bulk-update', 'POST /v1/trades/bulk-delete', 'POST /v1/trades/restore', 'GET /v1/stats',
]);

const security = (auth: SpecAuth) => (auth === 'public' ? [] : auth === 'admin' ? [{ AdminToken: [] }] : auth === 'apiKey' ? [{ ApiKey: [] }, { ApiKeyHeader: [] }] : [{ CognitoToken: [] }]);
const toPath = (p: string) => p.replace('{imageId+}', '{imageId}');

const paths: Record<string, Record<string, unknown>> = {};
const add = (method: string, path: string, auth: SpecAuth, summary: string, can402: boolean) => {
  const key = toPath(path);
  (paths[key] ??= {})[method.toLowerCase()] = {
    summary,
    tags: [path.split('/')[2] ?? 'root'],
    security: security(auth),
    parameters: [...path.matchAll(/\{(\w+)\+?\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } })),
    responses: {
      '200': { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/Envelope' } } } },
      '400': { description: 'Validation error (error.fields lists each problem)', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
      ...(auth === 'public' ? {} : { '401': { description: auth === 'apiKey' ? 'Missing, revoked or malformed API key (errorCode INVALID_API_KEY)' : 'Missing or invalid token', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } } }),
      ...(can402 ? { '402': quota402 } : {}),
      default: { description: 'Any other error (404, 409, 429 with error.retryAfter, 5xx): the same ApiError body', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } } },
    },
  };
};

for (const r of LEGACY_ROUTES) {
  const k = `${r.method} ${r.path}`;
  add(r.method, r.path, r.auth, k, METERED.has(k) || GATED.has(k));
}
for (const e of EXTRA) add(e.method, e.path, e.auth, e.summary, !!e.gated);
add('GET', '/v1/import/sources', 'cognito', 'Supported broker file formats (features)', false);
add('POST', '/v1/import/parse', 'cognito', 'Parse a broker file (features; quota broker_import)', true);
add('GET', '/v1/insights', 'cognito', 'List saved AI insights (features)', false);
add('POST', '/v1/insights/generate', 'cognito', 'Generate an AI insight (features; quota ai_insight)', true);
add('GET', '/v1/insights/{id}', 'cognito', 'One saved AI insight (features)', false);
add('GET', '/v1/insights/focus', 'cognito', 'Active focus rule and kept/broken since it started (features)', false);
add('PUT', '/v1/insights/focus', 'cognito', 'Set the one focus rule {rule, text?, findingKey?} (features)', false);
add('DELETE', '/v1/insights/focus', 'cognito', 'Clear the focus rule (features)', false);
add('GET', '/v1/insights/settings', 'cognito', 'Insight settings {useNotes} (features)', false);
add('PUT', '/v1/insights/settings', 'cognito', 'Switch sending notes to the model {useNotes} (features)', false);
add('POST', '/v1/insights/{id}/feedback', 'cognito', 'Useful / not useful per finding key; not useful mutes it 30 days (features)', false);
add('GET', '/v1/insights/debrief/{tradeId}', 'cognito', 'Debrief checks of one trade (features)', false);
add('GET', '/v1/chat/sessions', 'cognito', 'List chat sessions (features)', false);
add('POST', '/v1/chat/sessions', 'cognito', 'Start a chat session (features)', false);
add('GET', '/v1/chat/sessions/{id}/messages', 'cognito', 'Messages of a chat session (features)', false);
add('DELETE', '/v1/chat/sessions/{id}', 'cognito', 'Delete a chat session (features)', false);
add('POST', '/v1/chat/sessions/{id}/messages', 'cognito', 'AI chat message, text/event-stream, body {content, accountId?}; 422 MIXED_CURRENCY when all accounts span currencies (features; quota ai_chat)', true);
add('GET', '/v1/reports/tax', 'cognito', 'Tax report for a financial year, ?fy=2026-27 (features; plan feature tax_report)', true);
add('GET', '/v1/analysis', 'cognito', 'Analytics for one currency and period, ?accountId=&from=&to=[&dailyLossLimit=] (features)', false);
add('POST', '/v1/analysis/what-if', 'cognito', 'Replay a period without the trades a rule would block (features)', false);
add('POST', '/v1/analysis/query', 'cognito', 'One analysis question: stats, sequence, whatIf, trades, compare (features)', false);
add('GET', '/v1/sync/keys', 'cognito', 'Active sync API keys of the user (id, name, last4, createdAt, lastUsedAt; never the secret) (features)', false);
add('POST', '/v1/sync/keys', 'cognito', 'Create a sync API key {name}; the secret is returned once; at most 10 active (features)', false);
add('DELETE', '/v1/sync/keys/{keyId}', 'cognito', 'Revoke a sync API key (features)', false);
add('GET', '/v1/sync/connections', 'cognito', 'Broker connections seen by the add-ons with status pending|bound|ignored|disconnected (features)', false);
add('POST', '/v1/sync/connections/{ref}/bind', 'cognito', 'Bind a connection to a TradeQut account {accountId | newAccountName, history, fromDate?}; 409 BROKER_ACCOUNT_CONFLICT (features)', false);
add('POST', '/v1/sync/connections/{ref}/ignore', 'cognito', 'Ignore a connection (features)', false);
add('POST', '/v1/sync/connections/{ref}/disconnect', 'cognito', 'Disconnect a connection and clear its backfill; a server-pull connection also deletes its stored token; allowed when the plan is read-only (features)', false);
add('POST', '/v1/sync/pulls/connect', 'cognito', 'Connect a broker API for server pulls {platform: dhan|ibkr|oanda|rithmic, token fields, backfill}; 400 TOKEN_REJECTED|ACCOUNT_REQUIRED, 502 BROKER_UNAVAILABLE, 409 BROKER_ACCOUNT_CONFLICT|SOURCE_ALREADY_SYNCING (features)', false);
add('PUT', '/v1/sync/pulls/{ref}/token', 'cognito', 'Replace the stored broker token of a server-pull connection and resume polling (features)', false);
add('POST', '/v1/sync/pulls/{ref}/test', 'cognito', 'Check the stored broker token of a server-pull connection; a refused token sets needsToken (features)', false);
add('POST', '/v1/sync/pulls/{ref}/sync', 'cognito', 'Poll a server-pull connection at the next 15-minute tick; 429 when polled under 5 minutes ago, 409 CONNECTION_DISCONNECTED, 400 when it needs a token (features)', false);
add('GET', '/v1/sync/pulls/rithmic/gateways', 'cognito', 'Rithmic connect points enabled by RITHMIC_GATEWAYS; empty hides Rithmic (features)', false);
add('GET', '/v1/sync/pulls/rithmic/systems', 'cognito', 'Rithmic system names of a gateway (?gateway=), no login, cached 1 h; 400 unknown gateway, 502 BROKER_UNAVAILABLE (features)', false);
add('POST', '/v1/sync/connections/{ref}/backfill', 'cognito', 'Ask the add-on to re-send history from {fromDate} on a bound connection (features)', false);
add('GET', '/v1/sync/held', 'cognito', 'Held trades awaiting a decision: possible_duplicate, overlap, orphan (features)', false);
add('POST', '/v1/sync/held/{heldId}/keep', 'cognito', 'Keep a held trade as a new trade; an orphan answers 409 NOT_KEEPABLE (features)', false);
add('POST', '/v1/sync/held/{heldId}/discard', 'cognito', 'Discard a held trade (features)', false);
add('POST', '/v1/ingest/heartbeat', 'apiKey', 'Add-on heartbeat {platform, addonVersion, brokerServer, brokerAccount, ...}: connection status and backfillFrom (API key; 60 requests/min per key)', false);
add('POST', '/v1/ingest/trades', 'apiKey', 'Add-on batch of up to 100 closed trades or fills (256 KB, JSON whatever the Content-Type); per-item results created|duplicate|held|open|error; items [] only with backfillComplete (API key; 402 PLAN_REQUIRED)', true);

const doc = {
  openapi: '3.0.3',
  info: {
    title: 'TradeQut API',
    version: '2.0.0',
    description: 'Generated by scripts/gen-openapi.ts from src/app/routes.ts. Success bodies are { success, message, data }; every non-2xx body is ApiError (README "API"). Unknown routes answer 404 ROUTE_NOT_FOUND. After the free trial (or a lapsed Pro) every signed-in write answers 402 TRIAL_EXPIRED, except billing, /subscriptions*, POST /sync/connections/{ref}/disconnect, DELETE /auth/account, POST /auth/logout-all, PUT /user/notifications and POST /analysis/what-if|query.',
  },
  servers: [{ url: 'https://api.tradequt.com' }, { url: 'https://api-dev.tradequt.com' }],
  components: {
    securitySchemes: {
      CognitoToken: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT (Cognito id or access token, verified in-process)' },
      AdminToken: { type: 'http', scheme: 'bearer', bearerFormat: 'Admin JWT from POST /v1/admin/login' },
      ApiKey: { type: 'http', scheme: 'bearer', bearerFormat: 'Sync API key tq_live_... from POST /v1/sync/keys' },
      ApiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
    },
    schemas: {
      Envelope: {
        type: 'object',
        required: ['success', 'message'],
        properties: {
          success: { type: 'boolean' },
          message: { type: 'string' },
          data: {},
        },
      },
      ApiError: {
        type: 'object',
        required: ['success', 'message', 'errorCode', 'errorMessage'],
        properties: {
          success: { type: 'boolean', enum: [false] },
          message: { type: 'string', description: 'Plain text for a trader, shown as is' },
          errorCode: { type: 'string', description: 'Stable UPPER_SNAKE_CASE code' },
          errorMessage: { type: 'string', description: 'Always equal to message (older clients)' },
          error: {
            type: 'object',
            description: 'The one place for machine-readable extras; absent when there are none',
            required: ['code'],
            properties: {
              code: { type: 'string', description: 'Same as errorCode' },
              retryAfter: { type: 'integer', description: '429: seconds to wait (also the Retry-After header)' },
              fields: { type: 'array', description: '400: one entry per invalid field', items: { type: 'object', required: ['field', 'message'], properties: { field: { type: 'string' }, message: { type: 'string' } } } },
              feature: { type: 'string', description: '402: the quota or plan feature' },
              plan: { type: 'string', enum: ['free', 'trial', 'pro'] },
              limit: { type: 'integer' },
              used: { type: 'integer' },
              resetsAt: { type: 'string', format: 'date-time' },
              requiredPlan: { type: 'string' },
              allowedAccountIds: { type: 'array', items: { type: 'string' } },
            },
          },
          requestId: { type: 'string', description: '5xx: matches the access log line' },
        },
      },
      PaymentRequired: {
        type: 'object',
        required: ['success', 'errorCode', 'error'],
        properties: {
          success: { type: 'boolean', enum: [false] },
          message: { type: 'string' },
          errorCode: { type: 'string', enum: ['QUOTA_EXCEEDED', 'PLAN_REQUIRED', 'TRIAL_EXPIRED'] },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              feature: { type: 'string' },
              plan: { type: 'string', enum: ['free', 'trial', 'pro'] },
              limit: { type: 'integer' },
              used: { type: 'integer' },
              resetsAt: { type: 'string', format: 'date-time' },
              requiredPlan: { type: 'string' },
              allowedAccountIds: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
  },
  paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
};

writeFileSync('docs/openapi.yaml', jsYaml.dump(doc, { lineWidth: 120, noRefs: true }));
console.log(`wrote docs/openapi.yaml with ${Object.keys(doc.paths).length} paths`);
