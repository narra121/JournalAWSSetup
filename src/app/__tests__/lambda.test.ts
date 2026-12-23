import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

vi.stubEnv('ORIGIN_VERIFY', 'secret-from-cloudfront');
vi.stubEnv('USER_POOL_ID', 'us-east-1_test');
vi.stubEnv('USER_POOL_CLIENT_ID', 'client');
vi.stubEnv('ALLOWED_ORIGINS', 'https://dev.tradequt.com');

// The Lambda runtime provides `awslambda`; here the wrapped handler is called directly and the response is captured.
(globalThis as any).awslambda = {
  streamifyResponse: (fn: unknown) => fn,
  HttpResponseStream: { from: (stream: any, meta: unknown) => ((stream.meta = meta), stream) },
};

const { handler } = (await import('../lambda')) as unknown as {
  handler: (event: unknown, stream: any, context: unknown) => Promise<void>;
};

function functionUrlEvent(method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return {
    version: '2.0',
    rawPath: path,
    rawQueryString: '',
    headers: { host: 'abc.lambda-url.us-east-1.on.aws', ...headers },
    requestContext: { domainName: 'abc.lambda-url.us-east-1.on.aws', http: { method, path, sourceIp: '203.0.113.9' } },
    body,
    isBase64Encoded: false,
  };
}

async function call(event: unknown) {
  const chunks: Buffer[] = [];
  const stream: any = new Writable({ write: (chunk, _enc, done) => (chunks.push(Buffer.from(chunk)), done()) });
  await handler(event, stream, { awsRequestId: 'lambda-req-1' });
  return { meta: stream.meta, body: Buffer.concat(chunks).toString('utf8') };
}

describe('API function entry (function URL, response streaming)', () => {
  it('refuses a request that did not come through CloudFront', async () => {
    const { meta, body } = await call(functionUrlEvent('GET', '/v1/nope'));
    expect(meta.statusCode).toBe(403);
    expect(JSON.parse(body).errorCode).toBe('FORBIDDEN');
  });

  it('serves a request carrying the secret and uses the Lambda request id', async () => {
    const { meta, body } = await call(functionUrlEvent('GET', '/v1/nope', { 'x-origin-verify': 'secret-from-cloudfront' }));
    expect(meta.statusCode).toBe(404);
    expect(meta.headers['x-request-id']).toBe('lambda-req-1');
    expect(JSON.parse(body).errorCode).toBe('ROUTE_NOT_FOUND');
  });

  it('refuses a wrong secret of the same length', async () => {
    const { meta } = await call(functionUrlEvent('POST', '/v1/nope', { 'x-origin-verify': 'secret-from-cloudfronT' }, '{}'));
    expect(meta.statusCode).toBe(403);
  });
});
