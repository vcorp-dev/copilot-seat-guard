const DEFAULT_API_BASE = 'https://api.github.com';
const API_VERSION = '2022-11-28';
const MAX_REVOKE_BATCH_SIZE = 50;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Parses the RFC 5988 `Link` header returned by GitHub REST endpoints for `rel="next"`.
 */
export function parseNextLink(linkHeader) {
  if (!linkHeader || typeof linkHeader !== 'string') return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryDelayMs(headers) {
  if (!headers || typeof headers.get !== 'function') return 1000;
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    }
  }
  const reset = headers.get('x-ratelimit-reset');
  if (reset) {
    const resetMs = Number(reset) * 1000 - Date.now();
    if (Number.isFinite(resetMs) && resetMs > 0) {
      return Math.min(resetMs, MAX_RETRY_DELAY_MS);
    }
  }
  return 1000;
}

/**
 * Least-privilege GitHub REST API client for CopilotSeatGuard.
 * Uses ONLY:
 *  - organization_copilot_seat_management: write (list/revoke seats + billing summary)
 *  - members: read (resolve exemptTeams)
 * Zero repository permissions (NO contents, NO issues, NO pull_requests).
 */
export class GitHubClient {
  constructor({
    token,
    apiBaseUrl = DEFAULT_API_BASE,
    fetchImpl = fetch,
    requestTimeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = 2,
    sleepImpl = defaultSleep,
  }) {
    if (!token) throw new Error('GitHubClient requires an installation access token');
    this.token = token;
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, '');
    this.fetchImpl = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxRetries = maxRetries;
    this.sleepImpl = sleepImpl;
  }

  async #request(urlOrPath, { method = 'GET', body = undefined } = {}) {
    const url = urlOrPath.startsWith('http://') || urlOrPath.startsWith('https://')
      ? urlOrPath
      : `${this.apiBaseUrl}${urlOrPath}`;

    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': 'CopilotSeatGuard/1.0',
    };

    const baseInit = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      baseInit.body = JSON.stringify(body);
    }

    let attempt = 0;
    while (true) {
      const init = {
        ...baseInit,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      };
      const res = await this.fetchImpl(url, init);

      const isRateLimited =
        res.status === 429 ||
        (res.status === 403 &&
          typeof res.headers?.get === 'function' &&
          (res.headers.get('retry-after') || res.headers.get('x-ratelimit-remaining') === '0'));

      if (isRateLimited && attempt < this.maxRetries) {
        attempt += 1;
        const delayMs = parseRetryDelayMs(res.headers);
        await this.sleepImpl(delayMs);
        continue;
      }

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`GitHub API ${method} ${url} failed (${res.status}): ${text}`);
      }

      const data = res.status === 204 ? null : await res.json();
      const linkHeader = typeof res.headers?.get === 'function' ? res.headers.get('link') : null;
      return { data, linkHeader, status: res.status };
    }
  }

  /**
   * Paginates GET /orgs/{org}/copilot/billing/seats across all pages.
   */
  async listCopilotSeats(org, { perPage = 100, maxPages = 100 } = {}) {
    const seats = [];
    let totalSeats = 0;
    let nextUrl = `/orgs/${encodeURIComponent(org)}/copilot/billing/seats?per_page=${perPage}&page=1`;
    let pageCount = 0;

    while (nextUrl && pageCount < maxPages) {
      pageCount += 1;
      const { data, linkHeader } = await this.#request(nextUrl);
      const pageSeats = Array.isArray(data?.seats) ? data.seats : [];
      if (typeof data?.total_seats === 'number') {
        totalSeats = data.total_seats;
      }
      seats.push(...pageSeats);

      const headerNext = parseNextLink(linkHeader);
      if (headerNext) {
        nextUrl = headerNext;
      } else if (totalSeats > 0 && seats.length < totalSeats && pageSeats.length === perPage) {
        nextUrl = `/orgs/${encodeURIComponent(org)}/copilot/billing/seats?per_page=${perPage}&page=${pageCount + 1}`;
      } else {
        nextUrl = null;
      }
    }

    return {
      totalSeats: totalSeats || seats.length,
      seats,
    };
  }

  /**
   * Fetches org Copilot billing summary to detect `plan_type` (`business` vs `enterprise`)
   * and `seat_management_setting` (`assign_all` vs `assign_selected`).
   */
  async getCopilotBillingSummary(org) {
    const { data } = await this.#request(`/orgs/${encodeURIComponent(org)}/copilot/billing`);
    return data;
  }

  /**
   * Paginates GET /orgs/{org}/teams/{team_slug}/members (requires members: read).
   */
  async listTeamMembers(org, teamSlug, { perPage = 100, maxPages = 50 } = {}) {
    const members = [];
    let nextUrl = `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(teamSlug)}/members?per_page=${perPage}&page=1`;
    let pageCount = 0;

    while (nextUrl && pageCount < maxPages) {
      pageCount += 1;
      const { data, linkHeader } = await this.#request(nextUrl);
      const pageMembers = Array.isArray(data) ? data : [];
      members.push(...pageMembers);
      nextUrl = parseNextLink(linkHeader);
    }

    return members;
  }

  /**
   * Calls DELETE /orgs/{org}/copilot/billing/selected_users in safe batches of up to 50 users.
   */
  async revokeCopilotSeats(org, usernames) {
    const clean = [...new Set((usernames || []).map((u) => String(u).trim()).filter(Boolean))];
    if (clean.length === 0) return { seatsCancelled: 0, batches: 0 };

    let seatsCancelled = 0;
    let batches = 0;

    for (let i = 0; i < clean.length; i += MAX_REVOKE_BATCH_SIZE) {
      const batch = clean.slice(i, i + MAX_REVOKE_BATCH_SIZE);
      const { data } = await this.#request(
        `/orgs/${encodeURIComponent(org)}/copilot/billing/selected_users`,
        {
          method: 'DELETE',
          body: { selected_usernames: batch },
        }
      );
      seatsCancelled += typeof data?.seats_cancelled === 'number' ? data.seats_cancelled : batch.length;
      batches += 1;
    }

    return { seatsCancelled, batches };
  }
}
