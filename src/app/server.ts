import { serve } from '@hono/node-server';
import { featureRoutes } from '../features/index';
import { createApp } from './app';

// Local server only (`bun dev`); the deployed entry is src/app/lambda.ts.
const app = createApp({ featureRoutes });
const port = Number(process.env.PORT || 3001);

serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, (info) => {
  console.log(JSON.stringify({ msg: 'listening', hostname: info.address, port: info.port }));
});
