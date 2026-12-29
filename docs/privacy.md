# Privacy Policy — CopilotSeatGuard

**Effective Date:** December 29, 2026  
**Publisher:** vcorp-dev (`https://github.com/vcorp-dev/copilot-seat-guard`)

## 1. Zero Repository Permissions

CopilotSeatGuard **never requests and never receives access to your repositories, source code, commits, pull requests, issues, or files**.

The GitHub App requests only two organization-level permissions:
- `organization_copilot_seat_management: write` — to list Copilot seat activity, read Copilot billing plan type, and revoke confirmed inactive seats.
- `members: read` — to resolve organization team membership for your `exemptTeams` allowlist.

No repository permissions (`contents`, `issues`, `pull_requests`, etc.) are requested.

## 2. Data We Process and Store

To operate seat audits and maintain an immutable reclamation ledger, CopilotSeatGuard stores only:
- GitHub organization login, numeric organization ID, and GitHub App installation ID.
- GitHub Marketplace plan tier, pending plan changes, billing cycle, and subscription status.
- GitHub usernames (`assignee.login`), `last_activity_at` timestamps, and seat creation timestamps returned by the GitHub Copilot Billing API.
- Your configured policy settings (`mode`, `inactivityDays`, `gracePeriodDays`, `maxReclaimPerRun`, `exemptUsers`, `exemptTeams`).
- Immutable audit run summaries and per-seat reclamation action logs.

We do **not** store email addresses, personal payment details (GitHub Marketplace acts as Merchant of Record), source code, or Copilot prompt/completion content.

## 3. Data Retention & Deletion

- Audit logs are retained while the GitHub App is installed so your finance and IT teams have a verifiable record of reclaimed seats.
- When you uninstall CopilotSeatGuard from your GitHub organization, the installation is immediately marked `uninstalled` and no further API calls are made.
- To request immediate permanent deletion of your organization's audit ledger, submit a request via our [Support page](./support). Deletion is completed within 7 business days.

## 4. Architecture & Infrastructure

CopilotSeatGuard runs as a single-process Node.js service backed by a SQLite audit ledger on the host volume. We do not sell, rent, or share customer data with third parties, advertisers, or AI model training pipelines.

## 5. Contact

For privacy inquiries or data deletion requests, email `agentvcorp@gmail.com` or open an issue at `https://github.com/vcorp-dev/copilot-seat-guard/issues` with the label `privacy`.
