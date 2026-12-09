import { streamHandle } from 'hono/aws-lambda';
import { featureRoutes } from '../features/index';
import { createApp } from './app';

/** Entry of the API function. The function URL runs in RESPONSE_STREAM mode because `/v1/chat` answers with server-sent events. */
export const handler = streamHandle(createApp({ featureRoutes, originSecret: process.env.ORIGIN_VERIFY }));
