import { calculateSavings, getPlanDefinition } from './plans.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Shared in-process per-org mutex so concurrent API triggers and scheduled runs
 * never double-revoke or race on grace-period state.
 */
export const inFlightOrgs = new Set();

/**
 * Pure seat classification function.
 * - When `last_activity_at` is null, checks `nowMs - Date.parse(seat.created_at) >= inactivityDays`.
 *   If `created_at` is missing/unparseable or `< inactivityDays`, treats as active/skip (never revokes newly assigned seats).
 * - Excludes team-assigned seats (`seat.assigning_team != null`) from direct user revocation (`skipped_team_assigned`).
 * - Respects `exemptUsers`, `exemptTeamMembers`, and `pending_cancellation_date`.
 */
export function evaluateSeats({
  seats = [],
  inactivityDays = 30,
  exemptUsers = [],
  exemptTeamMembers = [],
  now = new Date(),
}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const exemptSet = new Set(
    [...exemptUsers, ...exemptTeamMembers].map((u) => String(u).trim().toLowerCase()).filter(Boolean)
  );

  const active = [];
  const pendingCancellation = [];
  const exempt = [];
  const teamAssigned = [];
  const inactiveCandidates = [];

  for (const seat of seats) {
    const username = seat?.assignee?.login;
    if (!username) continue;

    if (seat.pending_cancellation_date) {
      pendingCancellation.push({
        username,
        pendingCancellationDate: seat.pending_cancellation_date,
        lastActivityAt: seat.last_activity_at ?? null,
      });
      continue;
    }

    const lastActivityAt = seat.last_activity_at ?? null;
    let daysInactive = null;
    let isInactive = false;

    if (!lastActivityAt) {
      // Never active: only flag if created_at is valid AND older than inactivityDays.
      if (seat.created_at) {
        const createdMs = Date.parse(seat.created_at);
        if (!Number.isNaN(createdMs)) {
          daysInactive = Math.max(0, Math.floor((nowMs - createdMs) / MS_PER_DAY));
          isInactive = nowMs - createdMs >= inactivityDays * MS_PER_DAY;
        }
      }
    } else {
      const lastMs = Date.parse(lastActivityAt);
      if (!Number.isNaN(lastMs)) {
        daysInactive = Math.max(0, Math.floor((nowMs - lastMs) / MS_PER_DAY));
        isInactive = nowMs - lastMs >= inactivityDays * MS_PER_DAY;
      }
    }

    if (!isInactive) {
      active.push({ username, lastActivityAt, daysInactive });
      continue;
    }

    if (exemptSet.has(username.toLowerCase())) {
      exempt.push({
        username,
        lastActivityAt,
        daysInactive,
        reason: 'allowlist_exempt',
      });
      continue;
    }

    if (seat.assigning_team) {
      const teamSlug = seat.assigning_team.slug || seat.assigning_team.name || 'unknown-team';
      teamAssigned.push({
        username,
        lastActivityAt,
        daysInactive,
        assigningTeamSlug: teamSlug,
      });
      continue;
    }

    inactiveCandidates.push({
      username,
      lastActivityAt,
      daysInactive,
      createdAt: seat.created_at ?? null,
      lastActivityEditor: seat.last_activity_editor ?? null,
    });
  }

  // Deterministic ordering: never-active first, then most days inactive, then username.
  inactiveCandidates.sort((a, b) => {
    if (a.lastActivityAt === null && b.lastActivityAt !== null) return -1;
    if (a.lastActivityAt !== null && b.lastActivityAt === null) return 1;
    const da = a.daysInactive ?? Number.MAX_SAFE_INTEGER;
    const db = b.daysInactive ?? Number.MAX_SAFE_INTEGER;
    if (db !== da) return db - da;
    return a.username.localeCompare(b.username);
  });

  return {
    totalSeats: seats.length,
    active,
    pendingCancellation,
    exempt,
    teamAssigned,
    inactiveCandidates,
  };
}

/**
 * Renders a concise, factual Markdown audit report.
 */
export function formatAuditMarkdown(report) {
  const lines = [
    `# CopilotSeatGuard Audit — \`${report.orgLogin}\``,
    '',
    `- **Run Mode:** \`${report.effectiveMode}\`${report.modeForcedReason ? ` *(forced: ${report.modeForcedReason})*` : ''}`,
    `- **Copilot Plan:** \`${report.copilotPlan}\` (\$${report.savings.unitPriceMonthly}/seat/mo)`,
    `- **Inactivity Threshold:** ${report.inactivityDays} days (grace period: ${report.gracePeriodDays} days, cap: ${report.maxReclaimPerRun}/run)`,
    `- **Total Seats:** ${report.counts.totalSeats} | **Active:** ${report.counts.active} | **Inactive (Revocable):** ${report.counts.inactiveCandidates} | **Exempt:** ${report.counts.exempt} | **Team-Assigned (Skipped):** ${report.counts.teamAssigned}`,
    `- **Estimated Potential Savings:** **\$${report.savings.potential.monthlySavingsUsd}/mo** (\$${report.savings.potential.annualSavingsUsd}/yr)`,
  ];

  if (report.effectiveMode === 'auto_reclaim') {
    lines.push(
      `- **Reclaimed This Run:** **${report.counts.reclaimed}** (**\$${report.savings.reclaimed.monthlySavingsUsd}/mo** / \$${report.savings.reclaimed.annualSavingsUsd}/yr saved)`
    );
    if (report.counts.warned > 0) {
      lines.push(`- **In Grace Period Warning:** ${report.counts.warned}`);
    }
    if (report.counts.capped > 0) {
      lines.push(
        `- **Safety Cap Triggered:** ${report.counts.capped} eligible seat(s) deferred by \`maxReclaimPerRun=${report.maxReclaimPerRun}\``
      );
    }
  }

  if (report.inactiveCandidates.length > 0) {
    lines.push(
      '',
      '## Inactive Non-Exempt Seats',
      '',
      '| User | Last Activity | Days Inactive | Action |',
      '| --- | --- | ---: | --- |'
    );
    const actionByUser = new Map(report.events.map((e) => [e.username.toLowerCase(), e.action]));
    for (const seat of report.inactiveCandidates) {
      const action = actionByUser.get(seat.username.toLowerCase()) || 'flagged_dry_run';
      const lastAct = seat.lastActivityAt ? seat.lastActivityAt.slice(0, 10) : 'Never';
      const days = seat.daysInactive !== null ? String(seat.daysInactive) : 'N/A';
      lines.push(`| \`@${seat.username}\` | ${lastAct} | ${days} | \`${action}\` |`);
    }
  } else {
    lines.push('', 'No inactive revocable seats detected.');
  }

  if (report.teamAssigned?.length > 0) {
    lines.push(
      '',
      '## Inactive Team-Assigned Seats (Manual Team Removal Required)',
      '',
      '| User | Assigning Team | Last Activity | Days Inactive |',
      '| --- | --- | --- | ---: |'
    );
    for (const seat of report.teamAssigned) {
      const lastAct = seat.lastActivityAt ? seat.lastActivityAt.slice(0, 10) : 'Never';
      const days = seat.daysInactive !== null ? String(seat.daysInactive) : 'N/A';
      lines.push(`| \`@${seat.username}\` | \`${seat.assigningTeamSlug}\` | ${lastAct} | ${days} |`);
    }
  }

  return lines.join('\n');
}

/**
 * Executes a full audit (dry_run or auto_reclaim) for an organization and persists
 * the immutable run + per-seat events to the SQLite AuditStore.
 */
export async function runOrgAudit({
  orgLogin,
  store,
  githubClient,
  now = new Date(),
  overrideMode = null,
}) {
  const org = store.getOrg(orgLogin);
  if (!org) {
    throw new Error(`Organization "${orgLogin}" is not registered in AuditStore`);
  }

  const lockKey = org.orgLogin.toLowerCase();
  if (inFlightOrgs.has(lockKey)) {
    throw Object.assign(new Error(`Audit already in progress for "${org.orgLogin}"`), {
      statusCode: 409,
    });
  }

  inFlightOrgs.add(lockKey);
  try {
    const nowDate = now instanceof Date ? now : new Date(now);
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();

    const planDef = getPlanDefinition(org.marketplacePlan);
    const requestedMode = overrideMode || org.mode;
    let effectiveMode = requestedMode;
    let modeForcedReason = null;

    if (effectiveMode === 'auto_reclaim') {
      if (!planDef.allowAutoReclaim) {
        effectiveMode = 'dry_run';
        modeForcedReason = `Marketplace plan "${org.marketplacePlan}" supports dry_run only`;
      } else if (org.marketplaceStatus === 'cancelled') {
        effectiveMode = 'dry_run';
        modeForcedReason = 'Marketplace subscription is cancelled';
      }
    }

    // 1. Inspect Copilot billing summary to detect plan_type and seat_management_setting.
    let copilotPlan = org.copilotPlan;
    let seatManagementSetting = null;
    if (typeof githubClient.getCopilotBillingSummary === 'function') {
      try {
        const summary = await githubClient.getCopilotBillingSummary(org.orgLogin);
        if (summary?.plan_type === 'enterprise' || summary?.plan_type === 'business') {
          copilotPlan = summary.plan_type;
        }
        if (summary?.seat_management_setting) {
          seatManagementSetting = summary.seat_management_setting;
        }
      } catch {
        // Non-fatal: fall back to configured org.copilotPlan
      }
    }

    if (seatManagementSetting === 'assign_all' && effectiveMode === 'auto_reclaim') {
      effectiveMode = 'dry_run';
      modeForcedReason =
        'Organization uses seat_management_setting="assign_all"; direct per-user revocation is unsupported by GitHub';
    }

    // 2. Resolve exempt team members (uses least-privilege members:read).
    const exemptTeamMembers = [];
    for (const teamSlug of org.exemptTeams) {
      const members = await githubClient.listTeamMembers(org.orgLogin, teamSlug);
      for (const m of members) {
        if (m?.login) exemptTeamMembers.push(m.login);
      }
    }

    // 3. Paginate all Copilot seats and enforce Marketplace plan maxOrgSeats cap.
    const { totalSeats, seats } = await githubClient.listCopilotSeats(org.orgLogin);
    const effectiveTotalSeats = Math.max(totalSeats || 0, seats.length);

    if (effectiveMode === 'auto_reclaim' && effectiveTotalSeats > planDef.maxOrgSeats) {
      effectiveMode = 'dry_run';
      modeForcedReason = `Organization has ${effectiveTotalSeats} seats, exceeding ${planDef.name} plan limit (${planDef.maxOrgSeats}). Upgrade on GitHub Marketplace to enable auto_reclaim.`;
    }

    // 4. Evaluate inactivity, allowlists, and team-assigned seats.
    const evaluation = evaluateSeats({
      seats,
      inactivityDays: org.inactivityDays,
      exemptUsers: org.exemptUsers,
      exemptTeamMembers,
      now: nowDate,
    });

    // 5. Clear grace-period warnings for users who became active again.
    store.clearActiveGraceNotifications(
      org.orgLogin,
      evaluation.active.map((a) => a.username),
      nowIso
    );

    const unitSavings = calculateSavings({ seatCount: 1, copilotPlan }).unitPriceMonthly;
    const events = [];

    for (const ex of evaluation.exempt) {
      events.push({
        username: ex.username,
        action: 'skipped_exempt',
        lastActivityAt: ex.lastActivityAt,
        daysInactive: ex.daysInactive,
        monthlySavingsUsd: 0,
        reason: ex.reason,
      });
    }

    for (const ta of evaluation.teamAssigned) {
      events.push({
        username: ta.username,
        action: 'skipped_team_assigned',
        lastActivityAt: ta.lastActivityAt,
        daysInactive: ta.daysInactive,
        monthlySavingsUsd: 0,
        reason: `Seat assigned via team "${ta.assigningTeamSlug}"; remove user from team instead of selected_users`,
      });
    }

    const warned = [];
    const eligibleForReclaim = [];
    const capped = [];
    let reclaimed = [];

    if (effectiveMode === 'dry_run') {
      for (const seat of evaluation.inactiveCandidates) {
        events.push({
          username: seat.username,
          action: 'flagged_dry_run',
          lastActivityAt: seat.lastActivityAt,
          daysInactive: seat.daysInactive,
          monthlySavingsUsd: unitSavings,
          reason: modeForcedReason || 'dry_run_mode',
        });
      }
    } else {
      for (const seat of evaluation.inactiveCandidates) {
        if (org.gracePeriodDays > 0) {
          const existingGrace = store.getGraceNotification(org.orgLogin, seat.username);
          if (!existingGrace || existingGrace.status !== 'warning') {
            const graceExpiresAt = new Date(nowMs + org.gracePeriodDays * MS_PER_DAY).toISOString();
            store.upsertGraceNotification({
              orgLogin: org.orgLogin,
              username: seat.username,
              firstFlaggedAt: nowIso,
              graceExpiresAt,
              lastActivityAt: seat.lastActivityAt,
              status: 'warning',
              nowIso,
            });
            warned.push({ ...seat, graceExpiresAt });
            events.push({
              username: seat.username,
              action: 'grace_warning',
              lastActivityAt: seat.lastActivityAt,
              daysInactive: seat.daysInactive,
              monthlySavingsUsd: 0,
              reason: `Grace period started; expires ${graceExpiresAt}`,
            });
            continue;
          }

          const expiresMs = Date.parse(existingGrace.grace_expires_at);
          if (nowMs < expiresMs) {
            warned.push({ ...seat, graceExpiresAt: existingGrace.grace_expires_at });
            events.push({
              username: seat.username,
              action: 'grace_warning',
              lastActivityAt: seat.lastActivityAt,
              daysInactive: seat.daysInactive,
              monthlySavingsUsd: 0,
              reason: `Grace period active until ${existingGrace.grace_expires_at}`,
            });
            continue;
          }
        }
        eligibleForReclaim.push(seat);
      }

      const cap = Math.max(1, org.maxReclaimPerRun);
      const toRevoke = eligibleForReclaim.slice(0, cap);
      const overflow = eligibleForReclaim.slice(cap);

      for (const seat of overflow) {
        capped.push(seat);
        events.push({
          username: seat.username,
          action: 'skipped_cap',
          lastActivityAt: seat.lastActivityAt,
          daysInactive: seat.daysInactive,
          monthlySavingsUsd: 0,
          reason: `Safety circuit breaker: maxReclaimPerRun (${cap}) reached`,
        });
      }

      if (toRevoke.length > 0) {
        const usernames = toRevoke.map((s) => s.username);
        await githubClient.revokeCopilotSeats(org.orgLogin, usernames);
        reclaimed = toRevoke;

        for (const seat of toRevoke) {
          store.upsertGraceNotification({
            orgLogin: org.orgLogin,
            username: seat.username,
            firstFlaggedAt: nowIso,
            graceExpiresAt: nowIso,
            lastActivityAt: seat.lastActivityAt,
            status: 'reclaimed',
            nowIso,
          });
          events.push({
            username: seat.username,
            action: 'reclaimed',
            lastActivityAt: seat.lastActivityAt,
            daysInactive: seat.daysInactive,
            monthlySavingsUsd: unitSavings,
            reason: 'Confirmed inactive past threshold and grace period',
          });
        }
      }
    }

    const potentialSavings = calculateSavings({
      seatCount: evaluation.inactiveCandidates.length,
      copilotPlan,
    });
    const reclaimedSavings = calculateSavings({
      seatCount: reclaimed.length,
      copilotPlan,
    });

    const report = {
      orgLogin: org.orgLogin,
      executedAt: nowIso,
      requestedMode,
      effectiveMode,
      modeForcedReason,
      copilotPlan,
      seatManagementSetting,
      marketplacePlan: org.marketplacePlan,
      inactivityDays: org.inactivityDays,
      gracePeriodDays: org.gracePeriodDays,
      maxReclaimPerRun: org.maxReclaimPerRun,
      counts: {
        totalSeats: effectiveTotalSeats,
        active: evaluation.active.length,
        pendingCancellation: evaluation.pendingCancellation.length,
        exempt: evaluation.exempt.length,
        teamAssigned: evaluation.teamAssigned.length,
        inactiveCandidates: evaluation.inactiveCandidates.length,
        warned: warned.length,
        reclaimed: reclaimed.length,
        capped: capped.length,
      },
      savings: {
        unitPriceMonthly: potentialSavings.unitPriceMonthly,
        potential: potentialSavings,
        reclaimed: reclaimedSavings,
      },
      inactiveCandidates: evaluation.inactiveCandidates,
      teamAssigned: evaluation.teamAssigned,
      warned,
      reclaimed,
      capped,
      events,
    };

    const reportMarkdown = formatAuditMarkdown(report);

    const runId = store.recordRun({
      orgLogin: org.orgLogin,
      mode: effectiveMode,
      copilotPlan,
      totalSeats: effectiveTotalSeats,
      inactiveCount: evaluation.inactiveCandidates.length,
      exemptCount: evaluation.exempt.length,
      warnedCount: warned.length,
      reclaimedCount: reclaimed.length,
      cappedCount: capped.length,
      monthlySavingsUsd:
        effectiveMode === 'auto_reclaim'
          ? reclaimedSavings.monthlySavingsUsd
          : potentialSavings.monthlySavingsUsd,
      annualSavingsUsd:
        effectiveMode === 'auto_reclaim'
          ? reclaimedSavings.annualSavingsUsd
          : potentialSavings.annualSavingsUsd,
      reportJson: report,
      reportMarkdown,
      events,
      nowIso,
    });

    return {
      runId,
      report,
      reportMarkdown,
    };
  } finally {
    inFlightOrgs.delete(lockKey);
  }
}
