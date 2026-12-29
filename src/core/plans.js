/**
 * GitHub Copilot seat pricing and CopilotSeatGuard Marketplace plan tiers.
 *
 * GitHub Marketplace Developer Agreement (eff. May 27, 2025):
 * 95% developer revshare / 5% GitHub fee, GitHub is Merchant of Record.
 */

export const COPILOT_SEAT_PRICES = Object.freeze({
  business: 19,
  enterprise: 39,
});

export const MARKETPLACE_PLANS = Object.freeze({
  free: {
    id: 'free',
    name: 'Free Audit (Dry-Run)',
    monthlyPriceUsd: 0,
    maxOrgSeats: 100,
    allowAutoReclaim: false,
    features: 'Daily dry-run audits, Markdown/JSON savings reports, zero revocations',
  },
  growth: {
    id: 'growth',
    name: 'Growth',
    monthlyPriceUsd: 49,
    maxOrgSeats: 100,
    allowAutoReclaim: true,
    features: 'Auto-reclaim up to 100 org seats, grace-period warnings, user/team allowlists, SQLite audit ledger',
  },
  scale: {
    id: 'scale',
    name: 'Scale',
    monthlyPriceUsd: 149,
    maxOrgSeats: 500,
    allowAutoReclaim: true,
    features: 'Auto-reclaim up to 500 org seats, team-assigned seat reporting, configurable safety caps',
  },
  enterprise: {
    id: 'enterprise',
    name: 'Enterprise',
    monthlyPriceUsd: 349,
    maxOrgSeats: Number.POSITIVE_INFINITY,
    allowAutoReclaim: true,
    features: 'Unlimited org seats, full audit history API, dedicated email SLA support',
  },
});

export const MARKETPLACE_LISTING_URL = 'https://github.com/marketplace/copilot-seat-guard';
export const DOCS_BASE_URL = 'https://vcorp-dev.github.io/copilot-seat-guard';

/**
 * Normalizes a GitHub Marketplace plan name or slug into an internal plan key.
 */
export function resolveMarketplacePlanId(planNameOrSlug) {
  if (!planNameOrSlug || typeof planNameOrSlug !== 'string') {
    return 'free';
  }
  const normalized = planNameOrSlug.trim().toLowerCase();
  if (normalized.includes('enterprise')) return 'enterprise';
  if (normalized.includes('scale')) return 'scale';
  if (normalized.includes('growth') || normalized.includes('pro') || normalized.includes('starter')) {
    return 'growth';
  }
  return 'free';
}

export function getPlanDefinition(planId) {
  return MARKETPLACE_PLANS[planId] ?? MARKETPLACE_PLANS.free;
}

/**
 * Calculates exact monthly and annual dollar savings for a count of Copilot seats.
 */
export function calculateSavings({ seatCount, copilotPlan = 'business' }) {
  const safeCount = Math.max(0, Math.floor(Number(seatCount) || 0));
  const normalizedPlan = copilotPlan === 'enterprise' ? 'enterprise' : 'business';
  const unitPriceMonthly = COPILOT_SEAT_PRICES[normalizedPlan];
  const monthlySavingsUsd = safeCount * unitPriceMonthly;
  const annualSavingsUsd = monthlySavingsUsd * 12;

  return {
    seatCount: safeCount,
    copilotPlan: normalizedPlan,
    unitPriceMonthly,
    monthlySavingsUsd,
    annualSavingsUsd,
    paysForGrowthPlan: monthlySavingsUsd >= MARKETPLACE_PLANS.growth.monthlyPriceUsd,
  };
}
