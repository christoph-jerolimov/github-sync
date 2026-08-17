import type { GitHubClient } from "../github/client.js";
import type { Store } from "../db/store.js";
import type {
  CommentPayload,
  GitHubEntity,
  IssuePayload,
  RepoRow,
  WorkflowJobPayload,
  WorkflowRunPayload,
} from "../types.js";

/**
 * Task handlers. A sync job is a persistent queue of small tasks; each task
 * performs one page fetch (or one item's sub-resources) and may enqueue
 * follow-up tasks. Because tasks are persisted with a unique
 * (job, kind, params) key and every write is an idempotent upsert, an
 * interrupted job resumes exactly where it stopped and overlapping fetches
 * merge rather than duplicate.
 */

export type ListTarget =
  | "issues"
  | "pulls"
  | "issue_comments"
  | "review_comments"
  | "labels"
  | "tags"
  | "workflows"
  | "runs";

export type TaskKind =
  | "list" //             { target, page, since?, workflowId? }
  | "issue-detail" //     { number }        issue + comments + timeline (+ PR parts)
  | "issue-comments" //   { number }        per-issue conversation comments
  | "issue-timeline" //   { number }        status changes, label events, ...
  | "pull-detail" //      { number }        full PR payload (merge state, stats)
  | "pull-reviews" //     { number }
  | "pull-comments" //    { number }        per-PR inline review comments
  | "workflow-detail" //  { workflowId }
  | "run-detail" //       { runId }
  | "run-jobs" //         { runId }         jobs incl. steps, spawns job-logs
  | "job-logs"; //        { jobId }

export interface TaskContext {
  client: GitHubClient;
  store: Store;
  repo: RepoRow;
  enqueue: (kind: TaskKind, params: Record<string, unknown>) => void;
}

export async function executeTask(
  ctx: TaskContext,
  kind: string,
  params: Record<string, unknown>,
): Promise<void> {
  switch (kind as TaskKind) {
    case "list":
      return handleListPage(ctx, params);
    case "issue-detail":
      return handleIssueDetail(ctx, Number(params.number));
    case "issue-comments":
      return handleIssueComments(ctx, Number(params.number));
    case "issue-timeline":
      return handleIssueTimeline(ctx, Number(params.number));
    case "pull-detail":
      return handlePullDetail(ctx, Number(params.number));
    case "pull-reviews":
      return handlePullReviews(ctx, Number(params.number));
    case "pull-comments":
      return handlePullComments(ctx, Number(params.number));
    case "workflow-detail":
      return handleWorkflowDetail(ctx, Number(params.workflowId));
    case "run-detail":
      return handleRunDetail(ctx, Number(params.runId));
    case "run-jobs":
      return handleRunJobs(ctx, Number(params.runId));
    case "job-logs":
      return handleJobLogs(ctx, Number(params.jobId));
    default:
      throw new Error(`Unknown task kind: ${kind}`);
  }
}

function repoPath(repo: RepoRow, suffix = ""): string {
  return `/repos/${repo.owner}/${repo.name}${suffix}`;
}

// --------------------------------------------------------------- list pages

interface ListSpec {
  path: (repo: RepoRow, params: Record<string, unknown>) => string;
  query: (since: string | undefined) => Record<string, string | number | undefined>;
  extract?: (data: unknown) => unknown[];
  /**
   * With a `since` watermark some endpoints cannot filter server-side; those
   * are paged sequentially (sorted by updated desc) and stop as soon as a
   * page's oldest item is older than the watermark.
   */
  sequentialWhenSince?: boolean;
}

const LIST_SPECS: Record<ListTarget, ListSpec> = {
  issues: {
    path: (repo) => repoPath(repo, "/issues"),
    query: (since) => ({ state: "all", sort: "updated", direction: "asc", since }),
  },
  pulls: {
    path: (repo) => repoPath(repo, "/pulls"),
    query: () => ({ state: "all", sort: "updated", direction: "desc" }),
    sequentialWhenSince: true,
  },
  issue_comments: {
    path: (repo) => repoPath(repo, "/issues/comments"),
    query: (since) => ({ sort: "updated", direction: "asc", since }),
  },
  review_comments: {
    path: (repo) => repoPath(repo, "/pulls/comments"),
    query: (since) => ({ sort: "updated", direction: "asc", since }),
  },
  labels: {
    path: (repo) => repoPath(repo, "/labels"),
    query: () => ({}),
  },
  tags: {
    path: (repo) => repoPath(repo, "/tags"),
    query: () => ({}),
  },
  workflows: {
    path: (repo) => repoPath(repo, "/actions/workflows"),
    query: () => ({}),
    extract: (data) => (data as { workflows?: unknown[] })?.workflows ?? [],
  },
  runs: {
    path: (repo, params) =>
      params.workflowId
        ? repoPath(repo, `/actions/workflows/${params.workflowId}/runs`)
        : repoPath(repo, "/actions/runs"),
    // The runs endpoint has no `since`, but supports a created-date range.
    query: (since) => ({ created: since ? `>=${since.slice(0, 10)}` : undefined }),
    extract: (data) => (data as { workflow_runs?: unknown[] })?.workflow_runs ?? [],
  },
};

async function handleListPage(
  ctx: TaskContext,
  params: Record<string, unknown>,
): Promise<void> {
  const target = params.target as ListTarget;
  const page = Number(params.page ?? 1);
  const since = params.since as string | undefined;
  const spec = LIST_SPECS[target];
  if (!spec) throw new Error(`Unknown list target: ${target}`);

  const res = await ctx.client.getJson(spec.path(ctx.repo, params), {
    per_page: 100,
    page,
    ...spec.query(since),
  });
  const items = (spec.extract ? spec.extract(res.data) : (res.data as unknown[])) ?? [];

  const sequential = Boolean(spec.sequentialWhenSince && since);
  if (page === 1 && !sequential && res.lastPage !== null) {
    // Fan out the remaining pages as parallel tasks. Registering them all up
    // front is also what makes the progress total / ETA meaningful early.
    for (let p = 2; p <= res.lastPage; p++) {
      ctx.enqueue("list", { ...params, page: p });
    }
  }

  let reachedWatermark = false;
  for (const raw of items) {
    reachedWatermark = storeListItem(ctx, target, raw, since) || reachedWatermark;
  }

  if (sequential && res.nextUrl && !reachedWatermark) {
    ctx.enqueue("list", { ...params, page: page + 1 });
  }
}

/**
 * Store one item from a list page and enqueue its per-item follow-up tasks.
 * Returns true when the item is older than the incremental watermark (used
 * by sequentially paged targets to stop early).
 */
function storeListItem(
  ctx: TaskContext,
  target: ListTarget,
  raw: unknown,
  since: string | undefined,
): boolean {
  const { store, repo, enqueue } = ctx;
  switch (target) {
    case "issues": {
      const issue = raw as IssuePayload;
      store.upsertIssue(repo.id, issue);
      enqueue("issue-timeline", { number: issue.number });
      return false;
    }
    case "pulls": {
      const pull = raw as IssuePayload;
      const stale = Boolean(since && pull.updated_at && pull.updated_at < since);
      store.upsertPull(repo.id, pull);
      if (!stale) {
        enqueue("pull-detail", { number: pull.number });
        enqueue("pull-reviews", { number: pull.number });
      }
      return stale;
    }
    case "issue_comments":
      store.upsertIssueComment(repo.id, raw as CommentPayload);
      return false;
    case "review_comments":
      store.upsertReviewComment(repo.id, raw as CommentPayload);
      return false;
    case "labels":
      store.upsertLabel(repo.id, raw as GitHubEntity);
      return false;
    case "tags":
      store.upsertTag(repo.id, raw as GitHubEntity);
      return false;
    case "workflows":
      store.upsertWorkflow(repo.id, raw as GitHubEntity);
      return false;
    case "runs": {
      const run = raw as WorkflowRunPayload;
      store.upsertWorkflowRun(repo.id, run);
      enqueue("run-jobs", { runId: run.id });
      return false;
    }
  }
}

// ------------------------------------------------------------ issue tasks

async function handleIssueDetail(ctx: TaskContext, number: number): Promise<void> {
  const res = await ctx.client.getJson<IssuePayload>(repoPath(ctx.repo, `/issues/${number}`));
  ctx.store.upsertIssue(ctx.repo.id, res.data);
  ctx.enqueue("issue-comments", { number });
  ctx.enqueue("issue-timeline", { number });
  if (res.data.pull_request) {
    ctx.enqueue("pull-detail", { number });
    ctx.enqueue("pull-reviews", { number });
    ctx.enqueue("pull-comments", { number });
  }
}

async function handleIssueComments(ctx: TaskContext, number: number): Promise<void> {
  for await (const { items } of ctx.client.paginate<CommentPayload>(
    repoPath(ctx.repo, `/issues/${number}/comments`),
  )) {
    for (const comment of items) ctx.store.upsertIssueComment(ctx.repo.id, comment);
  }
}

async function handleIssueTimeline(ctx: TaskContext, number: number): Promise<void> {
  for await (const { items } of ctx.client.paginate<GitHubEntity>(
    repoPath(ctx.repo, `/issues/${number}/timeline`),
  )) {
    for (const event of items) ctx.store.upsertIssueEvent(ctx.repo.id, number, event);
  }
}

// ------------------------------------------------------------- pull tasks

async function handlePullDetail(ctx: TaskContext, number: number): Promise<void> {
  const res = await ctx.client.getJson<IssuePayload>(repoPath(ctx.repo, `/pulls/${number}`));
  ctx.store.upsertPull(ctx.repo.id, res.data);
}

async function handlePullReviews(ctx: TaskContext, number: number): Promise<void> {
  for await (const { items } of ctx.client.paginate<GitHubEntity>(
    repoPath(ctx.repo, `/pulls/${number}/reviews`),
  )) {
    for (const review of items) ctx.store.upsertReview(ctx.repo.id, number, review);
  }
}

async function handlePullComments(ctx: TaskContext, number: number): Promise<void> {
  for await (const { items } of ctx.client.paginate<CommentPayload>(
    repoPath(ctx.repo, `/pulls/${number}/comments`),
  )) {
    for (const comment of items) ctx.store.upsertReviewComment(ctx.repo.id, comment);
  }
}

// --------------------------------------------------------- workflow tasks

async function handleWorkflowDetail(ctx: TaskContext, workflowId: number): Promise<void> {
  const res = await ctx.client.getJson<GitHubEntity>(
    repoPath(ctx.repo, `/actions/workflows/${workflowId}`),
  );
  ctx.store.upsertWorkflow(ctx.repo.id, res.data);
  // Refresh this workflow's runs (first listing page enumerates the rest).
  ctx.enqueue("list", { target: "runs", page: 1, workflowId });
}

async function handleRunDetail(ctx: TaskContext, runId: number): Promise<void> {
  const res = await ctx.client.getJson<WorkflowRunPayload>(
    repoPath(ctx.repo, `/actions/runs/${runId}`),
  );
  ctx.store.upsertWorkflowRun(ctx.repo.id, res.data);
  ctx.enqueue("run-jobs", { runId });
}

async function handleRunJobs(ctx: TaskContext, runId: number): Promise<void> {
  for await (const { items } of ctx.client.paginate<WorkflowJobPayload>(
    repoPath(ctx.repo, `/actions/runs/${runId}/jobs`),
    { filter: "all" },
    { extract: (data) => (data as { jobs?: WorkflowJobPayload[] })?.jobs ?? [] },
  )) {
    for (const job of items) {
      // Steps travel inside the job payload.
      ctx.store.upsertWorkflowJob(ctx.repo.id, job);
      if (job.status === "completed") {
        ctx.enqueue("job-logs", { jobId: job.id });
      }
    }
  }
}

async function handleJobLogs(ctx: TaskContext, jobId: number): Promise<void> {
  // Logs never change once a job completed — skip if already cached.
  const existing = ctx.store.db
    .prepare("SELECT log FROM job_logs WHERE repo_id = ? AND job_id = ? AND log IS NOT NULL")
    .get(ctx.repo.id, jobId);
  if (existing) return;
  const log = await ctx.client.getText(
    repoPath(ctx.repo, `/actions/jobs/${jobId}/logs`),
  );
  // null = expired on GitHub's side (kept ~90 days); record the attempt.
  ctx.store.upsertJobLog(ctx.repo.id, jobId, log);
}
