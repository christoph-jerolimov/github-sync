/**
 * Minimal GitHub REST client built on fetch with:
 *
 *  - a concurrency-limited request pool (parallel API calls),
 *  - primary rate limit handling driven by the `x-ratelimit-*` response
 *    headers (the pool pauses before the quota is exhausted and resumes
 *    at the reset time),
 *  - secondary rate limit / abuse detection handling via `retry-after`,
 *  - transparent retries with exponential backoff for transient errors,
 *  - Link-header pagination helpers, including "how many pages are there
 *    in total" detection used for progress estimation.
 */

export interface GitHubClientOptions {
  token?: string;
  baseUrl?: string;
  concurrency?: number;
  userAgent?: string;
  /** Pause new requests when the remaining quota drops to this value. */
  rateLimitFloor?: number;
  maxRetries?: number;
  onRequest?: (info: { url: string; status: number; rateRemaining: number | null }) => void;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests. */
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface GitHubResponse<T> {
  data: T;
  status: number;
  /** Page number of the last page, if the Link header exposes it. */
  lastPage: number | null;
  /** URL of the next page, if any. */
  nextUrl: string | null;
}

export class GitHubHttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`GitHub API ${status} for ${url}: ${body.slice(0, 300)}`);
    this.name = "GitHubHttpError";
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface RateState {
  remaining: number | null;
  /** Unix epoch seconds at which the primary quota resets. */
  resetAt: number | null;
}

export class GitHubClient {
  private readonly token: string | undefined;
  private readonly baseUrl: string;
  private readonly concurrency: number;
  private readonly userAgent: string;
  private readonly rateLimitFloor: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onRequest?: GitHubClientOptions["onRequest"];

  private active = 0;
  private readonly waiters: Array<() => void> = [];
  /** All requests wait on this promise while the client is rate-limit paused. */
  private pausedUntil: Promise<void> | null = null;
  private rate: RateState = { remaining: null, resetAt: null };
  private requestCount = 0;

  constructor(options: GitHubClientOptions = {}) {
    this.token = options.token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
    this.baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.concurrency = Math.max(1, options.concurrency ?? 8);
    this.userAgent = options.userAgent ?? "github-sync-cli";
    this.rateLimitFloor = options.rateLimitFloor ?? 4;
    this.maxRetries = options.maxRetries ?? 5;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleepImpl ?? defaultSleep;
    this.onRequest = options.onRequest;
  }

  get apiCallsUsed(): number {
    return this.requestCount;
  }

  get rateLimitRemaining(): number | null {
    return this.rate.remaining;
  }

  /** GET a JSON endpoint. `path` may be absolute (pagination next links). */
  async getJson<T = unknown>(
    path: string,
    params?: Record<string, string | number | undefined>,
  ): Promise<GitHubResponse<T>> {
    const res = await this.request(this.buildUrl(path, params), {
      Accept: "application/vnd.github+json",
    });
    const text = await res.text();
    const { lastPage, nextUrl } = parseLinkHeader(res.headers.get("link"));
    return {
      data: (text ? JSON.parse(text) : null) as T,
      status: res.status,
      lastPage,
      nextUrl,
    };
  }

  /**
   * GET a plain-text endpoint (workflow job logs). Returns null when the
   * resource is gone (410/404) — GitHub expires logs after ~90 days.
   */
  async getText(path: string): Promise<string | null> {
    const res = await this.request(this.buildUrl(path), { Accept: "*/*" }, [404, 410]);
    if (res.status === 404 || res.status === 410) {
      // Body must still be consumed to free the connection.
      await res.text();
      return null;
    }
    return res.text();
  }

  /**
   * Iterate all pages of a list endpoint. `extract` unwraps envelope
   * responses (e.g. `{ total_count, jobs: [...] }`); `onFirstPage` receives
   * the total page count (from the Link header) before any further page is
   * fetched, so callers can register remaining pages for estimation.
   */
  async *paginate<T = unknown>(
    path: string,
    params: Record<string, string | number | undefined> = {},
    opts: {
      extract?: (data: unknown) => T[];
      onFirstPage?: (lastPage: number | null) => void;
    } = {},
  ): AsyncGenerator<{ page: number; items: T[] }> {
    let url: string | null = this.buildUrl(path, { per_page: 100, ...params });
    let page = Number(params.page ?? 1);
    let first = true;
    while (url) {
      const res: GitHubResponse<unknown> = await this.getJson(url);
      if (first) {
        opts.onFirstPage?.(res.lastPage ?? (res.nextUrl ? null : page));
        first = false;
      }
      const items = opts.extract
        ? opts.extract(res.data)
        : ((res.data ?? []) as T[]);
      yield { page, items };
      url = res.nextUrl;
      page += 1;
    }
  }

  private buildUrl(
    path: string,
    params?: Record<string, string | number | undefined>,
  ): string {
    const url = new URL(path.startsWith("http") ? path : `${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /**
   * Core request with pooling, rate limiting and retries. `okStatuses`
   * lists non-2xx statuses the caller wants to handle itself.
   */
  private async request(
    url: string,
    headers: Record<string, string>,
    okStatuses: number[] = [],
  ): Promise<Response> {
    await this.acquireSlot();
    try {
      let attempt = 0;
      // Retry loop: transient failures back off exponentially, rate limit
      // responses wait for the documented reset/retry-after time.
      for (;;) {
        await this.waitWhilePaused();
        let res: Response;
        try {
          res = await this.fetchImpl(url, {
            headers: {
              "User-Agent": this.userAgent,
              "X-GitHub-Api-Version": "2022-11-28",
              ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
              ...headers,
            },
            redirect: "follow",
          });
        } catch (err) {
          if (attempt >= this.maxRetries) throw err;
          await this.sleep(backoffMs(attempt++));
          continue;
        }

        this.requestCount += 1;
        this.updateRateState(res);
        this.onRequest?.({
          url,
          status: res.status,
          rateRemaining: this.rate.remaining,
        });

        if (res.ok || okStatuses.includes(res.status)) return res;

        const body = await res.text();
        if (this.isRateLimited(res)) {
          this.pauseForRateLimit(res);
          continue; // does not consume a retry attempt
        }
        if ((res.status >= 500 || res.status === 429) && attempt < this.maxRetries) {
          await this.sleep(backoffMs(attempt++));
          continue;
        }
        throw new GitHubHttpError(res.status, url, body);
      }
    } finally {
      this.releaseSlot();
    }
  }

  private isRateLimited(res: Response): boolean {
    if (res.status !== 403 && res.status !== 429) return false;
    // Primary limit: remaining header hits 0. Secondary limit: retry-after.
    return res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after");
  }

  private updateRateState(res: Response): void {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = res.headers.get("x-ratelimit-reset");
    if (remaining !== null) this.rate.remaining = Number(remaining);
    if (reset !== null) this.rate.resetAt = Number(reset);
    // Proactively pause before we run into 403s.
    if (
      this.rate.remaining !== null &&
      this.rate.remaining <= this.rateLimitFloor &&
      this.pausedUntil === null
    ) {
      const waitMs = this.msUntilReset();
      if (waitMs > 0) this.pauseAll(waitMs);
    }
  }

  private pauseForRateLimit(res: Response): void {
    const retryAfter = res.headers.get("retry-after");
    const waitMs =
      retryAfter !== null ? Number(retryAfter) * 1000 : Math.max(this.msUntilReset(), 1000);
    this.pauseAll(waitMs);
  }

  private msUntilReset(): number {
    if (this.rate.resetAt === null) return 60_000;
    return Math.max(0, this.rate.resetAt * 1000 - Date.now()) + 1000;
  }

  private pauseAll(ms: number): void {
    if (this.pausedUntil !== null) return; // already paused
    this.pausedUntil = this.sleep(ms).then(() => {
      this.pausedUntil = null;
    });
  }

  private async waitWhilePaused(): Promise<void> {
    while (this.pausedUntil !== null) await this.pausedUntil;
  }

  private acquireSlot(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) =>
      this.waiters.push(() => {
        this.active += 1;
        resolve();
      }),
    );
  }

  private releaseSlot(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    next?.();
  }
}

function backoffMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 250);
}

/** Parse a GitHub Link header into the next-page URL and last page number. */
export function parseLinkHeader(header: string | null): {
  nextUrl: string | null;
  lastPage: number | null;
} {
  if (!header) return { nextUrl: null, lastPage: null };
  let nextUrl: string | null = null;
  let lastPage: number | null = null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="(\w+)"/);
    if (!match) continue;
    const [, url, rel] = match;
    if (!url || !rel) continue;
    if (rel === "next") nextUrl = url;
    if (rel === "last") {
      const page = new URL(url).searchParams.get("page");
      if (page) lastPage = Number(page);
    }
  }
  return { nextUrl, lastPage };
}
