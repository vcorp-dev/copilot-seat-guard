import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AuditStore } from './core/store.js';
import { DailyScheduler } from './core/scheduler.js';
import { InstallationTokenCache } from './github/auth.js';
import { GitHubClient } from './github/client.js';
import { createServer } from './http/server.js';

function loadPrivateKey(env) {
  if (env.GITHUB_PRIVATE_KEY) {
    return env.GITHUB_PRIVATE_KEY.replace(/\\n/g, '\n');
  }
  if (env.GITHUB_PRIVATE_KEY_PATH) {
    return readFileSync(env.GITHUB_PRIVATE_KEY_PATH, 'utf8');
  }
  return '';
}

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    host: env.HOST || '0.0.0.0',
    sqlitePath: env.SQLITE_PATH || './data/copilot-seat-guard.db',
    githubAppId: env.GITHUB_APP_ID || '',
    githubPrivateKey: loadPrivateKey(env),
    githubWebhookSecret: env.GITHUB_WEBHOOK_SECRET || '',
    marketplaceWebhookSecret: env.MARKETPLACE_WEBHOOK_SECRET || env.GITHUB_WEBHOOK_SECRET || '',
    adminApiToken: env.ADMIN_API_TOKEN || '',
    schedulerEnabled: env.SCHEDULER_ENABLED !== 'false',
    schedulerCronHourUtc: Number(env.SCHEDULER_CRON_HOUR_UTC ?? 6),
    defaults: {
      inactivityDays: Number(env.DEFAULT_INACTIVITY_DAYS || 30),
      gracePeriodDays: Number(env.DEFAULT_GRACE_PERIOD_DAYS || 7),
      maxReclaimPerRun: Number(env.DEFAULT_MAX_RECLAIM_PER_RUN || 10),
      copilotPlan: env.DEFAULT_COPILOT_PLAN === 'enterprise' ? 'enterprise' : 'business',
    },
  };
}

export function startApp(env = process.env) {
  const config = loadConfig(env);
  const store = new AuditStore(config.sqlitePath);

  const tokenCache = new InstallationTokenCache({
    appId: config.githubAppId,
    privateKey: config.githubPrivateKey,
  });

  const githubClientFactory = async (org) => {
    if (!org.installationId) {
      throw new Error(`Organization "${org.orgLogin}" has no GitHub App installation_id`);
    }
    const token = await tokenCache.getToken(org.installationId);
    return new GitHubClient({ token });
  };

  const server = createServer({
    store,
    config,
    githubClientFactory,
  });

  const scheduler = new DailyScheduler({
    store,
    githubClientFactory,
    cronHourUtc: config.schedulerCronHourUtc,
  });

  server.listen(config.port, config.host, () => {
    console.log(
      `[CopilotSeatGuard] Listening on http://${config.host}:${config.port} (sqlite=${config.sqlitePath})`
    );
  });

  if (config.schedulerEnabled) {
    scheduler.start();
  }

  const shutdown = () => {
    scheduler.stop();
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, store, scheduler, config };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startApp();
}
