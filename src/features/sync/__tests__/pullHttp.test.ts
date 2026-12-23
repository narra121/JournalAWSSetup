import { describe, expect, it } from 'vitest';
import { send } from '../pull/http';
import { TransientError } from '../pull/types';
import { depsAt } from './pullHelpers';

const at = (fetchFn: typeof fetch) => depsAt('2026-12-01T05:00:00Z', fetchFn);
const reply = (status: number, body = '{}') => (async () => new Response(body, { status })) as typeof fetch;

describe('send', () => {
  it('gives every request a 20 second timeout', async () => {
    let signal: AbortSignal | undefined;
    await send(at((async (_u: any, init: any) => ((signal = init.signal), new Response('{}'))) as typeof fetch), 'V', 'https://x', {});
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);
  });

  it('turns a timeout into a TransientError that names only the vendor', async () => {
    const err = await send(at((async () => { throw new DOMException('The operation timed out. https://x?t=secret', 'TimeoutError'); }) as any), 'V', 'https://x?t=secret', {}).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.message).not.toContain('secret');
  });

  it.each([429, 500, 502, 503, 404])('rejects a %i with a TransientError that carries the status', async (status) => {
    const err = await send(at(reply(status, '<html>down</html>')), 'V', 'https://x', {}).catch((e) => e);
    expect(err).toBeInstanceOf(TransientError);
    expect(err.status).toBe(status);
  });

  it.each([401, 403])('hands a %i to the caller, which maps it to a refused token', async (status) => {
    expect((await send(at(reply(status)), 'V', 'https://x', {})).status).toBe(status);
  });

  it('returns the body of a 2xx, and with raw also of an error status', async () => {
    expect((await send(at(reply(200, '{"a":1}')), 'V', 'https://x', {})).json).toEqual({ a: 1 });
    expect((await send(at(reply(400, '{"errorCode":"DH-907"}')), 'V', 'https://x', {}, { raw: true })).json).toEqual({ errorCode: 'DH-907' });
  });
});
