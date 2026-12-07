import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

/** Resolves to the 32-byte AES-256 master key. */
export type MasterKeySource = () => Promise<Buffer>;

/** The credential blob stored on the connection item; every field is base64. */
export interface SealedCredential {
  v: 2;
  iv: string;
  tag: string;
  ct: string;
}

export interface CredentialContext {
  userId: string;
  connectionRef: string;
}

let client: SSMClient | undefined;
let cached: Promise<Buffer> | undefined;

// Read once per container. Replacing the parameter value makes every stored credential unreadable (users must paste their tokens again).
async function loadMasterKey(): Promise<Buffer> {
  const res = await (client ??= new SSMClient({})).send(new GetParameterCommand({ Name: process.env.PULL_MASTER_KEY_PARAM!, WithDecryption: true }));
  const key = Buffer.from(res.Parameter?.Value ?? '', 'base64');
  if (key.length !== 32) throw new Error('PULL_MASTER_KEY_PARAM must hold 32 random bytes, base64');
  return key;
}

const defaultMasterKey: MasterKeySource = () =>
  (cached ??= loadMasterKey().catch((err) => {
    cached = undefined;
    throw err;
  }));

/** Binds the blob to one user's connection: it opens only with the same context. */
const aad = (ctx: CredentialContext) => Buffer.from(JSON.stringify([ctx.userId, ctx.connectionRef]), 'utf8');

/** AES-256-GCM under the stage's master key (SSM SecureString `PULL_MASTER_KEY_PARAM`). */
export async function sealCredential(ctx: CredentialContext, credential: object, masterKey: MasterKeySource = defaultMasterKey): Promise<SealedCredential> {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await masterKey(), iv);
  cipher.setAAD(aad(ctx));
  const ct = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()]);
  return { v: 2, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

export async function openCredential<T = Record<string, unknown>>(ctx: CredentialContext, sealed: SealedCredential, masterKey: MasterKeySource = defaultMasterKey): Promise<T> {
  const decipher = createDecipheriv('aes-256-gcm', await masterKey(), Buffer.from(sealed.iv, 'base64'));
  decipher.setAAD(aad(ctx));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.ct, 'base64')), decipher.final()]).toString('utf8')) as T;
}
