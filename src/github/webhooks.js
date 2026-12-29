import { createHmac, timingSafeEqual } from 'node:crypto';
import { getPlanDefinition, resolveMarketplacePlanId } from '../core/plans.js';

/**
 * Timing-safe HMAC-SHA256 verification for GitHub and GitHub Marketplace webhooks
 * (`X-Hub-Signature-256: sha256=<hex>`).
 */
export function verifyWebhookSignature({ payload, signatureHeader, secret }) {
  if (!secret || typeof secret !== 'string') return false;
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  if (!signatureHeader.startsWith('sha256=')) return false;

  const providedHex = signatureHeader.slice('sha256='.length).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) return false;

  const rawBuffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const expectedHex = createHmac('sha256', secret).update(rawBuffer).digest('hex');

  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;

  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Helper to sign a webhook payload (used in tests and local webhook replay).
 */
export function signWebhookPayload(payload, secret) {
  const rawBuffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const digest = createHmac('sha256', secret).update(rawBuffer).digest('hex');
  return `sha256=${digest}`;
}

/**
 * Handles standard GitHub App webhook events (`installation`, `ping`).
 * Rejects non-Organization accounts and defaults new installations to `dry_run`.
 */
export function handleGitHubWebhook({ event, deliveryId, payload, store, defaults = {} }) {
  if (deliveryId && !store.recordWebhookDelivery(deliveryId, 'github', event || 'unknown')) {
    return { handled: false, duplicate: true };
  }

  if (event === 'ping') {
    return { handled: true, action: 'pong' };
  }

  if (event !== 'installation') {
    return { handled: false, ignored: true, event };
  }

  const action = payload?.action;
  const installation = payload?.installation;
  const account = installation?.account;
  const orgLogin = account?.login;

  if (!orgLogin) {
    return { handled: false, error: 'missing_account_login' };
  }

  if (account?.type !== 'Organization') {
    return { handled: false, ignored: true, reason: 'non_organization_account', accountType: account?.type ?? null };
  }

  if (action === 'created') {
    const org = store.upsertOrgInstallation({
      orgLogin,
      orgId: account.id ?? null,
      installationId: installation.id ?? null,
      status: 'active',
      defaults: {
        ...defaults,
        mode: 'dry_run',
      },
    });
    return { handled: true, action: 'installed', org };
  }

  if (action === 'deleted') {
    const org = store.updateOrgStatus(orgLogin, 'uninstalled');
    return { handled: true, action: 'uninstalled', org };
  }

  if (action === 'suspend') {
    const org = store.updateOrgStatus(orgLogin, 'suspended');
    return { handled: true, action: 'suspended', org };
  }

  if (action === 'unsuspend') {
    const org = store.updateOrgStatus(orgLogin, 'active');
    return { handled: true, action: 'unsuspended', org };
  }

  return { handled: false, ignored: true, event, action };
}

/**
 * Handles GitHub Marketplace `marketplace_purchase` webhook events.
 * Ignores non-Organization accounts, preserves active plan during `pending_change`,
 * and enforces free-tier `dry_run` lock on downgrade/cancellation.
 */
export function handleMarketplaceWebhook({ event = 'marketplace_purchase', deliveryId, payload, store }) {
  if (deliveryId && !store.recordWebhookDelivery(deliveryId, 'marketplace', event)) {
    return { handled: false, duplicate: true };
  }

  if (event === 'ping') {
    return { handled: true, action: 'pong' };
  }

  if (event !== 'marketplace_purchase') {
    return { handled: false, ignored: true, event };
  }

  const action = payload?.action;
  const purchase = payload?.marketplace_purchase;
  const account = purchase?.account;
  const orgLogin = account?.login;

  if (!orgLogin) {
    return { handled: false, error: 'missing_marketplace_account_login' };
  }

  if (account?.type !== 'Organization') {
    return { handled: false, ignored: true, reason: 'non_organization_account', accountType: account?.type ?? null };
  }

  const planName = purchase?.plan?.name || purchase?.plan?.slug || 'free';
  const planId = resolveMarketplacePlanId(planName);
  const planDef = getPlanDefinition(planId);
  const billingCycle = purchase?.billing_cycle || null;
  const nextBillingDate = purchase?.next_billing_date || null;

  if (action === 'purchased' || action === 'changed') {
    const org = store.updateMarketplaceSubscription({
      orgLogin,
      accountId: account.id ?? null,
      planId,
      pendingPlan: null,
      preserveActivePlan: false,
      marketplaceStatus: 'active',
      billingCycle,
      nextBillingDate,
      forceDryRun: !planDef.allowAutoReclaim,
    });
    return { handled: true, action, planId, org };
  }

  if (action === 'pending_change') {
    const org = store.updateMarketplaceSubscription({
      orgLogin,
      accountId: account.id ?? null,
      planId,
      pendingPlan: planId,
      preserveActivePlan: true,
      marketplaceStatus: 'pending_change',
      billingCycle,
      nextBillingDate,
      forceDryRun: false,
    });
    return { handled: true, action, planId: org.marketplacePlan, pendingPlan: planId, org };
  }

  if (action === 'pending_change_cancelled') {
    const org = store.updateMarketplaceSubscription({
      orgLogin,
      accountId: account.id ?? null,
      planId,
      pendingPlan: null,
      preserveActivePlan: true,
      marketplaceStatus: 'active',
      billingCycle,
      nextBillingDate,
      forceDryRun: false,
    });
    return { handled: true, action, planId: org.marketplacePlan, org };
  }

  if (action === 'cancelled') {
    const org = store.updateMarketplaceSubscription({
      orgLogin,
      accountId: account.id ?? null,
      planId: 'free',
      pendingPlan: null,
      preserveActivePlan: false,
      marketplaceStatus: 'cancelled',
      billingCycle,
      nextBillingDate: null,
      forceDryRun: true,
    });
    return { handled: true, action: 'cancelled', planId: 'free', org };
  }

  return { handled: false, ignored: true, action };
}
