# Terms of Service — CopilotSeatGuard

**Effective Date:** December 29, 2026  
**Publisher:** vcorp-dev (`https://github.com/vcorp-dev/copilot-seat-guard`)

## 1. Service Description

CopilotSeatGuard is a GitHub App that audits GitHub Copilot seat usage across a GitHub Organization and, when explicitly enabled on a paid plan, automatically revokes inactive seats after a configurable grace period.

## 2. Safe Defaults & Customer Responsibility

- **Dry-Run Default:** Every new installation starts in `dry_run` mode. CopilotSeatGuard will never revoke seats until an organization administrator explicitly switches to `auto_reclaim` on an active paid plan.
- **Safety Circuit Breaker:** Each run enforces a `maxReclaimPerRun` cap (default: `10`) to prevent mass revocation from upstream API anomalies or misconfiguration.
- **Allowlists:** Organization administrators are responsible for maintaining `exemptUsers` and `exemptTeams` allowlists (for executives, contractors on leave, or service accounts).
- **Re-assignment:** Revoking a Copilot seat does not delete any user data or repository access. Any revoked user can be re-assigned a Copilot seat at any time via GitHub Organization settings.

## 3. Billing & Subscriptions

- Paid subscriptions (`Growth`, `Scale`, `Enterprise`) are billed exclusively through **GitHub Marketplace**, which acts as the Merchant of Record.
- Plan upgrades, downgrades, cancellations, and refunds are governed by the GitHub Marketplace Terms of Service.
- If a paid subscription is cancelled or downgraded to `Free`, CopilotSeatGuard automatically reverts the organization to `dry_run` mode.

## 4. Availability & Limitation of Liability

CopilotSeatGuard is provided **"AS IS"** without warranties of any kind. Because seat reclamation depends on GitHub's REST API and billing cycle boundaries (GitHub Copilot bills full monthly cycles without mid-cycle proration), vcorp-dev does not guarantee specific dollar refunds for the current billing cycle. In no event shall vcorp-dev's aggregate liability exceed the fees paid by you for CopilotSeatGuard in the three (3) months preceding the claim.

## 5. Changes to Terms

Material updates to these terms will be published in this repository with an updated effective date.
