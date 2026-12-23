import { describe, expect, it } from 'vitest';
import { openCredential, sealCredential } from '../pull/crypto';
import { fakeMasterKey } from './pullHelpers';

const ctx = { userId: 'u1', connectionRef: 'c_abc' };
const secret = { accessToken: 'eyJ.super-secret-token.sig', clientId: '1000000001' };

describe('credential envelope', () => {
  it('round-trips a credential and keeps the token out of the stored blob', async () => {
    const masterKey = fakeMasterKey();
    const sealed = await sealCredential(ctx, secret, masterKey);
    expect(JSON.stringify(sealed)).not.toContain('super-secret-token');
    expect(await openCredential(ctx, sealed, masterKey)).toEqual(secret);
  });

  it('does not open under another master key', async () => {
    const sealed = await sealCredential(ctx, secret, fakeMasterKey());
    await expect(openCredential(ctx, sealed, fakeMasterKey())).rejects.toThrow();
  });

  it('does not open under another connection', async () => {
    const masterKey = fakeMasterKey();
    const sealed = await sealCredential(ctx, secret, masterKey);
    await expect(openCredential({ userId: 'u1', connectionRef: 'c_other' }, sealed, masterKey)).rejects.toThrow();
    await expect(openCredential({ userId: 'u2', connectionRef: 'c_abc' }, sealed, masterKey)).rejects.toThrow();
  });

  it('rejects a tampered ciphertext', async () => {
    const masterKey = fakeMasterKey();
    const sealed = await sealCredential(ctx, secret, masterKey);
    const bad = { ...sealed, ct: Buffer.from(Buffer.from(sealed.ct, 'base64').map((b, i) => (i === 0 ? b ^ 1 : b))).toString('base64') };
    await expect(openCredential(ctx, bad, masterKey)).rejects.toThrow();
  });

  it('uses a fresh IV for every seal', async () => {
    const masterKey = fakeMasterKey();
    const a = await sealCredential(ctx, secret, masterKey);
    const b = await sealCredential(ctx, secret, masterKey);
    expect(a.iv).not.toBe(b.iv);
  });
});
