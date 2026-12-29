# Support — CopilotSeatGuard

- **Issue Tracker:** `https://github.com/vcorp-dev/copilot-seat-guard/issues`
- **Direct Email:** `agentvcorp@gmail.com`

## Support Channels & SLA

- **Free Audit Plan:** Community support via GitHub Issues (best-effort response).
- **Paid Plans (Growth, Scale, Enterprise):** Email `agentvcorp@gmail.com` or open a GitHub Issue. Target response time: **within 2 business days**.

## Common Questions

### 1. Why did CopilotSeatGuard not revoke any seats on my first run?
New installations always default to `dry_run` mode so you can inspect the inactive seat list and verify `exemptUsers`/`exemptTeams` before enabling `auto_reclaim`. Additionally, `auto_reclaim` requires an active paid GitHub Marketplace plan (`Growth`, `Scale`, or `Enterprise`) whose seat limit covers your organization's total seats.

### 2. Why are newly assigned seats with `last_activity_at: null` not flagged?
When `last_activity_at` is `null`, CopilotSeatGuard checks `created_at` against `inactivityDays`. Newly assigned seats younger than `inactivityDays` (or without a valid `created_at` timestamp) are treated as active and skipped.

### 3. Why are some inactive users marked `skipped_team_assigned`?
GitHub's `DELETE /orgs/{org}/copilot/billing/selected_users` endpoint only revokes individually assigned seats (team-assigned seats return HTTP 422). CopilotSeatGuard automatically excludes team-assigned seats from revocation and lists their `assigning_team.slug` in the audit report so admins can remove them from the team.

### 4. Why are inactive users marked `grace_warning` instead of `reclaimed`?
When `gracePeriodDays > 0` (default: `7`), an inactive user is flagged on the first run and only revoked once the grace window expires without new Copilot activity. If the user uses Copilot before the grace window expires, their warning is automatically cleared.

### 5. Why were some eligible seats marked `skipped_cap`?
CopilotSeatGuard enforces a hard `maxReclaimPerRun` safety circuit breaker (default: `10`) so an upstream API anomaly can never wipe out your organization's seats in a single run. Remaining seats are processed on subsequent runs, or you can raise `maxReclaimPerRun` via config.

### 6. How do I uninstall and delete my organization's data?
1. Uninstall CopilotSeatGuard from **GitHub Organization Settings → GitHub Apps**.
2. Email `agentvcorp@gmail.com` or open an issue titled `[Data Deletion] <your-org-login>` with the label `privacy` to purge historical SQLite audit records immediately.
