export const PULL_PLATFORMS = ['dhan', 'ibkr', 'oanda', 'rithmic'] as const;
export type PullPlatform = (typeof PULL_PLATFORMS)[number];
export const isPullPlatform = (p: unknown): p is PullPlatform => PULL_PLATFORMS.includes(p as PullPlatform);

/** The broker rejected the credential (expired, revoked, wrong): the user must paste a new one. */
export class TokenError extends Error {}
/** The broker could not answer now (network, 5xx, rate limit, statement still generating): try again later. */
export class TransientError extends Error {}

export interface PullDeps {
  fetch: typeof fetch;
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Replaces a Rithmic gateway's `wss://<host>:443` address (tests point it at an in-process server). */
  rithmicUrl?: (gateway: string) => string;
  /** Milliseconds left in this invocation; connectors stop starting slices when it runs low. */
  msLeft?: () => number;
  /** A connector calls this as soon as it holds a renewed credential, so the new token is stored before anything else can fail. */
  onRenewed?: (credential: Credential, tokenExpiresAt: string | null) => Promise<void>;
}

/** What the user pasted, per platform. Stored sealed; the fields never leave the server. */
export interface DhanCredential {
  clientId: string;
  accessToken: string;
}
export interface IbkrCredential {
  token: string;
  queryId: string;
}
export interface OandaCredential {
  token: string;
  environment: 'practice' | 'live';
  accountId: string;
}
export interface RithmicCredential {
  username: string;
  password: string;
  systemName: string;
  gateway: string;
}
export type Credential = DhanCredential | IbkrCredential | OandaCredential | RithmicCredential;

/** The part of a stored pull connection a connector reads. */
export interface PullState {
  accountId: string;
  brokerAccount: string;
  /** ISO instant while a history sweep is wanted. */
  backfillFrom: string | null;
  tokenExpiresAt: string | null;
  cursor: Record<string, any> | null;
}

export interface PollResult {
  /** CONTRACT §4 items, oldest first. */
  kind: 'closed' | 'fills';
  items: Record<string, any>[];
  /** Persisted only after the items were ingested. */
  cursor: Record<string, any> | null;
  /** Run again at once: the sweep has more to give. */
  more?: boolean;
  /** The credential is dying or refused: show "Renew" after this poll's items are ingested. */
  needsToken?: boolean;
  /** The backfill sweep reached the present. */
  backfillDone?: boolean;
  /** A renewed credential to store (Dhan RenewToken). */
  credential?: Credential;
  tokenExpiresAt?: string | null;
  /** Shown as `lastError` while the poll still delivered. */
  warning?: string;
  /** When this connection is next due. */
  nextPollAt: string;
}

export interface Connector<C extends Credential = Credential> {
  poll(input: { state: PullState; credential: C; deps: PullDeps }): Promise<PollResult>;
}
