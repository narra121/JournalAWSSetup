import { randomBytes } from 'node:crypto';
import type { KmsLike } from '../pull/crypto';
import type { PullDeps } from '../pull/types';

export interface Call {
  url: string;
  headers: Record<string, string>;
}
type Reply = { status?: number; body?: unknown; text?: string };

/** A fetch that answers from `routes` (first match wins; a function route sees the call count of its pattern) and records every call. */
export function mockFetch(routes: [RegExp, Reply | ((n: number, url: string) => Reply)][]) {
  const calls: Call[] = [];
  const counts = new Map<RegExp, number>();
  const fetchFn = (async (input: any, init: any = {}) => {
    const url = String(input);
    calls.push({ url, headers: { ...(init.headers ?? {}) } });
    const route = routes.find(([re]) => re.test(url));
    if (!route) throw new Error(`mockFetch: no route for ${url}`);
    const n = counts.get(route[0]) ?? 0;
    counts.set(route[0], n + 1);
    const reply = typeof route[1] === 'function' ? route[1](n, url) : route[1];
    const text = reply.text ?? JSON.stringify(reply.body ?? null);
    return new Response(text, { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { fetch: fetchFn, calls };
}

export const depsAt = (iso: string, fetchFn: typeof fetch): PullDeps => ({ fetch: fetchFn, now: () => new Date(iso), sleep: async () => undefined });

/** Behaves like KMS for the two calls used: the data key is returned in the clear and as a blob only the same encryption context opens. */
export function fakeKms(): KmsLike & { sent: string[] } {
  const keys = new Map<string, { key: Buffer; context: string }>();
  const sent: string[] = [];
  return {
    sent,
    send: async (cmd: any) => {
      const name = cmd.constructor.name;
      sent.push(name);
      if (name === 'GenerateDataKeyCommand') {
        const key = randomBytes(32);
        const blob = randomBytes(24);
        keys.set(blob.toString('hex'), { key, context: JSON.stringify(cmd.input.EncryptionContext) });
        return { Plaintext: key, CiphertextBlob: blob };
      }
      const entry = keys.get(Buffer.from(cmd.input.CiphertextBlob).toString('hex'));
      if (!entry || entry.context !== JSON.stringify(cmd.input.EncryptionContext)) throw Object.assign(new Error('InvalidCiphertext'), { name: 'InvalidCiphertextException' });
      return { Plaintext: entry.key };
    },
  };
}
