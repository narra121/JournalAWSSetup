import type { MiddlewareHandler } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import { defaultsFor, errorBody } from '../../shared/apiError';
import type { AppEnv } from '../types';

/** Header CloudFront adds to every origin request (template.yaml `OriginCustomHeaders` on `ApiDistribution`). */
export const ORIGIN_HEADER = 'x-origin-verify';

/** The function URL is public (`AuthType: NONE`); only requests that came through CloudFront carry the secret. */
export function requireOrigin(secret: string): MiddlewareHandler<AppEnv> {
  const expected = Buffer.from(secret);
  return async (c, next) => {
    const given = Buffer.from(c.req.header(ORIGIN_HEADER) ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return c.json(errorBody('FORBIDDEN', defaultsFor(403).message), 403);
    }
    return next();
  };
}
