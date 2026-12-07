import { TransientError, type PullDeps } from './types';

export interface HttpReply {
  status: number;
  text: string;
  json: any;
}

/** One request. A network failure becomes a TransientError that names only the vendor, never the URL (some carry the token). */
export async function send(deps: PullDeps, vendor: string, url: string, headers: Record<string, string>): Promise<HttpReply> {
  let res: Response;
  try {
    res = await deps.fetch(url, { method: 'GET', headers });
  } catch {
    throw new TransientError(`Could not reach ${vendor}. Will retry.`);
  }
  const text = await res.text();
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
