/**
 * Shared types for the sync engine and the storage layer.
 *
 * Raw GitHub payloads are stored as JSON. The interfaces below only name
 * the handful of fields the sync/analysis code actually relies on;
 * everything else is carried along untouched inside the JSON blob.
 */

export interface GitHubEntity {
  id?: number;
  node_id?: string;
  [key: string]: unknown;
}

export interface IssuePayload extends GitHubEntity {
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  updated_at?: string;
  pull_request?: unknown;
  user?: { login?: string } | null;
}

export interface CommentPayload extends GitHubEntity {
  id: number;
  body?: string | null;
  updated_at?: string;
  issue_url?: string;
  pull_request_url?: string;
  user?: { login?: string } | null;
}

export interface WorkflowRunPayload extends GitHubEntity {
  id: number;
  workflow_id?: number;
  status?: string;
  conclusion?: string | null;
  updated_at?: string;
}

export interface WorkflowJobPayload extends GitHubEntity {
  id: number;
  run_id?: number;
  status?: string;
  conclusion?: string | null;
  steps?: unknown[];
  completed_at?: string | null;
}

/** Which top-level resource groups a sync job covers. */
export type SyncKind = "issues" | "pulls" | "workflows" | "labels" | "tags";

export const ALL_SYNC_KINDS: SyncKind[] = [
  "issues",
  "pulls",
  "workflows",
  "labels",
  "tags",
];

export type JobStatus = "running" | "completed" | "failed" | "cancelled";
export type TaskStatus = "pending" | "done" | "failed";

export interface SyncJobRow {
  id: number;
  repo_id: number;
  kinds: SyncKind[];
  status: JobStatus;
  /** ISO timestamp used as the incremental watermark for the *next* job. */
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface SyncTaskRow {
  id: number;
  job_id: number;
  kind: string;
  params: Record<string, unknown>;
  status: TaskStatus;
  attempts: number;
  error: string | null;
}

export interface RepoRow {
  id: number;
  owner: string;
  name: string;
}

export interface ProgressSnapshot {
  total: number;
  done: number;
  failed: number;
  /** true while enumeration tasks may still add to `total`. */
  estimating: boolean;
  apiCallsUsed: number;
  rateLimitRemaining: number | null;
  etaSeconds: number | null;
}
