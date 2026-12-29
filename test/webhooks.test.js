import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AuditStore } from '../src/core/store.js';
import {
  verifyWebhookSignature,
  signWebhookPayload,
  handleGitHubWebhook,
  handleMarketplaceWebhook,
} from '../src/github/webhooks.js';

describe('Webhook HMAC-SHA256 Verification & State Transitions', () => {
  it('verifies valid timing-safe HMAC-SHA256 signatures and rejects invalid ones', () => {
    const secret = 'super-secret-webhook-key';
    const body = JSON.stringify({ action: 'created', installation: { id: 1 } });
    const sig = signWebhookPayload(body, secret);

    assert.equal(verifyWebhookSignature({ payload: body, signatureHeader: sig, secret }), true);
    assert.equal(verifyWebhookSignature({ payload: Buffer.from(body), signatureHeader: sig, secret }), true);

    assert.equal(verifyWebhookSignature({ payload: `${body} `, signatureHeader: sig, secret }), false);
    assert.equal(verifyWebhookSignature({ payload: body, signatureHeader: sig, secret: 'wrong-secret' }), false);
    assert.equal(verifyWebhookSignature({ payload: body, signatureHeader: sig.replace('sha256=', ''), secret }), false);
    assert.equal(verifyWebhookSignature({ payload: body, signatureHeader: 'sha256=deadbeef', secret }), false);
    assert.equal(verifyWebhookSignature({ payload: body, signatureHeader: '', secret }), false);
  });

  it('ignores non-Organization accounts on both installation and marketplace webhooks', () => {
    const store = new AuditStore(':memory:');
    try {
      const ghRes = handleGitHubWebhook({
        event: 'installation',
        deliveryId: 'del-user-1',
        store,
        payload: {
          action: 'created',
          installation: {
            id: 111,
            account: { id: 10, login: 'personal-user', type: 'User' },
          },
        },
      });
      assert.equal(ghRes.handled, false);
      assert.equal(ghRes.ignored, true);
      assert.equal(ghRes.reason, 'non_organization_account');
      assert.equal(store.getOrg('personal-user'), null);

      const mpRes = handleMarketplaceWebhook({
        deliveryId: 'mp-user-1',
        store,
        payload: {
          action: 'purchased',
          marketplace_purchase: {
            account: { id: 10, login: 'personal-user', type: 'User' },
            plan: { name: 'Growth', slug: 'growth' },
          },
        },
      });
      assert.equal(mpRes.handled, false);
      assert.equal(mpRes.ignored, true);
      assert.equal(mpRes.reason, 'non_organization_account');
      assert.equal(store.getOrg('personal-user'), null);
    } finally {
      store.close();
    }
  });

  it('handles GitHub installation lifecycle with safe dry_run default and idempotency', () => {
    const store = new AuditStore(':memory:');
    try {
      const created = handleGitHubWebhook({
        event: 'installation',
        deliveryId: 'del-1',
        store,
        payload: {
          action: 'created',
          installation: {
            id: 777,
            account: { id: 101, login: 'acme-corp', type: 'Organization' },
          },
        },
      });

      assert.equal(created.handled, true);
      assert.equal(created.org.orgLogin, 'acme-corp');
      assert.equal(created.org.mode, 'dry_run');
      assert.equal(created.org.status, 'active');

      // Duplicate delivery ignored
      const dup = handleGitHubWebhook({
        event: 'installation',
        deliveryId: 'del-1',
        store,
        payload: {
          action: 'deleted',
          installation: { id: 777, account: { login: 'acme-corp', type: 'Organization' } },
        },
      });
      assert.equal(dup.duplicate, true);
      assert.equal(store.getOrg('acme-corp').status, 'active');

      handleGitHubWebhook({
        event: 'installation',
        deliveryId: 'del-2',
        store,
        payload: {
          action: 'suspend',
          installation: { id: 777, account: { login: 'acme-corp', type: 'Organization' } },
        },
      });
      assert.equal(store.getOrg('acme-corp').status, 'suspended');

      handleGitHubWebhook({
        event: 'installation',
        deliveryId: 'del-3',
        store,
        payload: {
          action: 'unsuspend',
          installation: { id: 777, account: { login: 'acme-corp', type: 'Organization' } },
        },
      });
      assert.equal(store.getOrg('acme-corp').status, 'active');

      handleGitHubWebhook({
        event: 'installation',
        deliveryId: 'del-4',
        store,
        payload: {
          action: 'deleted',
          installation: { id: 777, account: { login: 'acme-corp', type: 'Organization' } },
        },
      });
      assert.equal(store.getOrg('acme-corp').status, 'uninstalled');
    } finally {
      store.close();
    }
  });

  it('transitions marketplace_purchase plans, preserves active plan on pending_change, and enforces dry_run on cancel', () => {
    const store = new AuditStore(':memory:');
    try {
      // 1. Purchase Scale ($149/mo)
      const purchased = handleMarketplaceWebhook({
        deliveryId: 'mp-1',
        store,
        payload: {
          action: 'purchased',
          marketplace_purchase: {
            account: { id: 500, login: 'vcorp-client', type: 'Organization' },
            billing_cycle: 'monthly',
            next_billing_date: '2027-01-29T00:00:00Z',
            plan: { name: 'Scale', slug: 'scale' },
          },
        },
      });
      assert.equal(purchased.handled, true);
      assert.equal(purchased.org.marketplacePlan, 'scale');
      assert.equal(purchased.org.pendingPlan, null);
      assert.equal(purchased.org.marketplaceStatus, 'active');

      // Org admin opts into auto_reclaim
      store.updateOrgConfig('vcorp-client', { mode: 'auto_reclaim' });

      // 2. pending_change to Free MUST preserve active 'scale' plan until 'changed' fires
      handleMarketplaceWebhook({
        deliveryId: 'mp-2',
        store,
        payload: {
          action: 'pending_change',
          marketplace_purchase: {
            account: { id: 500, login: 'vcorp-client', type: 'Organization' },
            plan: { name: 'Free Audit', slug: 'free' },
          },
        },
      });
      const duringPending = store.getOrg('vcorp-client');
      assert.equal(duringPending.marketplacePlan, 'scale');
      assert.equal(duringPending.pendingPlan, 'free');
      assert.equal(duringPending.marketplaceStatus, 'pending_change');
      assert.equal(duringPending.mode, 'auto_reclaim');

      // 3. pending_change_cancelled restores active status and clears pendingPlan
      handleMarketplaceWebhook({
        deliveryId: 'mp-3',
        store,
        payload: {
          action: 'pending_change_cancelled',
          marketplace_purchase: {
            account: { id: 500, login: 'vcorp-client', type: 'Organization' },
            plan: { name: 'Free Audit', slug: 'free' },
          },
        },
      });
      const afterPendingCancel = store.getOrg('vcorp-client');
      assert.equal(afterPendingCancel.marketplacePlan, 'scale');
      assert.equal(afterPendingCancel.pendingPlan, null);
      assert.equal(afterPendingCancel.marketplaceStatus, 'active');

      // 4. Actual 'changed' to Growth updates active plan
      handleMarketplaceWebhook({
        deliveryId: 'mp-4',
        store,
        payload: {
          action: 'changed',
          marketplace_purchase: {
            account: { id: 500, login: 'vcorp-client', type: 'Organization' },
            plan: { name: 'Growth', slug: 'growth' },
          },
        },
      });
      assert.equal(store.getOrg('vcorp-client').marketplacePlan, 'growth');
      assert.equal(store.getOrg('vcorp-client').mode, 'auto_reclaim');

      // 5. Cancellation forces downgrade to free + dry_run immediately
      handleMarketplaceWebhook({
        deliveryId: 'mp-5',
        store,
        payload: {
          action: 'cancelled',
          marketplace_purchase: {
            account: { id: 500, login: 'vcorp-client', type: 'Organization' },
            plan: { name: 'Growth', slug: 'growth' },
          },
        },
      });
      const afterCancel = store.getOrg('vcorp-client');
      assert.equal(afterCancel.marketplacePlan, 'free');
      assert.equal(afterCancel.pendingPlan, null);
      assert.equal(afterCancel.marketplaceStatus, 'cancelled');
      assert.equal(afterCancel.mode, 'dry_run');
    } finally {
      store.close();
    }
  });
});
