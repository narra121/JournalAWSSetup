import { describe, expect, it } from 'vitest';
import { openCredential, sealCredential, type KmsLike } from '../pull/crypto';
import { fakeKms } from './pullHelpers';

const ctx = { userId: 'u1', connectionRef: 'c_abc' };
const secret = { accessToken: 'eyJ.super-secret-token.sig', clientId: '1000000001' };

describe('credential envelope', () => {
  it('round-trips a credential and keeps the token out of the stored blob', async () => {
    const kms = fakeKms();
    const sealed = await sealCredential(ctx, secret, kms, 'key-1');
    expect(JSON.stringify(sealed)).not.toContain('super-secret-token');
    expect(await openCredential(ctx, sealed, kms)).toEqual(secret);
  });

  it('asks KMS for a data key under the configured key id and the connection context', async () => {
    const kms = fakeKms();
    const seen: any[] = [];
    const spy: KmsLike = { send: async (c: any) => (seen.push(c.input), kms.send(c)) };
    await sealCredential(ctx, secret, spy, 'key-1');
    expect(seen[0]).toMatchObject({ KeyId: 'key-1', KeySpec: 'AES_256', EncryptionContext: { userId: 'u1', connectionRef: 'c_abc' } });
  });

  it('does not open under another connection', async () => {
    const kms = fakeKms();
    const sealed = await sealCredential(ctx, secret, kms, 'key-1');
    await expect(openCredential({ userId: 'u1', connectionRef: 'c_other' }, sealed, kms)).rejects.toThrow();
  });

  it('rejects a tampered ciphertext', async () => {
    const kms = fakeKms();
    const sealed = await sealCredential(ctx, secret, kms, 'key-1');
    const bad = { ...sealed, ct: Buffer.from(Buffer.from(sealed.ct, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b))).toString('base64') };
    await expect(openCredential(ctx, bad, kms)).rejects.toThrow();
  });
});
