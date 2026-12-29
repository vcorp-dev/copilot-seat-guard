import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createAppJwt, verifyAppJwt, InstallationTokenCache } from '../src/github/auth.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('GitHub App RS256 Auth & Installation Token Cache', () => {
  it('signs a valid RS256 JWT with expected iss, iat, and exp claims', () => {
    const nowSeconds = 1_767_000_000;
    const token = createAppJwt({
      appId: '987654',
      privateKey,
      nowSeconds,
      ttlSeconds: 540,
    });

    const verified = verifyAppJwt(token, publicKey);
    assert.equal(verified.valid, true);
    assert.deepEqual(verified.header, { alg: 'RS256', typ: 'JWT' });
    assert.equal(verified.payload.iss, '987654');
    assert.equal(verified.payload.iat, nowSeconds - 60);
    assert.equal(verified.payload.exp, nowSeconds + 540);
  });

  it('rejects tampered JWT payloads and out-of-range TTLs', () => {
    const token = createAppJwt({ appId: '123', privateKey });
    const parts = token.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ iss: '999', iat: 1, exp: 9999999999 })).toString('base64url');
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

    const verified = verifyAppJwt(tampered, publicKey);
    assert.equal(verified.valid, false);
    assert.equal(verified.reason, 'invalid_signature');

    assert.throws(() => createAppJwt({ appId: '123', privateKey, ttlSeconds: 601 }), /between 1 and 600/);
  });

  it('caches installation tokens and refreshes when inside buffer window', async () => {
    let calls = 0;
    const baseMs = Date.parse('2026-12-29T00:00:00.000Z');

    const mockFetch = async (url, init) => {
      calls += 1;
      assert.match(url, /\/app\/installations\/4242\/access_tokens$/);
      assert.equal(init.method, 'POST');
      assert.ok(init.headers.Authorization.startsWith('Bearer '));
      const expiresAt = new Date(baseMs + calls * 60 * 60 * 1000).toISOString();
      return {
        ok: true,
        status: 201,
        json: async () => ({ token: `ghs_token_${calls}`, expires_at: expiresAt }),
        text: async () => '',
      };
    };

    const cache = new InstallationTokenCache({
      appId: '987654',
      privateKey,
      fetchImpl: mockFetch,
      refreshBufferMs: 5 * 60 * 1000,
    });

    const t1 = await cache.getToken(4242, baseMs);
    const t2 = await cache.getToken(4242, baseMs + 30 * 60 * 1000);
    assert.equal(t1, 'ghs_token_1');
    assert.equal(t2, 'ghs_token_1');
    assert.equal(calls, 1);

    // 56 minutes later (within 5-minute refresh buffer of 60m expiry) -> refreshes
    const t3 = await cache.getToken(4242, baseMs + 56 * 60 * 1000);
    assert.equal(t3, 'ghs_token_2');
    assert.equal(calls, 2);
  });
});
