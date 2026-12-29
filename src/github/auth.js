import { createSign, createVerify } from 'node:crypto';

const DEFAULT_API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';

function toBase64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/**
 * Creates an RS256-signed GitHub App JWT using Node.js native crypto (zero deps).
 * GitHub allows a maximum JWT lifetime of 10 minutes and recommends a 60s iat skew.
 */
export function createAppJwt({
  appId,
  privateKey,
  nowSeconds = Math.floor(Date.now() / 1000),
  ttlSeconds = 540,
}) {
  if (!appId) throw new Error('appId is required to sign a GitHub App JWT');
  if (!privateKey) throw new Error('privateKey is required to sign a GitHub App JWT');
  if (ttlSeconds <= 0 || ttlSeconds > 600) {
    throw new Error('ttlSeconds must be between 1 and 600 seconds');
  }

  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iat: nowSeconds - 60,
    exp: nowSeconds + ttlSeconds,
    iss: String(appId),
  };

  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = toBase64Url(signer.sign(privateKey));

  return `${signingInput}.${signature}`;
}

/**
 * Verifies an RS256 JWT against a PEM public key and returns the decoded header & payload.
 */
export function verifyAppJwt(token, publicKey) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'malformed_jwt' };
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${encodedHeader}.${encodedPayload}`);
  verifier.end();

  const sigBase64 = encodedSignature.replace(/-/g, '+').replace(/_/g, '/');
  const sigBuf = Buffer.from(sigBase64, 'base64');
  const valid = verifier.verify(publicKey, sigBuf);

  if (!valid) return { valid: false, reason: 'invalid_signature' };

  const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  return { valid: true, header, payload };
}

/**
 * Exchanges a GitHub App JWT for a short-lived installation access token,
 * caching tokens in memory until 5 minutes before expiration.
 */
export class InstallationTokenCache {
  constructor({
    appId,
    privateKey,
    apiBaseUrl = DEFAULT_API_BASE,
    fetchImpl = fetch,
    refreshBufferMs = 5 * 60 * 1000,
  }) {
    this.appId = appId;
    this.privateKey = privateKey;
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, '');
    this.fetchImpl = fetchImpl;
    this.refreshBufferMs = refreshBufferMs;
    this.cache = new Map();
  }

  async getToken(installationId, nowMs = Date.now()) {
    const key = String(installationId);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAtMs - this.refreshBufferMs > nowMs) {
      return cached.token;
    }

    const jwt = createAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      nowSeconds: Math.floor(nowMs / 1000),
    });

    const url = `${this.apiBaseUrl}/app/installations/${encodeURIComponent(key)}/access_tokens`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': API_VERSION,
        'User-Agent': 'CopilotSeatGuard/1.0',
      },
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub installation token request failed (${res.status}): ${text}`);
    }

    const data = await res.json();
    const expiresAtMs = Date.parse(data.expires_at) || nowMs + 55 * 60 * 1000;
    this.cache.set(key, { token: data.token, expiresAtMs });
    return data.token;
  }

  invalidate(installationId) {
    this.cache.delete(String(installationId));
  }
}
