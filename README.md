# CopilotSeatGuard

Org-wide inactive GitHub Copilot seat auditor and reclaimer — **zero repository permissions**, zero external runtime dependencies (Node.js 22 native `crypto`, `http`, `sqlite`, `fetch`).

## Why CopilotSeatGuard Exists

GitHub Copilot Business (`$19/seat/mo`) and Copilot Enterprise (`$39/seat/mo`) bill full monthly cycles with no native inactivity auto-revoke. Dormant seats from departed engineers, managers, and contractors continue billing every month unless manually audited and revoked.

| Copilot Plan | Seat Price | Inactive Seats Reclaimed | Monthly Savings | Annual Savings | Net ROI vs. `$49/mo` Growth Plan |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Copilot Business** | `$19/mo` | **3 seats** | **`$57/mo`** | **`$684/yr`** | **`+$8/mo` (`+$96/yr`)** |
| **Copilot Business** | `$19/mo` | **10 seats** | **`$190/mo`** | **`$2,280/yr`** | **`+$141/mo` (`+$1,692/yr`)** |
| **Copilot Enterprise** | `$39/mo` | **2 seats** | **`$78/mo`** | **`$936/yr`** | **`+$29/mo` (`+$348/yr`)** |
| **Copilot Enterprise** | `$39/mo` | **10 seats** | **`$390/mo`** | **`$4,680/yr`** | **`+$341/mo` (`+$4,092/yr`)** |

Unlike DIY GitHub Actions YAML workflows that require storing a long-lived Organization Admin PAT in repository secrets, CopilotSeatGuard runs as a least-privilege GitHub App with short-lived installation tokens and **zero repository permissions**.

## Least-Privilege Permissions

| Permission | Scope | Purpose |
| --- | --- | --- |
| `organization_copilot_seat_management` | `write` | Read Copilot billing plan type, paginate `GET /orgs/{org}/copilot/billing/seats`, and revoke confirmed inactive seats via `DELETE /orgs/{org}/copilot/billing/selected_users` |
| `members` | `read` | Resolve `exemptTeams` allowlists via `GET /orgs/{org}/teams/{slug}/members` |
| **Repository permissions (`contents`, `issues`, `pull_requests`)** | **NONE** | **Zero repository read or write access** |

## Safety Guardrails

1. **`dry_run` by Default:** Every new installation starts in `dry_run` mode and never revokes seats until explicitly enabled on a paid plan.
2. **Newly Assigned Seat Protection:** Seats with `last_activity_at: null` are only flagged if `created_at` is present and older than `inactivityDays`. Newly assigned seats are never revoked on Day 0.
3. **Team-Assigned & `assign_all` Protection:** Seats assigned via a GitHub Team (`assigning_team != null`) are excluded from `DELETE /selected_users` and reported as `skipped_team_assigned` with the team slug. Organizations configured with `seat_management_setting: "assign_all"` automatically fall back to `dry_run`.
4. **Grace Period Warnings:** In `auto_reclaim` mode, inactive users enter a configurable grace period (`gracePeriodDays`, default `7`) before revocation. Any Copilot activity during the grace window clears the warning.
5. **Hard Circuit Breaker (`maxReclaimPerRun`):** Caps revocations per run (default `10`) so an upstream API anomaly cannot wipe an organization's seats.
6. **Immutable SQLite Audit Ledger:** Every audit run and per-seat decision (`flagged_dry_run`, `grace_warning`, `reclaimed`, `skipped_exempt`, `skipped_team_assigned`, `skipped_cap`) is persisted atomically in SQLite (`WAL` mode).

## Pricing (GitHub Marketplace Flat-Org Plans)

| Plan | Price | Org Seats | Included Features |
| --- | ---: | ---: | --- |
| **Free Audit** | `$0/mo` | Up to 100 | Daily `dry_run` audits, Markdown/JSON savings reports, zero revocations |
| **Growth** | `$49/mo` | Up to 100 | `auto_reclaim`, grace-period warnings, user/team allowlists, SQLite audit ledger |
| **Scale** | `$149/mo` | Up to 500 | `auto_reclaim` up to 500 seats, team-assigned seat reporting, configurable safety caps |
| **Enterprise** | `$349/mo` | Unlimited | Unlimited seats, full audit history API, dedicated email SLA support |

## Sample Markdown Audit Report

```markdown
# CopilotSeatGuard Audit — `acme-corp`

- **Run Mode:** `auto_reclaim`
- **Copilot Plan:** `business` ($19/seat/mo)
- **Inactivity Threshold:** 30 days (grace period: 7 days, cap: 10/run)
- **Total Seats:** 42 | **Active:** 36 | **Inactive (Revocable):** 4 | **Exempt:** 1 | **Team-Assigned (Skipped):** 1
- **Estimated Potential Savings:** **$76/mo** ($912/yr)
- **Reclaimed This Run:** **3** (**$57/mo** / $684/yr saved)
- **In Grace Period Warning:** 1

## Inactive Non-Exempt Seats

| User | Last Activity | Days Inactive | Action |
| --- | --- | ---: | --- |
| `@former-dev` | Never | 64 | `reclaimed` |
| `@contractor-a` | 2026-10-12 | 78 | `reclaimed` |
| `@pm-idle` | 2026-11-01 | 58 | `reclaimed` |
| `@new-warning` | 2026-11-20 | 39 | `grace_warning` |

## Inactive Team-Assigned Seats (Manual Team Removal Required)

| User | Assigning Team | Last Activity | Days Inactive |
| --- | --- | --- | ---: |
| `@team-idle` | `backend-eng` | 2026-10-05 | 85 |
```

## Endpoints

- `GET /health` — Service & SQLite health check
- `POST /webhooks/github` — Timing-safe HMAC-SHA256 verified GitHub App webhooks (`installation`, `ping`; requires `X-GitHub-Delivery`)
- `POST /webhooks/marketplace` — Timing-safe HMAC-SHA256 verified GitHub Marketplace webhooks (`marketplace_purchase`; requires `X-GitHub-Delivery`)
- `GET /billing` — Public GitHub Marketplace plan catalog & upgrade view (org-specific telemetry requires `Authorization: Bearer <ADMIN_API_TOKEN>`)
- `POST /api/run-audit` — Authenticated on-demand org audit trigger
- `GET /api/orgs/:org/history` — Authenticated immutable audit run & event history
- `PATCH /api/orgs/:org/config` — Authenticated org policy configuration update

### Example: Configure an Organization

```bash
curl -X PATCH https://copilot-seat-guard.vcorp-dev.example.com/api/orgs/acme-corp/config \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "mode": "auto_reclaim",
    "inactivityDays": 30,
    "gracePeriodDays": 7,
    "maxReclaimPerRun": 10,
    "exemptUsers": ["cto-handle"],
    "exemptTeams": ["executives"]
  }'
```

## Quick Start

```bash
cp .env.example .env
# Fill in GITHUB_APP_ID, GITHUB_PRIVATE_KEY_PATH, webhook secrets, and ADMIN_API_TOKEN
npm test
npm start
```

### GitHub App Manifest Template

Use [`app-manifest.json`](./app-manifest.json) as the template to register the GitHub App with exact least-privilege permissions and zero repository access.

## Documentation (GitHub Pages)

- [Privacy Policy](./docs/privacy.md)
- [Terms of Service](./docs/terms.md)
- [Support](./docs/support.md)
