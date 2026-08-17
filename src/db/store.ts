import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import type {
  CommentPayload,
  GitHubEntity,
  IssuePayload,
  JobStatus,
  RepoRow,
  SyncJobRow,
  SyncKind,
  SyncTaskRow,
  TaskStatus,
  WorkflowJobPayload,
  WorkflowRunPayload,
} from "../types.js";

/**
 * Typed storage API over the SQLite database — this is the programmatic
 * interface for both the sync engine and external consumers.
 *
 * All writes are idempotent upserts. Rows that carry an `updated_at`
 * timestamp only overwrite existing data when the incoming payload is the
 * same age or newer, so fetching the same item twice (or resuming a job
 * that partially overlapped an earlier one) merges instead of clobbering
 * fresher data with stale responses.
 */
export class Store {
  constructor(readonly db: Database) {}

  private now(): string {
    return new Date().toISOString();
  }

  // ------------------------------------------------------------ repos

  getOrCreateRepo(owner: string, name: string): RepoRow {
    this.db
      .prepare("INSERT OR IGNORE INTO repos (owner, name) VALUES (?, ?)")
      .run(owner, name);
    return this.db
      .prepare("SELECT id, owner, name FROM repos WHERE owner = ? AND name = ?")
      .get(owner, name) as RepoRow;
  }

  findRepo(owner: string, name: string): RepoRow | undefined {
    return this.db
      .prepare("SELECT id, owner, name FROM repos WHERE owner = ? AND name = ?")
      .get(owner, name) as RepoRow | undefined;
  }

  // ------------------------------------------------- layer 1 upserts

  upsertIssue(repoId: number, issue: IssuePayload): void {
    this.db
      .prepare(
        `INSERT INTO issues (repo_id, number, state, is_pull, updated_at, fetched_at, data)
         VALUES (@repoId, @number, @state, @isPull, @updatedAt, @fetchedAt, @data)
         ON CONFLICT(repo_id, number) DO UPDATE SET
           state = excluded.state,
           is_pull = excluded.is_pull,
           updated_at = excluded.updated_at,
           fetched_at = excluded.fetched_at,
           data = excluded.data
         WHERE excluded.updated_at IS NULL
            OR issues.updated_at IS NULL
            OR excluded.updated_at >= issues.updated_at`,
      )
      .run({
        repoId,
        number: issue.number,
        state: issue.state ?? null,
        isPull: issue.pull_request ? 1 : 0,
        updatedAt: issue.updated_at ?? null,
        fetchedAt: this.now(),
        data: JSON.stringify(issue),
      });
  }

  upsertPull(repoId: number, pull: IssuePayload): void {
    this.db
      .prepare(
        `INSERT INTO pulls (repo_id, number, state, updated_at, fetched_at, data)
         VALUES (@repoId, @number, @state, @updatedAt, @fetchedAt, @data)
         ON CONFLICT(repo_id, number) DO UPDATE SET
           state = excluded.state,
           updated_at = excluded.updated_at,
           fetched_at = excluded.fetched_at,
           data = excluded.data
         WHERE excluded.updated_at IS NULL
            OR pulls.updated_at IS NULL
            OR excluded.updated_at >= pulls.updated_at`,
      )
      .run({
        repoId,
        number: pull.number,
        state: pull.state ?? null,
        updatedAt: pull.updated_at ?? null,
        fetchedAt: this.now(),
        data: JSON.stringify(pull),
      });
  }

  upsertIssueComment(repoId: number, comment: CommentPayload): void {
    this.db
      .prepare(
        `INSERT INTO issue_comments (repo_id, id, issue_number, updated_at, fetched_at, data)
         VALUES (@repoId, @id, @issueNumber, @updatedAt, @fetchedAt, @data)
         ON CONFLICT(repo_id, id) DO UPDATE SET
           issue_number = excluded.issue_number,
           updated_at = excluded.updated_at,
           fetched_at = excluded.fetched_at,
           data = excluded.data
         WHERE excluded.updated_at IS NULL
            OR issue_comments.updated_at IS NULL
            OR excluded.updated_at >= issue_comments.updated_at`,
      )
      .run({
        repoId,
        id: comment.id,
        issueNumber: numberFromUrl(comment.issue_url),
        updatedAt: comment.updated_at ?? null,
        fetchedAt: this.now(),
        data: JSON.stringify(comment),
      });
  }

  upsertReviewComment(repoId: number, comment: CommentPayload): void {
    this.db
      .prepare(
        `INSERT INTO review_comments (repo_id, id, pull_number, updated_at, fetched_at, data)
         VALUES (@repoId, @id, @pullNumber, @updatedAt, @fetchedAt, @data)
         ON CONFLICT(repo_id, id) DO UPDATE SET
           pull_number = excluded.pull_number,
           updated_at = excluded.updated_at,
           fetched_at = excluded.fetched_at,
           data = excluded.data
         WHERE excluded.updated_at IS NULL
            OR review_comments.updated_at IS NULL
            OR excluded.updated_at >= review_comments.updated_at`,
      )
      .run({
        repoId,
        id: comment.id,
        pullNumber: numberFromUrl(comment.pull_request_url),
        updatedAt: comment.updated_at ?? null,
        fetchedAt: this.now(),
        data: JSON.stringify(comment),
      });
  }

  upsertReview(repoId: number, pullNumber: number, review: GitHubEntity): void {
    this.db
      .prepare(
        `INSERT INTO reviews (repo_id, id, pull_number, fetched_at, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo_id, id) DO UPDATE SET
           pull_number = excluded.pull_number,
           fetched_at = excluded.fetched_at,
           data = excluded.data`,
      )
      .run(repoId, review.id, pullNumber, this.now(), JSON.stringify(review));
  }

  upsertIssueEvent(repoId: number, issueNumber: number, event: GitHubEntity): void {
    // Timeline entries do not always carry an id (e.g. cross-referenced
    // events); fall back to a stable content hash so re-fetching merges.
    const key =
      event.node_id ??
      (event.id !== undefined ? String(event.id) : contentHash(event));
    this.db
      .prepare(
        `INSERT INTO issue_events (repo_id, key, issue_number, event, created_at, fetched_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_id, key) DO UPDATE SET
           issue_number = excluded.issue_number,
           event = excluded.event,
           created_at = excluded.created_at,
           fetched_at = excluded.fetched_at,
           data = excluded.data`,
      )
      .run(
        repoId,
        String(key),
        issueNumber,
        (event.event as string) ?? null,
        (event.created_at as string) ?? null,
        this.now(),
        JSON.stringify(event),
      );
  }

  upsertLabel(repoId: number, label: GitHubEntity & { name?: string }): void {
    this.db
      .prepare(
        `INSERT INTO labels (repo_id, name, fetched_at, data) VALUES (?, ?, ?, ?)
         ON CONFLICT(repo_id, name) DO UPDATE SET
           fetched_at = excluded.fetched_at, data = excluded.data`,
      )
      .run(repoId, label.name, this.now(), JSON.stringify(label));
  }

  upsertTag(repoId: number, tag: GitHubEntity & { name?: string }): void {
    this.db
      .prepare(
        `INSERT INTO tags (repo_id, name, fetched_at, data) VALUES (?, ?, ?, ?)
         ON CONFLICT(repo_id, name) DO UPDATE SET
           fetched_at = excluded.fetched_at, data = excluded.data`,
      )
      .run(repoId, tag.name, this.now(), JSON.stringify(tag));
  }

  upsertWorkflow(repoId: number, workflow: GitHubEntity & { name?: string }): void {
    this.db
      .prepare(
        `INSERT INTO workflows (repo_id, id, name, fetched_at, data) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo_id, id) DO UPDATE SET
           name = excluded.name, fetched_at = excluded.fetched_at, data = excluded.data`,
      )
      .run(repoId, workflow.id, workflow.name ?? null, this.now(), JSON.stringify(workflow));
  }

  upsertWorkflowRun(repoId: number, run: WorkflowRunPayload): void {
    this.db
      .prepare(
        `INSERT INTO workflow_runs (repo_id, id, workflow_id, status, conclusion, updated_at, fetched_at, data)
         VALUES (@repoId, @id, @workflowId, @status, @conclusion, @updatedAt, @fetchedAt, @data)
         ON CONFLICT(repo_id, id) DO UPDATE SET
           workflow_id = excluded.workflow_id,
           status = excluded.status,
           conclusion = excluded.conclusion,
           updated_at = excluded.updated_at,
           fetched_at = excluded.fetched_at,
           data = excluded.data
         WHERE excluded.updated_at IS NULL
            OR workflow_runs.updated_at IS NULL
            OR excluded.updated_at >= workflow_runs.updated_at`,
      )
      .run({
        repoId,
        id: run.id,
        workflowId: run.workflow_id ?? null,
        status: run.status ?? null,
        conclusion: run.conclusion ?? null,
        updatedAt: run.updated_at ?? null,
        fetchedAt: this.now(),
        data: JSON.stringify(run),
      });
  }

  upsertWorkflowJob(repoId: number, job: WorkflowJobPayload): void {
    this.db
      .prepare(
        `INSERT INTO workflow_jobs (repo_id, id, run_id, status, conclusion, fetched_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repo_id, id) DO UPDATE SET
           run_id = excluded.run_id,
           status = excluded.status,
           conclusion = excluded.conclusion,
           fetched_at = excluded.fetched_at,
           data = excluded.data`,
      )
      .run(
        repoId,
        job.id,
        job.run_id ?? null,
        job.status ?? null,
        job.conclusion ?? null,
        this.now(),
        JSON.stringify(job),
      );
  }

  upsertJobLog(repoId: number, jobId: number, log: string | null): void {
    this.db
      .prepare(
        `INSERT INTO job_logs (repo_id, job_id, fetched_at, log) VALUES (?, ?, ?, ?)
         ON CONFLICT(repo_id, job_id) DO UPDATE SET
           fetched_at = excluded.fetched_at,
           log = COALESCE(excluded.log, job_logs.log)`,
      )
      .run(repoId, jobId, this.now(), log);
  }

  // ------------------------------------------------- layer 1 queries

  getIssue(repoId: number, number: number): IssuePayload | undefined {
    const row = this.db
      .prepare("SELECT data FROM issues WHERE repo_id = ? AND number = ?")
      .get(repoId, number) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as IssuePayload) : undefined;
  }

  hasIssue(repoId: number, number: number, kind?: "issue" | "pull"): boolean {
    const row = this.db
      .prepare("SELECT is_pull FROM issues WHERE repo_id = ? AND number = ?")
      .get(repoId, number) as { is_pull: number } | undefined;
    if (!row) return false;
    if (kind === "issue") return row.is_pull === 0;
    if (kind === "pull") return row.is_pull === 1;
    return true;
  }

  isPull(repoId: number, number: number): boolean | undefined {
    const row = this.db
      .prepare("SELECT is_pull FROM issues WHERE repo_id = ? AND number = ?")
      .get(repoId, number) as { is_pull: number } | undefined;
    return row === undefined ? undefined : row.is_pull === 1;
  }

  countRows(table: string, repoId: number): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE repo_id = ?`)
      .get(repoId) as { c: number };
    return row.c;
  }

  /** Iterate raw text-bearing rows for analyzers. */
  *iterateTextSources(repoId: number): Generator<{
    sourceType: "issue" | "pull" | "issue_comment" | "review" | "review_comment";
    sourceKey: string;
    issueNumber: number | null;
    text: string;
  }> {
    const issueRows = this.db
      .prepare("SELECT number, is_pull, data FROM issues WHERE repo_id = ?")
      .iterate(repoId) as IterableIterator<{ number: number; is_pull: number; data: string }>;
    for (const row of issueRows) {
      const issue = JSON.parse(row.data) as IssuePayload;
      const text = `${issue.title ?? ""}\n${issue.body ?? ""}`.trim();
      if (text) {
        yield {
          sourceType: row.is_pull ? "pull" : "issue",
          sourceKey: String(row.number),
          issueNumber: row.number,
          text,
        };
      }
    }
    const commentTables = [
      { table: "issue_comments", type: "issue_comment" as const, numberCol: "issue_number" },
      { table: "review_comments", type: "review_comment" as const, numberCol: "pull_number" },
      { table: "reviews", type: "review" as const, numberCol: "pull_number" },
    ];
    for (const { table, type, numberCol } of commentTables) {
      const rows = this.db
        .prepare(`SELECT id, ${numberCol} AS num, data FROM ${table} WHERE repo_id = ?`)
        .iterate(repoId) as IterableIterator<{ id: number; num: number | null; data: string }>;
      for (const row of rows) {
        const payload = JSON.parse(row.data) as { body?: string | null };
        const text = (payload.body ?? "").trim();
        if (text) {
          yield {
            sourceType: type,
            sourceKey: String(row.id),
            issueNumber: row.num,
            text,
          };
        }
      }
    }
  }

  // -------------------------------------------------- sync job queue

  createJob(repoId: number, kinds: SyncKind[]): SyncJobRow {
    const startedAt = this.now();
    const info = this.db
      .prepare(
        "INSERT INTO sync_jobs (repo_id, kinds, status, started_at) VALUES (?, ?, 'running', ?)",
      )
      .run(repoId, JSON.stringify(kinds), startedAt);
    return {
      id: Number(info.lastInsertRowid),
      repo_id: repoId,
      kinds,
      status: "running",
      started_at: startedAt,
      finished_at: null,
      error: null,
    };
  }

  getJob(jobId: number): SyncJobRow | undefined {
    const row = this.db.prepare("SELECT * FROM sync_jobs WHERE id = ?").get(jobId) as
      | (Omit<SyncJobRow, "kinds"> & { kinds: string })
      | undefined;
    return row ? { ...row, kinds: JSON.parse(row.kinds) as SyncKind[] } : undefined;
  }

  /** The most recent unfinished job for a repo, if any — the resume target. */
  findResumableJob(repoId: number): SyncJobRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM sync_jobs
         WHERE repo_id = ? AND status IN ('running', 'failed')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(repoId) as (Omit<SyncJobRow, "kinds"> & { kinds: string }) | undefined;
    return row ? { ...row, kinds: JSON.parse(row.kinds) as SyncKind[] } : undefined;
  }

  listJobs(repoId?: number): Array<SyncJobRow & { pending: number; done: number; failed: number }> {
    const rows = this.db
      .prepare(
        `SELECT j.*,
           SUM(CASE WHEN t.status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) AS done,
           SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM sync_jobs j LEFT JOIN sync_tasks t ON t.job_id = j.id
         WHERE (@repoId IS NULL OR j.repo_id = @repoId)
         GROUP BY j.id ORDER BY j.id DESC`,
      )
      .all({ repoId: repoId ?? null }) as Array<
      Omit<SyncJobRow, "kinds"> & { kinds: string; pending: number; done: number; failed: number }
    >;
    return rows.map((row) => ({
      ...row,
      kinds: JSON.parse(row.kinds) as SyncKind[],
      pending: row.pending ?? 0,
      done: row.done ?? 0,
      failed: row.failed ?? 0,
    }));
  }

  setJobStatus(jobId: number, status: JobStatus, error?: string): void {
    this.db
      .prepare(
        `UPDATE sync_jobs SET status = ?, error = ?,
           finished_at = CASE WHEN ? IN ('completed','failed','cancelled') THEN ? ELSE finished_at END
         WHERE id = ?`,
      )
      .run(status, error ?? null, status, this.now(), jobId);
  }

  /**
   * Enqueue a task; returns true when the task is new. Re-planning a
   * resumed job re-inserts the same (kind, params) pairs, which the unique
   * key turns into no-ops — completed work is never repeated.
   */
  enqueueTask(jobId: number, kind: string, params: Record<string, unknown>): boolean {
    const info = this.db
      .prepare(
        "INSERT OR IGNORE INTO sync_tasks (job_id, kind, params) VALUES (?, ?, ?)",
      )
      .run(jobId, kind, canonicalJson(params));
    return info.changes > 0;
  }

  /** Reset previously failed tasks so a resumed job retries them. */
  resetFailedTasks(jobId: number): number {
    return this.db
      .prepare(
        "UPDATE sync_tasks SET status = 'pending', error = NULL WHERE job_id = ? AND status = 'failed'",
      )
      .run(jobId).changes;
  }

  claimPendingTasks(jobId: number, limit: number, excludeIds: number[]): SyncTaskRow[] {
    const exclusion = excludeIds.length
      ? `AND id NOT IN (${excludeIds.map(() => "?").join(",")})`
      : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM sync_tasks WHERE job_id = ? AND status = 'pending' ${exclusion}
         ORDER BY id LIMIT ?`,
      )
      .all(jobId, ...excludeIds, limit) as Array<
      Omit<SyncTaskRow, "params" | "status"> & { params: string; status: TaskStatus }
    >;
    return rows.map((row) => ({
      ...row,
      params: JSON.parse(row.params) as Record<string, unknown>,
    }));
  }

  markTask(taskId: number, status: TaskStatus, error?: string): void {
    this.db
      .prepare(
        "UPDATE sync_tasks SET status = ?, attempts = attempts + 1, error = ? WHERE id = ?",
      )
      .run(status, error ?? null, taskId);
  }

  taskCounts(jobId: number): { total: number; done: number; failed: number; pending: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending
         FROM sync_tasks WHERE job_id = ?`,
      )
      .get(jobId) as { total: number; done: number | null; failed: number | null; pending: number | null };
    return {
      total: row.total,
      done: row.done ?? 0,
      failed: row.failed ?? 0,
      pending: row.pending ?? 0,
    };
  }

  // ---------------------------------------------- incremental watermarks

  getLastSyncedAt(repoId: number, kind: SyncKind): string | undefined {
    const row = this.db
      .prepare("SELECT last_synced_at FROM sync_state WHERE repo_id = ? AND kind = ?")
      .get(repoId, kind) as { last_synced_at: string } | undefined;
    return row?.last_synced_at;
  }

  setLastSyncedAt(repoId: number, kind: SyncKind, timestamp: string): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (repo_id, kind, last_synced_at) VALUES (?, ?, ?)
         ON CONFLICT(repo_id, kind) DO UPDATE SET last_synced_at = excluded.last_synced_at`,
      )
      .run(repoId, kind, timestamp);
  }

  // ------------------------------------------------- layer 2 support

  getAnalyzerVersion(name: string): number | undefined {
    const row = this.db
      .prepare("SELECT version FROM analyzer_state WHERE name = ?")
      .get(name) as { version: number } | undefined;
    return row?.version;
  }

  setAnalyzerVersion(name: string, version: number): void {
    this.db
      .prepare(
        `INSERT INTO analyzer_state (name, version, last_run_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           version = excluded.version, last_run_at = excluded.last_run_at`,
      )
      .run(name, version, this.now());
  }

  deleteRefsByAnalyzer(analyzer: string, repoId?: number): number {
    if (repoId !== undefined) {
      return this.db
        .prepare("DELETE FROM refs WHERE analyzer = ? AND repo_id = ?")
        .run(analyzer, repoId).changes;
    }
    return this.db.prepare("DELETE FROM refs WHERE analyzer = ?").run(analyzer).changes;
  }

  insertRef(ref: {
    analyzer: string;
    repoId: number;
    sourceType: string;
    sourceKey: string;
    sourceIssueNumber: number | null;
    targetOwner: string;
    targetRepo: string;
    targetNumber: number;
    targetKind: string | null;
    refKind: string;
    context: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO refs (analyzer, repo_id, source_type, source_key, source_issue_number,
           target_owner, target_repo, target_number, target_kind, ref_kind, context)
         VALUES (@analyzer, @repoId, @sourceType, @sourceKey, @sourceIssueNumber,
           @targetOwner, @targetRepo, @targetNumber, @targetKind, @refKind, @context)`,
      )
      .run(ref);
  }

  countRefs(repoId: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM refs WHERE repo_id = ?")
      .get(repoId) as { c: number };
    return row.c;
  }
}

/** Stable JSON encoding (sorted keys) so task params act as a unique key. */
export function canonicalJson(value: Record<string, unknown>): string {
  return JSON.stringify(value, Object.keys(value).sort());
}

function contentHash(value: unknown): string {
  return createHash("sha1").update(JSON.stringify(value)).digest("hex");
}

function numberFromUrl(url: string | undefined): number | null {
  if (!url) return null;
  const match = url.match(/\/(\d+)$/);
  return match?.[1] ? Number(match[1]) : null;
}
