import { TransientError, type PullDeps } from './types';

export interface HttpReply {
  status: number;
  text: string;
  json: any;
}

export const REQUEST_TIMEOUT_MS = 20_000;
/** A connection (or the next slice, round or page of one) starts only when this much of the invocation is left. */
export const MIN_MS_LEFT = 60_000;

/**
 * One request. A network failure or timeout becomes a TransientError that names only the vendor, never the URL (some carry the token).
 * A non-2xx answer is a TransientError carrying `status`, except 401 and 403, which the caller maps to a refused token;
 * `raw` hands every status to a caller that reads the vendor's own error codes (Dhan).
 */
export async function send(deps: PullDeps, vendor: string, url: string, headers: Record<string, string>, opts: { raw?: boolean } = {}): Promise<HttpReply> {
  let res: Response;
  let text: string;
  try {
    res = await deps.fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    text = await res.text();
  } catch {
    throw new TransientError(`Could not reach ${vendor}. Will retry.`);
  }
  if (!opts.raw && !res.ok && res.status !== 401 && res.status !== 403) {
    throw Object.assign(new TransientError(`${vendor} answered ${res.status}. Will retry.`), { status: res.status });
  }
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Not JSON (Flex answers XML).
  }
  return { status: res.status, text, json };
}

export const DAY_MS = 86_400_000;
export const addDays = (date: string, n: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
