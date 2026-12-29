import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/**
 * SQLite Audit Ledger powered by Node.js 22 native node:sqlite (zero external deps).
 * Persists org configuration, Marketplace plan status, grace-period warnings,
 * webhook idempotency records, and immutable reclamation history.
 */
export class AuditStore {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.#initSchema();
  }

  #initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS organizations (
        org_login TEXT PRIMARY KEY,
        org_id INTEGER,
        installation_id INTEGER,
        status TEXT NOT NULL DEFAULT 'active',
        mode TEXT NOT NULL DEFAULT 'dry_run',
        copilot_plan TEXT NOT NULL DEFAULT 'business',
        inactivity_days INTEGER NOT NULL DEFAULT 30,
        grace_period_days INTEGER NOT NULL DEFAULT 7,
        max_reclaim_per_run INTEGER NOT NULL DEFAULT 10,
        exempt_users_json TEXT NOT NULL DEFAULT '[]',
        exempt_teams_json TEXT NOT NULL DEFAULT '[]',
        audit_repo TEXT,
        marketplace_plan TEXT NOT NULL DEFAULT 'free',
        pending_plan TEXT,
        marketplace_status TEXT NOT NULL DEFAULT 'active',
        marketplace_account_id INTEGER,
        billing_cycle TEXT,
        next_billing_date TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS grace_notifications (
        org_login TEXT NOT NULL,
        username TEXT NOT NULL,
        first_flagged_at TEXT NOT NULL,
        grace_expires_at TEXT NOT NULL,
        last_activity_at TEXT,
        status TEXT NOT NULL DEFAULT 'warning',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (org_login, username)
      );

      CREATE TABLE IF NOT EXISTS reclamation_runs (
        run_id TEXT PRIMARY KEY,
        org_login TEXT NOT NULL,
        mode TEXT NOT NULL,
        copilot_plan TEXT NOT NULL,
        total_seats INTEGER NOT NULL,
        inactive_count INTEGER NOT NULL,
        exempt_count INTEGER NOT NULL,
        warned_count INTEGER NOT NULL,
        reclaimed_count INTEGER NOT NULL,
        capped_count INTEGER NOT NULL,
        monthly_savings_usd INTEGER NOT NULL,
        annual_savings_usd INTEGER NOT NULL,
        report_json TEXT NOT NULL,
        report_markdown TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reclamation_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        org_login TEXT NOT NULL,
        username TEXT NOT NULL,
        action TEXT NOT NULL,
        last_activity_at TEXT,
        days_inactive INTEGER,
        monthly_savings_usd INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES reclamation_runs(run_id)
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        event TEXT NOT NULL,
        received_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_runs_org_created
        ON reclamation_runs (org_login, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_org_created
        ON reclamation_events (org_login, created_at DESC);
    `);
  }

  close() {
    this.db.close();
  }

  ping() {
    const row = this.db.prepare('SELECT 1 AS ok').get();
    return row?.ok === 1;
  }

  recordWebhookDelivery(deliveryId, source, event, nowIso = new Date().toISOString()) {
    if (!deliveryId) return true;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO webhook_deliveries (delivery_id, source, event, received_at)
       VALUES (?, ?, ?, ?)`
    );
    const result = stmt.run(deliveryId, source, event, nowIso);
    return result.changes > 0;
  }

  #hydrateOrg(row) {
    if (!row) return null;
    return {
      orgLogin: row.org_login,
      orgId: row.org_id,
      installationId: row.installation_id,
      status: row.status,
      mode: row.mode,
      copilotPlan: row.copilot_plan,
      inactivityDays: row.inactivity_days,
      gracePeriodDays: row.grace_period_days,
      maxReclaimPerRun: row.max_reclaim_per_run,
      exemptUsers: JSON.parse(row.exempt_users_json || '[]'),
      exemptTeams: JSON.parse(row.exempt_teams_json || '[]'),
      auditRepo: row.audit_repo || null,
      marketplacePlan: row.marketplace_plan,
      pendingPlan: row.pending_plan || null,
      marketplaceStatus: row.marketplace_status,
      marketplaceAccountId: row.marketplace_account_id,
      billingCycle: row.billing_cycle || null,
      nextBillingDate: row.next_billing_date || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getOrg(orgLogin) {
    const row = this.db
      .prepare('SELECT * FROM organizations WHERE lower(org_login) = lower(?)')
      .get(orgLogin);
    return this.#hydrateOrg(row);
  }

  listActiveOrgs() {
    const rows = this.db
      .prepare("SELECT * FROM organizations WHERE status = 'active' AND installation_id IS NOT NULL ORDER BY org_login ASC")
      .all();
    return rows.map((r) => this.#hydrateOrg(r));
  }

  upsertOrgInstallation({
    orgLogin,
    orgId = null,
    installationId = null,
    status = 'active',
    defaults = {},
    nowIso = new Date().toISOString(),
  }) {
    const existing = this.getOrg(orgLogin);
    if (!existing) {
      const mode = defaults.mode === 'auto_reclaim' ? 'auto_reclaim' : 'dry_run';
      const copilotPlan = defaults.copilotPlan === 'enterprise' ? 'enterprise' : 'business';
      const inactivityDays = Number.isInteger(defaults.inactivityDays) ? defaults.inactivityDays : 30;
      const gracePeriodDays = Number.isInteger(defaults.gracePeriodDays) ? defaults.gracePeriodDays : 7;
      const maxReclaimPerRun = Number.isInteger(defaults.maxReclaimPerRun) ? defaults.maxReclaimPerRun : 10;
      const marketplacePlan = defaults.marketplacePlan || 'free';

      this.db
        .prepare(
          `INSERT INTO organizations (
            org_login, org_id, installation_id, status, mode, copilot_plan,
            inactivity_days, grace_period_days, max_reclaim_per_run,
            exempt_users_json, exempt_teams_json, audit_repo,
            marketplace_plan, marketplace_status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
        )
        .run(
          orgLogin,
          orgId,
          installationId,
          status,
          mode,
          copilotPlan,
          inactivityDays,
          gracePeriodDays,
          maxReclaimPerRun,
          JSON.stringify(defaults.exemptUsers || []),
          JSON.stringify(defaults.exemptTeams || []),
          defaults.auditRepo || null,
          marketplacePlan,
          nowIso,
          nowIso
        );
    } else {
      this.db
        .prepare(
          `UPDATE organizations
           SET org_id = COALESCE(?, org_id),
               installation_id = COALESCE(?, installation_id),
               status = ?,
               updated_at = ?
           WHERE org_login = ?`
        )
        .run(orgId, installationId, status, nowIso, existing.orgLogin);
    }
    return this.getOrg(orgLogin);
  }

  updateOrgStatus(orgLogin, status, nowIso = new Date().toISOString()) {
    const existing = this.getOrg(orgLogin);
    if (!existing) return null;
    this.db
      .prepare('UPDATE organizations SET status = ?, updated_at = ? WHERE org_login = ?')
      .run(status, nowIso, existing.orgLogin);
    return this.getOrg(existing.orgLogin);
  }

  updateOrgConfig(orgLogin, patch, nowIso = new Date().toISOString()) {
    const existing = this.getOrg(orgLogin);
    if (!existing) return null;

    const nextMode =
      patch.mode === 'dry_run' || patch.mode === 'auto_reclaim' ? patch.mode : existing.mode;
    const nextPlan =
      patch.copilotPlan === 'business' || patch.copilotPlan === 'enterprise'
        ? patch.copilotPlan
        : existing.copilotPlan;
    const nextInactivity =
      Number.isInteger(patch.inactivityDays) && patch.inactivityDays >= 1
        ? patch.inactivityDays
        : existing.inactivityDays;
    const nextGrace =
      Number.isInteger(patch.gracePeriodDays) && patch.gracePeriodDays >= 0
        ? patch.gracePeriodDays
        : existing.gracePeriodDays;
    const nextCap =
      Number.isInteger(patch.maxReclaimPerRun) && patch.maxReclaimPerRun >= 1
        ? patch.maxReclaimPerRun
        : existing.maxReclaimPerRun;
    const nextExemptUsers = Array.isArray(patch.exemptUsers)
      ? patch.exemptUsers.map((u) => String(u).trim()).filter(Boolean)
      : existing.exemptUsers;
    const nextExemptTeams = Array.isArray(patch.exemptTeams)
      ? patch.exemptTeams.map((t) => String(t).trim()).filter(Boolean)
      : existing.exemptTeams;
    const nextAuditRepo =
      patch.auditRepo !== undefined ? (patch.auditRepo ? String(patch.auditRepo).trim() : null) : existing.auditRepo;

    this.db
      .prepare(
        `UPDATE organizations
         SET mode = ?, copilot_plan = ?, inactivity_days = ?, grace_period_days = ?,
             max_reclaim_per_run = ?, exempt_users_json = ?, exempt_teams_json = ?,
             audit_repo = ?, updated_at = ?
         WHERE org_login = ?`
      )
      .run(
        nextMode,
        nextPlan,
        nextInactivity,
        nextGrace,
        nextCap,
        JSON.stringify(nextExemptUsers),
        JSON.stringify(nextExemptTeams),
        nextAuditRepo,
        nowIso,
        existing.orgLogin
      );

    return this.getOrg(existing.orgLogin);
  }

  updateMarketplaceSubscription({
    orgLogin,
    accountId = null,
    planId,
    pendingPlan = null,
    preserveActivePlan = false,
    marketplaceStatus,
    billingCycle = null,
    nextBillingDate = null,
    forceDryRun = false,
    nowIso = new Date().toISOString(),
  }) {
    let existing = this.getOrg(orgLogin);
    if (!existing) {
      existing = this.upsertOrgInstallation({
        orgLogin,
        orgId: accountId,
        status: 'active',
        defaults: { marketplacePlan: preserveActivePlan ? 'free' : planId },
        nowIso,
      });
    }

    const nextActivePlan = preserveActivePlan ? existing.marketplacePlan : planId;
    const nextMode = forceDryRun ? 'dry_run' : existing.mode;
    this.db
      .prepare(
        `UPDATE organizations
         SET marketplace_plan = ?,
             pending_plan = ?,
             marketplace_status = ?,
             marketplace_account_id = COALESCE(?, marketplace_account_id),
             billing_cycle = COALESCE(?, billing_cycle),
             next_billing_date = ?,
             mode = ?,
             updated_at = ?
         WHERE org_login = ?`
      )
      .run(
        nextActivePlan,
        pendingPlan,
        marketplaceStatus,
        accountId,
        billingCycle,
        nextBillingDate,
        nextMode,
        nowIso,
        existing.orgLogin
      );

    return this.getOrg(existing.orgLogin);
  }

  getGraceNotification(orgLogin, username) {
    return this.db
      .prepare(
        `SELECT * FROM grace_notifications
         WHERE lower(org_login) = lower(?) AND lower(username) = lower(?)`
      )
      .get(orgLogin, username);
  }

  upsertGraceNotification({
    orgLogin,
    username,
    firstFlaggedAt,
    graceExpiresAt,
    lastActivityAt = null,
    status = 'warning',
    nowIso = new Date().toISOString(),
  }) {
    this.db
      .prepare(
        `INSERT INTO grace_notifications (
          org_login, username, first_flagged_at, grace_expires_at, last_activity_at, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(org_login, username) DO UPDATE SET
          first_flagged_at = excluded.first_flagged_at,
          grace_expires_at = excluded.grace_expires_at,
          last_activity_at = excluded.last_activity_at,
          status = excluded.status,
          updated_at = excluded.updated_at`
      )
      .run(orgLogin, username.toLowerCase(), firstFlaggedAt, graceExpiresAt, lastActivityAt, status, nowIso);
  }

  clearActiveGraceNotifications(orgLogin, activeUsernames, nowIso = new Date().toISOString()) {
    if (!activeUsernames || activeUsernames.length === 0) return 0;
    const stmt = this.db.prepare(
      `UPDATE grace_notifications
       SET status = 'cleared', updated_at = ?
       WHERE lower(org_login) = lower(?) AND lower(username) = lower(?) AND status = 'warning'`
    );
    let cleared = 0;
    for (const username of activeUsernames) {
      const res = stmt.run(nowIso, orgLogin, username);
      cleared += res.changes;
    }
    return cleared;
  }

  recordRun({
    orgLogin,
    mode,
    copilotPlan,
    totalSeats,
    inactiveCount,
    exemptCount,
    warnedCount,
    reclaimedCount,
    cappedCount,
    monthlySavingsUsd,
    annualSavingsUsd,
    reportJson,
    reportMarkdown,
    events = [],
    nowIso = new Date().toISOString(),
  }) {
    const runId = randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO reclamation_runs (
            run_id, org_login, mode, copilot_plan, total_seats, inactive_count,
            exempt_count, warned_count, reclaimed_count, capped_count,
            monthly_savings_usd, annual_savings_usd, report_json, report_markdown, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          runId,
          orgLogin,
          mode,
          copilotPlan,
          totalSeats,
          inactiveCount,
          exemptCount,
          warnedCount,
          reclaimedCount,
          cappedCount,
          monthlySavingsUsd,
          annualSavingsUsd,
          JSON.stringify(reportJson),
          reportMarkdown,
          nowIso
        );

      const insertEvent = this.db.prepare(
        `INSERT INTO reclamation_events (
          run_id, org_login, username, action, last_activity_at, days_inactive,
          monthly_savings_usd, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      for (const ev of events) {
        insertEvent.run(
          runId,
          orgLogin,
          ev.username,
          ev.action,
          ev.lastActivityAt ?? null,
          ev.daysInactive ?? null,
          ev.monthlySavingsUsd ?? 0,
          ev.reason ?? null,
          nowIso
        );
      }

      this.db.exec('COMMIT');
      return runId;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  getLatestRun(orgLogin) {
    const row = this.db
      .prepare(
        `SELECT * FROM reclamation_runs
         WHERE lower(org_login) = lower(?)
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(orgLogin);
    if (!row) return null;
    return {
      runId: row.run_id,
      orgLogin: row.org_login,
      mode: row.mode,
      copilotPlan: row.copilot_plan,
      totalSeats: row.total_seats,
      inactiveCount: row.inactive_count,
      exemptCount: row.exempt_count,
      warnedCount: row.warned_count,
      reclaimedCount: row.reclaimed_count,
      cappedCount: row.capped_count,
      monthlySavingsUsd: row.monthly_savings_usd,
      annualSavingsUsd: row.annual_savings_usd,
      report: JSON.parse(row.report_json),
      reportMarkdown: row.report_markdown,
      createdAt: row.created_at,
    };
  }

  listRuns(orgLogin, limit = 20) {
    const rows = this.db
      .prepare(
        `SELECT run_id, org_login, mode, copilot_plan, total_seats, inactive_count,
                exempt_count, warned_count, reclaimed_count, capped_count,
                monthly_savings_usd, annual_savings_usd, created_at
         FROM reclamation_runs
         WHERE lower(org_login) = lower(?)
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(orgLogin, limit);
    return rows.map((row) => ({
      runId: row.run_id,
      orgLogin: row.org_login,
      mode: row.mode,
      copilotPlan: row.copilot_plan,
      totalSeats: row.total_seats,
      inactiveCount: row.inactive_count,
      exemptCount: row.exempt_count,
      warnedCount: row.warned_count,
      reclaimedCount: row.reclaimed_count,
      cappedCount: row.capped_count,
      monthlySavingsUsd: row.monthly_savings_usd,
      annualSavingsUsd: row.annual_savings_usd,
      createdAt: row.created_at,
    }));
  }

  listEvents(orgLogin, limit = 100) {
    return this.db
      .prepare(
        `SELECT id, run_id AS runId, org_login AS orgLogin, username, action,
                last_activity_at AS lastActivityAt, days_inactive AS daysInactive,
                monthly_savings_usd AS monthlySavingsUsd, reason, created_at AS createdAt
         FROM reclamation_events
         WHERE lower(org_login) = lower(?)
         ORDER BY id DESC LIMIT ?`
      )
      .all(orgLogin, limit);
  }
}
