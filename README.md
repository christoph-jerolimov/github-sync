# github-sync

A TypeScript CLI (and library) that syncs GitHub **issues, pull requests and
workflows** — with all **comments, status changes (timeline events), labels,
tags, reviews, job steps and logs** — into a **local SQLite copy**, and runs a
second, recreatable **analysis layer** on top of the raw data.

## Highlights

- **Resumable sync jobs** — a sync is planned as a persistent task queue in
  SQLite. Interrupt it (Ctrl-C, crash, network outage, rate limit), run the
  same command again, and it continues exactly where it stopped.
- **Merging writes** — every write is an idempotent upsert keyed by the
  GitHub identity; rows carrying `updated_at` never let a stale double-fetch
  overwrite fresher data.
- **Parallel + rate-limit aware** — a concurrency-limited request pool reads
  the `x-ratelimit-*` / `retry-after` response headers, proactively pauses
  before the quota is exhausted, and resumes at the reset time.
- **Progress + ETA** — the first request of every listing reads the `Link`
  header's last-page number and registers all remaining pages as tasks up
  front, so the progress bar knows the total early and can estimate time left.
- **Individual updates** — subcommands refresh a single issue, PR, workflow
  or workflow run without a full sync.
- **Two layers** — layer 1 is the pure cached GitHub data; layer 2 is derived
  analytics (e.g. issue references found in PR comments become link rows) that
  is versioned and rebuilt from layer 1 whenever the analysis code changes.

## Install

```sh
npm install
npm run build           # compiles to dist/
npm test                # runs the test suite (fake GitHub API, no network)
```

Requires Node.js ≥ 20. Set a token via `GITHUB_TOKEN` (or `GH_TOKEN`, or
`--token`) — unauthenticated requests work but are limited to 60/hour.

> Behind a corporate proxy: Node's built-in `fetch` ignores `HTTPS_PROXY` by
> default. Run with `NODE_USE_ENV_PROXY=1` (and `NODE_EXTRA_CA_CERTS` if the
> proxy intercepts TLS).

## CLI

```sh
# Full sync of everything (issues, pulls, workflows, labels, tags).
github-sync sync owner/repo

# Only some resource groups:
github-sync sync owner/repo --kinds issues,pulls

# Interrupted? The same command resumes the unfinished job.
github-sync sync owner/repo
# ... or explicitly:
github-sync resume owner/repo
github-sync resume --job 3

# A completed sync leaves per-kind watermarks; the next sync is incremental
# (only items updated since). Force a complete re-fetch:
github-sync sync owner/repo --full

# Abandon an unfinished job and start over:
github-sync sync owner/repo --restart

# Update individual items (accepts several at once):
github-sync update issue owner/repo 123 456
github-sync update pull owner/repo 789
github-sync update run owner/repo 4242424242       # one workflow run + jobs + logs
github-sync update workflow owner/repo 171717      # workflow + all of its runs

# Inspect state:
github-sync jobs                # sync jobs and their task progress
github-sync stats owner/repo    # row counts of the local copy

# Layer 2 — rebuild derived analytics from the raw copy:
github-sync analyze owner/repo
github-sync analyzers           # list analyzers, versions, staleness
```

Global options: `--db <path>` (default `./github-sync.db`), `--token`,
`--concurrency <n>` (default 8 parallel API requests).

While syncing, a progress line shows the task bar, percentage, ETA, API calls
used and the remaining rate limit:

```
[███████████░░░░░░░░░░░░░]  46%  1520/3298 tasks  ETA 04:12  api: 1523  limit left: 3476
```

While listings are still being enumerated the total is a lower bound and the
bar shows `(estimating…)` instead of an ETA.

## How resuming works

1. **Planning** seeds one `list` task (page 1) per resource into the
   `sync_tasks` table.
2. Executing a page-1 task reads the total page count from the `Link` header
   and fans out pages 2…N as further tasks — this is also what makes the
   progress total accurate early.
3. List items spawn per-item tasks (PR details/reviews, issue timelines,
   run jobs), and those spawn sub-tasks (job logs).
4. Workers claim pending tasks in parallel and mark them `done`/`failed`.
   All queue state lives in SQLite, so a killed process loses at most the
   requests that were in flight.
5. Tasks are keyed `UNIQUE(job, kind, params)` and inserted with
   `INSERT OR IGNORE`, so re-planning a resumed job never duplicates work,
   and re-fetching data merges via upserts (newest `updated_at` wins).
6. Failed tasks are retried (3 attempts); a job that still has failures ends
   as `failed` and re-running retries exactly the failed tasks.

Completed full syncs record per-kind watermarks (`sync_state`), which later
syncs turn into `since`/`created` filters — incremental by default.

## Data model

Layer 1 (`issues`, `pulls`, `issue_comments`, `review_comments`, `reviews`,
`issue_events`, `labels`, `tags`, `workflows`, `workflow_runs`,
`workflow_jobs`, `job_logs`) stores the **raw GitHub JSON payload** per row
next to a few extracted key/merge columns. Job **steps** live inside the
`workflow_jobs` payload; **status changes** (closed/reopened/labeled/assigned/
cross-referenced/…) are the `issue_events` timeline rows; **logs** are plain
text in `job_logs` (GitHub expires them after ~90 days — expired logs are
recorded as fetched-but-unavailable).

Layer 2 is derived, disposable and reproducible:

- `refs` — cross-reference links extracted from issue/PR bodies, comments and
  reviews: `#123`, `owner/repo#123`, full GitHub URLs, and closing keywords
  (`fixes #123` → `ref_kind = "closes"`). Targets cached locally are resolved
  to `issue` or `pull`.
- `analyzer_state` — name, version and last run per analyzer.

Every analyzer declares a `version`. `analyze` always drops and recreates an
analyzer's output inside a transaction; when the analyzer code evolved (bumped
version), that's reported and the derived data is rebuilt consistently from
the raw layer — the raw cache is the source of truth, analytics are
recreatable at any time. New analyzers implement the `Analyzer` interface and
are added to `BUILTIN_ANALYZERS` in `src/analysis/index.ts`.

## Library API

```ts
import {
  openDatabase, Store, GitHubClient, SyncEngine,
  BUILTIN_ANALYZERS, runAnalyzers,
} from "github-sync";

const store = new Store(openDatabase("./github-sync.db"));
const client = new GitHubClient({ token: process.env.GITHUB_TOKEN, concurrency: 8 });
const engine = new SyncEngine(client, store, {
  onProgress: (s) => console.log(`${s.done}/${s.total}, eta ${s.etaSeconds}s`),
});

const repo = store.getOrCreateRepo("owner", "name");
const job = engine.startOrResumeSync(repo, ["issues", "pulls", "workflows"]);
await engine.runJob(job.id);           // resumable: safe to kill and re-run

runAnalyzers(store, repo, BUILTIN_ANALYZERS);
const links = store.db
  .prepare("SELECT * FROM refs WHERE repo_id = ? AND ref_kind = 'closes'")
  .all(repo.id);
```

`Store` exposes typed upserts/queries; the raw `better-sqlite3` handle is
available as `store.db` for custom SQL.

## Known limits

- GitHub caps deep pagination of the workflow-runs listing (~1000 results per
  filter); repos with more runs need date-windowed syncs (`--full` after the
  watermark exists narrows by created date).
- Repo-level comment listings are used during full syncs (1 request per 100
  comments instead of per-issue requests); per-item endpoints are used by the
  `update` subcommands.
