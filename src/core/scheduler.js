import { runOrgAudit } from './reclaimer.js';

/**
 * Built-in daily UTC scheduler (no external cron library).
 * Checks SQLite `getLatestRun(orgLogin)` per org so restarts never double-run on the same UTC day.
 */
export class DailyScheduler {
  constructor({
    store,
    githubClientFactory,
    cronHourUtc = 6,
    pollIntervalMs = 15 * 60 * 1000,
    logger = console,
  }) {
    this.store = store;
    this.githubClientFactory = githubClientFactory;
    this.cronHourUtc = cronHourUtc;
    this.pollIntervalMs = pollIntervalMs;
    this.logger = logger;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        this.logger.error('[scheduler] tick failed:', err);
      });
    }, this.pollIntervalMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date()) {
    const utcDate = now.toISOString().slice(0, 10);
    if (now.getUTCHours() < this.cronHourUtc) return { ran: false, reason: 'before_hour' };

    const results = await this.runAll(now, { skipIfRanToday: true });
    return { ran: true, dateUtc: utcDate, results };
  }

  async runAll(now = new Date(), { skipIfRanToday = false } = {}) {
    const utcDate = now.toISOString().slice(0, 10);
    const orgs = this.store.listActiveOrgs();
    const results = [];

    for (const org of orgs) {
      if (skipIfRanToday) {
        const latest = this.store.getLatestRun(org.orgLogin);
        if (latest?.createdAt?.slice(0, 10) === utcDate) {
          results.push({ orgLogin: org.orgLogin, ok: true, skipped: 'already_ran_today' });
          continue;
        }
      }

      try {
        const githubClient = await this.githubClientFactory(org);
        const outcome = await runOrgAudit({
          orgLogin: org.orgLogin,
          store: this.store,
          githubClient,
          now,
        });
        results.push({ orgLogin: org.orgLogin, ok: true, runId: outcome.runId });
      } catch (err) {
        if (err?.statusCode === 409) {
          results.push({ orgLogin: org.orgLogin, ok: true, skipped: 'in_flight' });
          continue;
        }
        this.logger.error(`[scheduler] audit failed for ${org.orgLogin}:`, err);
        results.push({ orgLogin: org.orgLogin, ok: false, error: err.message });
      }
    }
    return results;
  }
}
