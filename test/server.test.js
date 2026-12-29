import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { AuditStore } from '../src/core/store.js';
import { createServer } from '../src/http/server.js';
import { signWebhookPayload } from '../src/github/webhooks.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const manifestPath = join(__dirname, '..', 'app-manifest.json');

describe('HTTP Marketplace Server & Least-Privilege Manifest Audit', () => {
  it('enforces zero repository permissions in app-manifest.json', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.deepEqual(Object.keys(manifest.default_permissions).sort(), [
      'members',
      'organization_copilot_seat_management',
    ]);
    assert.equal(manifest.default_permissions.organization_copilot_seat_management, 'write');
    assert.equal(manifest.default_permissions.members, 'read');
    assert.equal('contents' in manifest.default_permissions, false);
    assert.equal('issues' in manifest.default_permissions, false);
    assert.equal('pull_requests' in manifest.default_permissions, false);
  });

  it('enforces X-GitHub-Delivery, prevents unauthenticated /billing IDOR, and serves authenticated APIs', async () => {
    const store = new AuditStore(':memory:');
    const config = {
      githubWebhookSecret: 'gh-secret',
      marketplaceWebhookSecret: 'mp-secret',
      adminApiToken: 'admin-secret-token',
      defaults: { inactivityDays: 30, gracePeriodDays: 7, maxReclaimPerRun: 10, copilotPlan: 'business' },
    };

    const fakeClient = {
      getCopilotBillingSummary: async () => ({
        plan_type: 'business',
        seat_management_setting: 'assign_selected',
      }),
      listTeamMembers: async () => [],
      listCopilotSeats: async () => ({
        totalSeats: 3,
        seats: [
          { assignee: { login: 'dev-a' }, last_activity_at: null, created_at: '2026-10-01T00:00:00Z' },
          { assignee: { login: 'dev-b' }, last_activity_at: '2026-10-01T00:00:00Z' },
          { assignee: { login: 'dev-c' }, last_activity_at: new Date().toISOString() },
        ],
      }),
      revokeCopilotSeats: async () => ({ seatsCancelled: 0, batches: 0 }),
    };

    const server = createServer({
      store,
      config,
      githubClientFactory: async () => fakeClient,
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. GET /health
      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.status, 'ok');
      assert.equal(health.dbOk, true);

      // 2. P0-5: Missing X-GitHub-Delivery returns 400 on both webhook endpoints
      const installBody = JSON.stringify({
        action: 'created',
        installation: { id: 901, account: { id: 42, login: 'demo-org', type: 'Organization' } },
      });
      const missingDeliveryGh = await fetch(`${base}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'installation',
          'x-hub-signature-256': signWebhookPayload(installBody, config.githubWebhookSecret),
        },
        body: installBody,
      });
      assert.equal(missingDeliveryGh.status, 400);

      const missingDeliveryMp = await fetch(`${base}/webhooks/marketplace`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'marketplace_purchase',
          'x-hub-signature-256': signWebhookPayload('{}', config.marketplaceWebhookSecret),
        },
        body: '{}',
      });
      assert.equal(missingDeliveryMp.status, 400);

      // 3. Invalid signature with delivery ID returns 401
      const badHook = await fetch(`${base}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'installation',
          'x-github-delivery': 'd-bad',
          'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
        },
        body: installBody,
      });
      assert.equal(badHook.status, 401);

      // 4. Valid signed Organization installation + Marketplace purchase
      const goodHook = await fetch(`${base}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'installation',
          'x-github-delivery': 'd-100',
          'x-hub-signature-256': signWebhookPayload(installBody, config.githubWebhookSecret),
        },
        body: installBody,
      });
      assert.equal(goodHook.status, 200);

      const mpBody = JSON.stringify({
        action: 'purchased',
        marketplace_purchase: {
          account: { id: 42, login: 'demo-org', type: 'Organization' },
          billing_cycle: 'monthly',
          plan: { name: 'Growth', slug: 'growth' },
        },
      });
      const mpRes = await fetch(`${base}/webhooks/marketplace`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'marketplace_purchase',
          'x-github-delivery': 'mp-100',
          'x-hub-signature-256': signWebhookPayload(mpBody, config.marketplaceWebhookSecret),
        },
        body: mpBody,
      });
      assert.equal(mpRes.status, 200);

      // 5. Run audit (unauth 401 -> auth 200)
      const unauthAudit = await fetch(`${base}/api/run-audit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ org: 'demo-org' }),
      });
      assert.equal(unauthAudit.status, 401);

      const authAudit = await fetch(`${base}/api/run-audit`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.adminApiToken}`,
        },
        body: JSON.stringify({ org: 'demo-org' }),
      });
      assert.equal(authAudit.status, 200);
      const auditData = await authAudit.json();
      assert.equal(auditData.ok, true);
      assert.equal(auditData.report.counts.inactiveCandidates, 2);

      // 6. P0-3: Unauthenticated GET /billing?org=demo-org MUST NOT leak org telemetry!
      const unauthBillingHtmlRes = await fetch(`${base}/billing?org=demo-org`);
      assert.equal(unauthBillingHtmlRes.status, 200);
      assert.equal(unauthBillingHtmlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(unauthBillingHtmlRes.headers.get('referrer-policy'), 'no-referrer');
      assert.ok(unauthBillingHtmlRes.headers.get('content-security-policy'));
      const unauthHtml = await unauthBillingHtmlRes.text();
      assert.doesNotMatch(unauthHtml, /demo-org/);
      assert.match(unauthHtml, /prefers-color-scheme: dark/);
      assert.match(unauthHtml, /Privacy Policy/);

      const unauthBillingJsonRes = await fetch(`${base}/billing?org=demo-org`, {
        headers: { accept: 'application/json' },
      });
      assert.equal(unauthBillingJsonRes.status, 200);
      const unauthBillingJson = await unauthBillingJsonRes.json();
      assert.equal(unauthBillingJson.org, null);
      assert.equal(unauthBillingJson.latestRun, null);

      // Authenticated GET /billing?org=demo-org returns org telemetry
      const authBillingJsonRes = await fetch(`${base}/billing?org=demo-org`, {
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${config.adminApiToken}`,
        },
      });
      assert.equal(authBillingJsonRes.status, 200);
      const authBillingJson = await authBillingJsonRes.json();
      assert.equal(authBillingJson.org.orgLogin, 'demo-org');
      assert.equal(authBillingJson.org.marketplacePlan, 'growth');
      assert.equal(authBillingJson.latestRun.inactiveCount, 2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      store.close();
    }
  });
});
