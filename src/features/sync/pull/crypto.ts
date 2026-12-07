import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';

export interface KmsLike {
  send(command: any): Promise<any>;
}

/** The credential blob stored on the connection item; every field is base64. */
export interface SealedCredential {
  v: 1;
  /** The data key, encrypted by KMS. */
  key: string;
  iv: string;
  tag: string;
  ct: string;
}

export interface CredentialContext {
  userId: string;
  connectionRef: string;
}

let client: KMSClient | undefined;
const defaultKms = (): KmsLike => (client ??= new KMSClient({}));

/** AES-256-GCM under a fresh KMS data key. The encryption context binds the blob to one user's connection. */
export async function sealCredential(ctx: CredentialContext, credential: object, kms: KmsLike = defaultKms(), keyId = process.env.PULL_KMS_KEY_ID!): Promise<SealedCredential> {
  const dk = await kms.send(new GenerateDataKeyCommand({ KeyId: keyId, KeySpec: 'AES_256', EncryptionContext: { ...ctx } }));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(dk.Plaintext), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()]);
  return { v: 1, key: Buffer.from(dk.CiphertextBlob).toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

export async function openCredential<T = Record<string, unknown>>(ctx: CredentialContext, sealed: SealedCredential, kms: KmsLike = defaultKms()): Promise<T> {
  const dk = await kms.send(new DecryptCommand({ CiphertextBlob: Buffer.from(sealed.key, 'base64'), EncryptionContext: { ...ctx } }));
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(dk.Plaintext), Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.ct, 'base64')), decipher.final()]).toString('utf8')) as T;
}
