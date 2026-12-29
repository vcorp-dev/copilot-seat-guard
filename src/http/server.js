import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import {
  DOCS_BASE_URL,
  MARKETPLACE_LISTING_URL,
  MARKETPLACE_PLANS,
  getPlanDefinition,
} from '../core/plans.js';
import { runOrgAudit } from '../core/reclaimer.js';
import {
  handleGitHubWebhook,
  handleMarketplaceWebhook,
  verifyWebhookSignature,
} from '../github/webhooks.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

const HTML_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
});

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    ...HTML_SECURITY_HEADERS,
  });
  res.end(html);
}

async function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function isAuthorizedAdmin(req, adminApiToken) {
  if (!adminApiToken) return false;
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(adminApiToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function renderBillingHtml({ org, latestRun }) {
  const planRows = Object.values(MARKETPLACE_PLANS)
    .map(
      (p) =>
        `<tr>
          <td><strong>${escapeHtml(p.name)}</strong></td>
          <td>$${p.monthlyPriceUsd}/mo</td>
          <td>${Number.isFinite(p.maxOrgSeats) ? `Up to ${p.maxOrgSeats}` : 'Unlimited'}</td>
          <td>${escapeHtml(p.features)}</td>
        </tr>`
    )
    .join('');

  const latestDate = latestRun?.createdAt ? latestRun.createdAt.slice(0, 10) : 'N/A';

  const orgSection = org
    ? `<section class="card" aria-label="Organization status">
        <div class="card-header">
          <h2>Organization: ${escapeHtml(org.orgLogin)}</h2>
          <span class="badge">${escapeHtml(getPlanDefinition(org.marketplacePlan).name)} (${escapeHtml(org.marketplaceStatus)})</span>
        </div>
        <div class="stats-grid">
          <div class="stat">
            <span class="stat-label">Execution Mode</span>
            <span class="stat-value"><code>${escapeHtml(org.mode)}</code></span>
          </div>
          <div class="stat">
            <span class="stat-label">Policy Guardrails</span>
            <span class="stat-value">${org.inactivityDays}d idle · ${org.gracePeriodDays}d grace · ${org.maxReclaimPerRun}/run cap</span>
          </div>
          <div class="stat">
            <span class="stat-label">Latest Audit (${escapeHtml(latestDate)})</span>
            <span class="stat-value">${
              latestRun
                ? `${latestRun.totalSeats} seats · ${latestRun.inactiveCount} inactive · $${latestRun.monthlySavingsUsd}/mo`
                : 'No runs recorded yet'
            }</span>
          </div>
        </div>
        <p class="cta-row"><a class="btn" href="${MARKETPLACE_LISTING_URL}">Manage or Upgrade Plan on GitHub Marketplace</a></p>
      </section>`
    : `<section class="card" aria-label="Marketplace overview">
        <h2>Install or Manage Subscription</h2>
        <p>CopilotSeatGuard runs with <strong>zero repository permissions</strong>. Reclaiming 3 inactive Copilot Business seats ($57/mo) pays for the $49/mo Growth plan.</p>
        <p class="cta-row"><a class="btn" href="${MARKETPLACE_LISTING_URL}">Open CopilotSeatGuard on GitHub Marketplace</a></p>
      </section>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CopilotSeatGuard — Billing &amp; Plans</title>
  <style>
    :root {
      --bg: #ffffff;
      --surface: #f6f8fa;
      --text: #1f2328;
      --muted: #59636e;
      --border: #d0d7de;
      --accent: #1f883d;
      --accent-hover: #1a7f37;
      --focus: #0969da;
      --code-bg: #eaeef2;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --text: #e6edf3;
        --muted: #8b949e;
        --border: #30363d;
        --accent: #238636;
        --accent-hover: #2ea043;
        --focus: #58a6ff;
        --code-bg: #21262d;
      }
    }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
      max-width: 820px;
      margin: 2rem auto;
      padding: 0 1.25rem;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
    }
    h1 { font-size: 1.6rem; margin-bottom: 0.5rem; }
    h2 { font-size: 1.15rem; margin: 0 0 0.75rem; }
    .card {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1.25rem;
      margin: 1.25rem 0;
      background: var(--surface);
    }
    .card-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.75rem;
    }
    .badge {
      font-size: 0.8rem;
      font-weight: 600;
      padding: 0.2rem 0.6rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg);
    }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 0.75rem;
      margin: 0.75rem 0 1rem;
    }
    .stat {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.75rem;
      background: var(--bg);
    }
    .stat-label { display: block; font-size: 0.78rem; color: var(--muted); margin-bottom: 0.25rem; }
    .stat-value { font-size: 0.92rem; font-weight: 600; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; margin-top: 0.75rem; font-size: 0.92rem; }
    th, td { border: 1px solid var(--border); padding: 0.6rem 0.75rem; text-align: left; vertical-align: top; }
    th { background: var(--surface); }
    .cta-row { margin: 1rem 0 0; }
    .btn {
      display: inline-block;
      background: var(--accent);
      color: #ffffff;
      text-decoration: none;
      padding: 0.55rem 1.05rem;
      border-radius: 6px;
      font-weight: 600;
      transition: background-color 120ms ease;
    }
    .btn:hover { background: var(--accent-hover); }
    .btn:focus-visible, a:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
    code { background: var(--code-bg); padding: 0.1rem 0.35rem; border-radius: 4px; font-size: 0.88em; }
    footer {
      margin-top: 2rem;
      padding-top: 1rem;
      border-top: 1px solid var(--border);
      font-size: 0.85rem;
      color: var(--muted);
      display: flex;
      gap: 1.25rem;
      flex-wrap: wrap;
    }
    footer a { color: var(--muted); text-decoration: none; }
    footer a:hover { color: var(--text); text-decoration: underline; }
  </style>
</head>
<body>
  <main>
    <h1>CopilotSeatGuard — Billing &amp; Plans</h1>
    ${orgSection}
    <h2>GitHub Marketplace Plans (Flat-Org Pricing)</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Plan</th><th>Price</th><th>Org Seats</th><th>Included Features</th></tr></thead>
        <tbody>${planRows}</tbody>
      </table>
    </div>
  </main>
  <footer>
    <a href="${DOCS_BASE_URL}/privacy">Privacy Policy</a>
    <a href="${DOCS_BASE_URL}/terms">Terms of Service</a>
    <a href="${DOCS_BASE_URL}/support">Support</a>
  </footer>
</body>
</html>`;
}

export function createServer({
  store,
  config,
  githubClientFactory,
  version = '1.0.0',
  startedAtMs = Date.now(),
}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // 1. GET /health
      if (method === 'GET' && pathname === '/health') {
        const dbOk = store.ping();
        return sendJson(res, dbOk ? 200 : 503, {
          status: dbOk ? 'ok' : 'degraded',
          service: 'copilot-seat-guard',
          version,
          dbOk,
          uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
        });
      }

      // 2. POST /webhooks/github
      if (method === 'POST' && pathname === '/webhooks/github') {
        const deliveryId = String(req.headers['x-github-delivery'] || '').trim();
        if (!deliveryId) {
          return sendJson(res, 400, { error: 'missing_delivery_id' });
        }

        const rawBody = await readRawBody(req);
        const signature = req.headers['x-hub-signature-256'];
        const valid = verifyWebhookSignature({
          payload: rawBody,
          signatureHeader: signature,
          secret: config.githubWebhookSecret,
        });
        if (!valid) {
          return sendJson(res, 401, { error: 'invalid_webhook_signature' });
        }

        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'invalid_json_body' });
        }

        const result = handleGitHubWebhook({
          event: req.headers['x-github-event'],
          deliveryId,
          payload,
          store,
          defaults: config.defaults,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      // 3. POST /webhooks/marketplace
      if (method === 'POST' && pathname === '/webhooks/marketplace') {
        const deliveryId = String(req.headers['x-github-delivery'] || '').trim();
        if (!deliveryId) {
          return sendJson(res, 400, { error: 'missing_delivery_id' });
        }

        const rawBody = await readRawBody(req);
        const signature = req.headers['x-hub-signature-256'];
        const secret = config.marketplaceWebhookSecret || config.githubWebhookSecret;
        const valid = verifyWebhookSignature({
          payload: rawBody,
          signatureHeader: signature,
          secret,
        });
        if (!valid) {
          return sendJson(res, 401, { error: 'invalid_webhook_signature' });
        }

        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return sendJson(res, 400, { error: 'invalid_json_body' });
        }

        const result = handleMarketplaceWebhook({
          event: req.headers['x-github-event'] || 'marketplace_purchase',
          deliveryId,
          payload,
          store,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      // 4. GET /billing (public plan catalog; org-specific telemetry requires Bearer auth)
      if (method === 'GET' && pathname === '/billing') {
        const orgQuery = url.searchParams.get('org');
        const authenticated = isAuthorizedAdmin(req, config.adminApiToken);
        const org = authenticated && orgQuery ? store.getOrg(orgQuery) : null;
        const latestRun = org ? store.getLatestRun(org.orgLogin) : null;

        const accept = String(req.headers.accept || '');
        if (accept.includes('application/json') || url.searchParams.get('format') === 'json') {
          return sendJson(res, 200, {
            marketplaceListingUrl: MARKETPLACE_LISTING_URL,
            plans: MARKETPLACE_PLANS,
            org: org
              ? {
                  orgLogin: org.orgLogin,
                  status: org.status,
                  mode: org.mode,
                  copilotPlan: org.copilotPlan,
                  marketplacePlan: org.marketplacePlan,
                  pendingPlan: org.pendingPlan,
                  marketplaceStatus: org.marketplaceStatus,
                  inactivityDays: org.inactivityDays,
                  gracePeriodDays: org.gracePeriodDays,
                  maxReclaimPerRun: org.maxReclaimPerRun,
                }
              : null,
            latestRun: latestRun
              ? {
                  runId: latestRun.runId,
                  mode: latestRun.mode,
                  totalSeats: latestRun.totalSeats,
                  inactiveCount: latestRun.inactiveCount,
                  reclaimedCount: latestRun.reclaimedCount,
                  monthlySavingsUsd: latestRun.monthlySavingsUsd,
                  annualSavingsUsd: latestRun.annualSavingsUsd,
                  createdAt: latestRun.createdAt,
                }
              : null,
          });
        }

        return sendHtml(res, 200, renderBillingHtml({ org, latestRun }));
      }

      // 5. POST /api/run-audit (authenticated trigger)
      if (method === 'POST' && pathname === '/api/run-audit') {
        if (!isAuthorizedAdmin(req, config.adminApiToken)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }

        const rawBody = await readRawBody(req);
        let body;
        try {
          body = JSON.parse(rawBody.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid_json_body' });
        }

        const orgLogin = body?.org;
        if (!orgLogin) {
          return sendJson(res, 400, { error: 'org_required' });
        }

        const org = store.getOrg(orgLogin);
        if (!org) {
          return sendJson(res, 404, { error: 'org_not_found' });
        }

        const githubClient = await githubClientFactory(org);
        const outcome = await runOrgAudit({
          orgLogin: org.orgLogin,
          store,
          githubClient,
          overrideMode: body.mode || null,
        });
        return sendJson(res, 200, { ok: true, ...outcome });
      }

      // 6. GET /api/orgs/:org/history (authenticated audit ledger query)
      const historyMatch = pathname.match(/^\/api\/orgs\/([^/]+)\/history$/);
      if (method === 'GET' && historyMatch) {
        if (!isAuthorizedAdmin(req, config.adminApiToken)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        const orgLogin = decodeURIComponent(historyMatch[1]);
        const org = store.getOrg(orgLogin);
        if (!org) return sendJson(res, 404, { error: 'org_not_found' });
        return sendJson(res, 200, {
          org,
          runs: store.listRuns(org.orgLogin, 25),
          events: store.listEvents(org.orgLogin, 100),
        });
      }

      // 7. PATCH /api/orgs/:org/config (authenticated policy update)
      const configMatch = pathname.match(/^\/api\/orgs\/([^/]+)\/config$/);
      if (method === 'PATCH' && configMatch) {
        if (!isAuthorizedAdmin(req, config.adminApiToken)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        const orgLogin = decodeURIComponent(configMatch[1]);
        const rawBody = await readRawBody(req);
        let patch;
        try {
          patch = JSON.parse(rawBody.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid_json_body' });
        }
        const updated = store.updateOrgConfig(orgLogin, patch);
        if (!updated) return sendJson(res, 404, { error: 'org_not_found' });
        return sendJson(res, 200, { ok: true, org: updated });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      return sendJson(res, status, {
        error: status === 500 ? 'internal_server_error' : err.message,
      });
    }
  });

  return server;
}
