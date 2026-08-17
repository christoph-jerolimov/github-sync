import type { GitHubClient } from "../github/client.js";
import { Store } from "../db/store.js";
import type { ProgressSnapshot, RepoRow, SyncJobRow, SyncKind } from "../types.js";
import { executeTask, type TaskKind } from "./tasks.js";

export interface SyncEngineOptions {
  concurrency?: number;
  /** Max attempts per task before it is marked failed. */
  maxTaskAttempts?: number;
  onProgress?: (snapshot: ProgressSnapshot) => void;
  log?: (message: string) => void;
}

export interface SyncRunResult {
  job: SyncJobRow;
  status: "completed" | "failed" | "cancelled";
  done: number;
  failed: number;
  apiCallsUsed: number;
}

/**
 * Executes sync jobs against the persistent task queue.
 *
 * Planning seeds one `list` task (page 1) per resource; executing a page-1
 * task discovers the total page count and fans the remaining pages out as
 * further tasks, and item tasks spawn sub-item tasks (run -> jobs -> logs).
 * All state lives in SQLite, so a crashed/killed/failed job can be resumed
 * and continues with exactly the tasks that are still pending.
 */
export class SyncEngine {
  private readonly concurrency: number;
  private readonly maxTaskAttempts: number;
  private readonly onProgress?: (snapshot: ProgressSnapshot) => void;
  private readonly log: (message: string) => void;
  private cancelled = false;

  constructor(
    private readonly client: GitHubClient,
    private readonly store: Store,
    options: SyncEngineOptions = {},
  ) {
    this.concurrency = Math.max(1, options.concurrency ?? 8);
    this.maxTaskAttempts = options.maxTaskAttempts ?? 3;
    this.onProgress = options.onProgress;
    this.log = options.log ?? (() => {});
  }

  /** Ask the engine to stop after in-flight tasks finish (job stays resumable). */
  cancel(): void {
    this.cancelled = true;
  }

  /**
   * Start a new full sync job, or resume the newest unfinished one for the
   * repo (unless `restart` forces a fresh job). Incremental by default:
   * completed prior jobs leave per-kind watermarks that turn into `since`
   * filters, unless `full` is set.
   */
  startOrResumeSync(
    repo: RepoRow,
    kinds: SyncKind[],
    opts: { restart?: boolean; full?: boolean } = {},
  ): SyncJobRow {
    if (!opts.restart) {
      const resumable = this.store.findResumableJob(repo.id);
      if (resumable) {
        this.log(
          `Resuming job #${resumable.id} (started ${resumable.started_at}, ` +
            `${this.store.taskCounts(resumable.id).pending} tasks pending)`,
        );
        this.store.setJobStatus(resumable.id, "running");
        return resumable;
      }
    }
    const job = this.store.createJob(repo.id, kinds);
    this.planFullSync(job, repo, kinds, opts.full ?? false);
    this.log(`Created sync job #${job.id} for ${repo.owner}/${repo.name} [${kinds.join(", ")}]`);
    return job;
  }

  /** Create a small ad-hoc job for updating individual items. */
  createUpdateJob(repo: RepoRow, seeds: Array<{ kind: TaskKind; params: Record<string, unknown> }>): SyncJobRow {
    // kinds = [] -> no incremental watermark is written on completion.
    const job = this.store.createJob(repo.id, []);
    for (const seed of seeds) this.store.enqueueTask(job.id, seed.kind, seed.params);
    return job;
  }

  private planFullSync(job: SyncJobRow, repo: RepoRow, kinds: SyncKind[], full: boolean): void {
    const since = (kind: SyncKind): string | undefined =>
      full ? undefined : this.store.getLastSyncedAt(repo.id, kind);
    const seed = (target: string, extra: Record<string, unknown> = {}) =>
      this.store.enqueueTask(job.id, "list", { target, page: 1, ...extra });

    if (kinds.includes("issues")) {
      seed("issues", { since: since("issues") });
      // Repo-level comment listing covers issue and PR conversation comments
      // in ~1 call per 100 comments instead of 1+ calls per issue.
      seed("issue_comments", { since: since("issues") });
    }
    if (kinds.includes("pulls")) {
      seed("pulls", { since: since("pulls") });
      seed("review_comments", { since: since("pulls") });
      if (!kinds.includes("issues")) {
        // PR conversation comments live on the issues comment endpoint.
        seed("issue_comments", { since: since("pulls") });
      }
    }
    if (kinds.includes("workflows")) {
      seed("workflows");
      seed("runs", { since: since("workflows") });
    }
    if (kinds.includes("labels")) seed("labels");
    if (kinds.includes("tags")) seed("tags");
  }

  /**
   * Run a job's pending tasks with a parallel worker pool until the queue
   * drains (or the run is cancelled). Failed tasks are retried up to
   * `maxTaskAttempts` times; previously failed tasks of a resumed job get a
   * fresh chance.
   */
  async runJob(jobId: number): Promise<SyncRunResult> {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error(`No such sync job: #${jobId}`);
    const repo = this.store.db
      .prepare("SELECT id, owner, name FROM repos WHERE id = ?")
      .get(job.repo_id) as RepoRow;

    const retried = this.store.resetFailedTasks(jobId);
    if (retried > 0) this.log(`Retrying ${retried} previously failed task(s)`);

    const ctx = {
      client: this.client,
      store: this.store,
      repo,
      enqueue: (kind: TaskKind, params: Record<string, unknown>) => {
        this.store.enqueueTask(jobId, kind, params);
      },
    };

    const inFlight = new Map<number, Promise<void>>();
    const recentCompletions: number[] = []; // timestamps for the ETA window
    const startedAt = Date.now();

    const emitProgress = () => {
      if (!this.onProgress) return;
      const counts = this.store.taskCounts(jobId);
      this.onProgress({
        total: counts.total,
        done: counts.done,
        failed: counts.failed,
        estimating: this.hasPendingListTasks(jobId),
        apiCallsUsed: this.client.apiCallsUsed,
        rateLimitRemaining: this.client.rateLimitRemaining,
        etaSeconds: estimateEta(counts, recentCompletions, startedAt),
      });
    };

    emitProgress();
    for (;;) {
      if (!this.cancelled) {
        const capacity = this.concurrency - inFlight.size;
        if (capacity > 0) {
          const tasks = this.store.claimPendingTasks(jobId, capacity, [...inFlight.keys()]);
          for (const task of tasks) {
            const promise = executeTask(ctx, task.kind, task.params)
              .then(() => {
                this.store.markTask(task.id, "done");
                recentCompletions.push(Date.now());
                if (recentCompletions.length > 50) recentCompletions.shift();
              })
              .catch((err: unknown) => {
                const message = err instanceof Error ? err.message : String(err);
                // markTask increments attempts; requeue below the limit.
                const failed = task.attempts + 1 >= this.maxTaskAttempts;
                this.store.markTask(task.id, failed ? "failed" : "pending", message);
                if (failed) this.log(`Task ${task.kind} ${JSON.stringify(task.params)} failed: ${message}`);
              })
              .finally(() => {
                inFlight.delete(task.id);
              });
            inFlight.set(task.id, promise);
          }
        }
      }
      if (inFlight.size === 0) {
        if (this.cancelled) break;
        // No tasks in flight and nothing claimable -> the queue is drained.
        if (this.store.claimPendingTasks(jobId, 1, []).length === 0) break;
        continue;
      }
      await Promise.race(inFlight.values());
      emitProgress();
    }

    const counts = this.store.taskCounts(jobId);
    emitProgress();

    let status: SyncRunResult["status"];
    if (this.cancelled && counts.pending > 0) {
      status = "cancelled";
      // Leave the job as resumable work-in-progress.
      this.store.setJobStatus(jobId, "running");
    } else if (counts.failed > 0) {
      status = "failed";
      this.store.setJobStatus(jobId, "failed", `${counts.failed} task(s) failed`);
    } else {
      status = "completed";
      this.store.setJobStatus(jobId, "completed");
      // Watermark for the next incremental sync: everything updated before
      // this job *started* is now guaranteed to be cached.
      for (const kind of job.kinds) {
        this.store.setLastSyncedAt(job.repo_id, kind, job.started_at);
      }
    }

    return {
      job,
      status,
      done: counts.done,
      failed: counts.failed,
      apiCallsUsed: this.client.apiCallsUsed,
    };
  }

  private hasPendingListTasks(jobId: number): boolean {
    const row = this.store.db
      .prepare(
        "SELECT COUNT(*) AS c FROM sync_tasks WHERE job_id = ? AND kind = 'list' AND status = 'pending'",
      )
      .get(jobId) as { c: number };
    return row.c > 0;
  }
}

function estimateEta(
  counts: { total: number; done: number; pending: number },
  recentCompletions: number[],
  startedAt: number,
): number | null {
  const remaining = counts.pending;
  if (remaining === 0) return 0;
  // Prefer the rate over the recent completion window; fall back to the
  // whole-run average early on.
  let ratePerMs: number | null = null;
  if (recentCompletions.length >= 5) {
    const first = recentCompletions[0]!;
    const last = recentCompletions[recentCompletions.length - 1]!;
    if (last > first) ratePerMs = (recentCompletions.length - 1) / (last - first);
  }
  if (ratePerMs === null) {
    const elapsed = Date.now() - startedAt;
    if (counts.done < 3 || elapsed <= 0) return null;
    ratePerMs = counts.done / elapsed;
  }
  if (!ratePerMs || ratePerMs <= 0) return null;
  return Math.round(remaining / ratePerMs / 1000);
}
