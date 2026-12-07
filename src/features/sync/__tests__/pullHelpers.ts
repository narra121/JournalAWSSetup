import { randomBytes } from 'node:crypto';
import type { MasterKeySource } from '../pull/crypto';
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

/** A fixed random master key, as the SSM parameter would hold. */
export function fakeMasterKey(): MasterKeySource {
  const key = randomBytes(32);
  return async () => key;
}
