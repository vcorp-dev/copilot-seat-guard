import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateSavings } from '../src/core/plans.js';
import { AuditStore } from '../src/core/store.js';
import { evaluateSeats, runOrgAudit } from '../src/core/reclaimer.js';
import { DailyScheduler } from '../src/core/scheduler.js';
import { GitHubClient } from '../src/github/client.js';

describe('Savings Math, Pagination, Evaluation, Safety Guardrails & Scheduler', () => {
  it('computes exact monthly and annual savings for Copilot Business ($19) and Enterprise ($39)', () => {
    const biz3 = calculateSavings({ seatCount: 3, copilotPlan: 'business' });
    assert.equal(biz3.unitPriceMonthly, 19);
    assert.equal(biz3.monthlySavingsUsd, 57);
    assert.equal(biz3.annualSavingsUsd, 684);
    assert.equal(biz3.paysForGrowthPlan, true);

    const biz2 = calculateSavings({ seatCount: 2, copilotPlan: 'business' });
    assert.equal(biz2.monthlySavingsUsd, 38);
    assert.equal(biz2.paysForGrowthPlan, false);

    const ent2 = calculateSavings({ seatCount: 2, copilotPlan: 'enterprise' });
    assert.equal(ent2.unitPriceMonthly, 39);
    assert.equal(ent2.monthlySavingsUsd, 78);
    assert.equal(ent2.annualSavingsUsd, 936);
    assert.equal(ent2.paysForGrowthPlan, true);
  });

  it('paginates GET /orgs/{org}/copilot/billing/seats and retries 429 rate limits', async () => {
    const requestedUrls = [];
    let rateLimitHits = 0;

    const mockFetch = async (url, init) => {
      assert.ok(init.signal, 'AbortSignal timeout must be attached');
      requestedUrls.push(url);
      if (url.includes('page=1') && rateLimitHits === 0) {
        rateLimitHits += 1;
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'retry-after': '0' }),
          text: async () => 'rate limited',
        };
      }
      if (url.includes('page=1')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            link: '<https://api.github.com/orgs/acme/copilot/billing/seats?per_page=2&page=2>; rel="next"',
          }),
          json: async () => ({
            total_seats: 3,
            seats: [
              { assignee: { login: 'alice' }, last_activity_at: null, created_at: '2026-10-01T00:00:00Z' },
              { assignee: { login: 'bob' }, last_activity_at: '2026-10-01T00:00:00Z' },
            ],
          }),
          text: async () => '',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          total_seats: 3,
          seats: [{ assignee: { login: 'charlie' }, last_activity_at: '2026-12-28T00:00:00Z' }],
        }),
        text: async () => '',
      };
    };

    const client = new GitHubClient({
      token: 'ghs_test',
      fetchImpl: mockFetch,
      sleepImpl: async () => {},
    });
    const result = await client.listCopilotSeats('acme', { perPage: 2 });
    assert.equal(rateLimitHits, 1);
    assert.equal(requestedUrls.length, 3);
    assert.equal(result.totalSeats, 3);
    assert.deepEqual(
      result.seats.map((s) => s.assignee.login),
      ['alice', 'bob', 'charlie']
    );
  });

  it('skips newly assigned seats (last_activity_at: null & created_at < inactivityDays or missing) and excludes team-assigned seats', () => {
    const now = new Date('2026-12-29T00:00:00Z');
    const seats = [
      { assignee: { login: 'active-dev' }, last_activity_at: '2026-12-20T00:00:00Z' },
      // P0-1: newly assigned 2 days ago, never used yet -> MUST be active/skipped!
      { assignee: { login: 'new-hire-day2' }, last_activity_at: null, created_at: '2026-12-27T00:00:00Z' },
      // P0-1: null activity and missing created_at -> MUST be active/skipped!
      { assignee: { login: 'missing-created-at' }, last_activity_at: null },
      // Old never-used seat (58 days old) -> inactive candidate
      { assignee: { login: 'never-used-old' }, last_activity_at: null, created_at: '2026-11-01T00:00:00Z' },
      // Stale 45d -> inactive candidate
      { assignee: { login: 'stale-45d' }, last_activity_at: '2026-11-14T00:00:00Z' },
      // P0-2: Team-assigned inactive seat -> MUST be excluded from direct revocation!
      {
        assignee: { login: 'team-managed-idle' },
        last_activity_at: '2026-10-01T00:00:00Z',
        assigning_team: { slug: 'platform-eng', name: 'Platform Eng' },
      },
      // Exempt user (case-insensitive)
      { assignee: { login: 'CEO-User' }, last_activity_at: null, created_at: '2026-01-01T00:00:00Z' },
      // Exempt team member
      { assignee: { login: 'team-exempt-dev' }, last_activity_at: '2026-10-01T00:00:00Z' },
      // Already pending cancellation
      {
        assignee: { login: 'already-cancelling' },
        last_activity_at: null,
        created_at: '2026-01-01T00:00:00Z',
        pending_cancellation_date: '2027-01-01',
      },
    ];

    const res = evaluateSeats({
      seats,
      inactivityDays: 30,
      exemptUsers: ['ceo-user'],
      exemptTeamMembers: ['team-exempt-dev'],
      now,
    });

    assert.deepEqual(
      res.active.map((s) => s.username),
      ['active-dev', 'new-hire-day2', 'missing-created-at']
    );
    assert.equal(res.pendingCancellation.length, 1);
    assert.equal(res.exempt.length, 2);
    assert.equal(res.teamAssigned.length, 1);
    assert.equal(res.teamAssigned[0].username, 'team-managed-idle');
    assert.equal(res.teamAssigned[0].assigningTeamSlug, 'platform-eng');
    assert.deepEqual(
      res.inactiveCandidates.map((s) => s.username),
      ['never-used-old', 'stale-45d']
    );
  });

  it('enforces maxOrgSeats plan limit and skips direct revocation on seat_management_setting=assign_all', async () => {
    const store = new AuditStore(':memory:');
    try {
      // Growth plan caps at 100 org seats
      store.upsertOrgInstallation({
        orgLogin: 'big-org',
        installationId: 30,
        defaults: {
          mode: 'auto_reclaim',
          inactivityDays: 30,
          gracePeriodDays: 0,
          marketplacePlan: 'growth',
        },
      });

      let revokeCalled = false;
      const fakeClientOverLimit = {
        getCopilotBillingSummary: async () => ({
          plan_type: 'enterprise',
          seat_management_setting: 'assign_selected',
        }),
        listTeamMembers: async () => [],
        listCopilotSeats: async () => ({
          totalSeats: 120,
          seats: [{ assignee: { login: 'old-1' }, last_activity_at: '2026-10-01T00:00:00Z' }],
        }),
        revokeCopilotSeats: async () => {
          revokeCalled = true;
        },
      };

      const overLimitRun = await runOrgAudit({
        orgLogin: 'big-org',
        store,
        githubClient: fakeClientOverLimit,
        now: new Date('2026-12-29T00:00:00Z'),
      });

      assert.equal(revokeCalled, false);
      assert.equal(overLimitRun.report.effectiveMode, 'dry_run');
      assert.equal(overLimitRun.report.copilotPlan, 'enterprise'); // auto-detected from billing summary
      assert.match(overLimitRun.report.modeForcedReason, /exceeding Growth plan limit \(100\)/);
      assert.equal(overLimitRun.report.savings.unitPriceMonthly, 39);

      // Now test seat_management_setting === 'assign_all' under seat limit
      const fakeClientAssignAll = {
        getCopilotBillingSummary: async () => ({
          plan_type: 'business',
          seat_management_setting: 'assign_all',
        }),
        listTeamMembers: async () => [],
        listCopilotSeats: async () => ({
          totalSeats: 25,
          seats: [{ assignee: { login: 'old-1' }, last_activity_at: '2026-10-01T00:00:00Z' }],
        }),
        revokeCopilotSeats: async () => {
          revokeCalled = true;
        },
      };

      const assignAllRun = await runOrgAudit({
        orgLogin: 'big-org',
        store,
        githubClient: fakeClientAssignAll,
        now: new Date('2026-12-30T00:00:00Z'),
      });

      assert.equal(revokeCalled, false);
      assert.equal(assignAllRun.report.effectiveMode, 'dry_run');
      assert.match(assignAllRun.report.modeForcedReason, /assign_all/);
    } finally {
      store.close();
    }
  });

  it('runs auto_reclaim with grace-period warning, active-user clearing, team-assigned skip, and maxReclaimPerRun circuit breaker', async () => {
    const store = new AuditStore(':memory:');
    try {
      store.upsertOrgInstallation({
        orgLogin: 'acme-paid',
        installationId: 20,
        defaults: {
          mode: 'auto_reclaim',
          copilotPlan: 'enterprise',
          inactivityDays: 30,
          gracePeriodDays: 7,
          maxReclaimPerRun: 2,
          marketplacePlan: 'growth',
        },
      });

      const revokedBatches = [];
      let seatsSnapshot = [
        { assignee: { login: 'u1' }, last_activity_at: null, created_at: '2026-09-01T00:00:00Z' },
        { assignee: { login: 'u2' }, last_activity_at: null, created_at: '2026-09-15T00:00:00Z' },
        { assignee: { login: 'u3' }, last_activity_at: '2026-10-01T00:00:00Z' },
        { assignee: { login: 'u4-returns' }, last_activity_at: '2026-10-05T00:00:00Z' },
        {
          assignee: { login: 'u5-team' },
          last_activity_at: '2026-10-01T00:00:00Z',
          assigning_team: { slug: 'core-team' },
        },
      ];

      const fakeClient = {
        getCopilotBillingSummary: async () => ({
          plan_type: 'enterprise',
          seat_management_setting: 'assign_selected',
        }),
        listTeamMembers: async () => [],
        listCopilotSeats: async () => ({ totalSeats: seatsSnapshot.length, seats: seatsSnapshot }),
        revokeCopilotSeats: async (_org, usernames) => {
          revokedBatches.push(usernames);
          return { seatsCancelled: usernames.length, batches: 1 };
        },
      };

      // Day 0: 4 revocable seats enter grace period; u5-team is skipped_team_assigned
      const run1 = await runOrgAudit({
        orgLogin: 'acme-paid',
        store,
        githubClient: fakeClient,
        now: new Date('2026-12-01T00:00:00Z'),
      });
      assert.equal(revokedBatches.length, 0);
      assert.equal(run1.report.counts.warned, 4);
      assert.equal(run1.report.counts.teamAssigned, 1);
      assert.equal(run1.report.counts.reclaimed, 0);
      assert.match(run1.reportMarkdown, /core-team/);

      // Day 8: u4-returns becomes active; u1, u2, u3 past grace; cap=2 revokes u1 & u2 only
      seatsSnapshot = [
        { assignee: { login: 'u1' }, last_activity_at: null, created_at: '2026-09-01T00:00:00Z' },
        { assignee: { login: 'u2' }, last_activity_at: null, created_at: '2026-09-15T00:00:00Z' },
        { assignee: { login: 'u3' }, last_activity_at: '2026-10-01T00:00:00Z' },
        { assignee: { login: 'u4-returns' }, last_activity_at: '2026-12-08T12:00:00Z' },
        {
          assignee: { login: 'u5-team' },
          last_activity_at: '2026-10-01T00:00:00Z',
          assigning_team: { slug: 'core-team' },
        },
      ];

      const run2 = await runOrgAudit({
        orgLogin: 'acme-paid',
        store,
        githubClient: fakeClient,
        now: new Date('2026-12-09T00:00:00Z'),
      });

      assert.equal(revokedBatches.length, 1);
      assert.deepEqual(revokedBatches[0], ['u1', 'u2']);
      assert.equal(run2.report.counts.reclaimed, 2);
      assert.equal(run2.report.counts.capped, 1);
      assert.equal(run2.report.savings.reclaimed.monthlySavingsUsd, 78);
      assert.equal(run2.report.savings.reclaimed.annualSavingsUsd, 936);

      assert.equal(store.getGraceNotification('acme-paid', 'u4-returns').status, 'cleared');

      const events = store.listEvents('acme-paid', 30);
      assert.ok(events.some((e) => e.username === 'u3' && e.action === 'skipped_cap'));
      assert.ok(events.some((e) => e.username === 'u5-team' && e.action === 'skipped_team_assigned'));
      assert.ok(events.some((e) => e.username === 'u1' && e.action === 'reclaimed'));

      // P1: DailyScheduler survives restart by checking store.getLatestRun() UTC date
      const schedulerAfterRestart = new DailyScheduler({
        store,
        githubClientFactory: async () => fakeClient,
        cronHourUtc: 6,
      });
      const tickSameDay = await schedulerAfterRestart.tick(new Date('2026-12-09T08:00:00Z'));
      assert.equal(tickSameDay.ran, true);
      assert.equal(tickSameDay.results[0].skipped, 'already_ran_today');
    } finally {
      store.close();
    }
  });
});
