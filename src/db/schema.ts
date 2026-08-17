/**
 * SQLite schema, applied through simple sequential migrations.
 *
 * Layer 1 tables hold the raw GitHub payloads as JSON (`data` column) next
 * to a few extracted key/merge columns. Layer 2 tables (`refs`,
 * `analyzer_state`) hold derived analytics that can be dropped and rebuilt
 * from layer 1 at any time.
 */

export const MIGRATIONS: string[] = [
  // -- v1: full schema ------------------------------------------------------
  `
  CREATE TABLE repos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    UNIQUE(owner, name)
  );

  -- =========================== layer 1: raw cache ==========================

  CREATE TABLE issues (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    number INTEGER NOT NULL,
    state TEXT,
    is_pull INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, number)
  );

  -- The pull-specific payload (merge state, diff stats, head/base, ...).
  -- Every PR also has a row in issues (GitHub models PRs as issues).
  CREATE TABLE pulls (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    number INTEGER NOT NULL,
    state TEXT,
    updated_at TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, number)
  );

  -- Comments on issues and on the PR conversation tab.
  CREATE TABLE issue_comments (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    id INTEGER NOT NULL,
    issue_number INTEGER,
    updated_at TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, id)
  );
  CREATE INDEX idx_issue_comments_issue ON issue_comments(repo_id, issue_number);

  -- Inline review comments on PR diffs.
  CREATE TABLE review_comments (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    id INTEGER NOT NULL,
    pull_number INTEGER,
    updated_at TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, id)
  );
  CREATE INDEX idx_review_comments_pull ON review_comments(repo_id, pull_number);

  CREATE TABLE reviews (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    id INTEGER NOT NULL,
    pull_number INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, id)
  );
  CREATE INDEX idx_reviews_pull ON reviews(repo_id, pull_number);

  -- Timeline events: status changes, label add/remove, assignments,
  -- cross-references, milestones, ... Some timeline entries carry no id,
  -- so the key falls back to a content hash (see store.ts).
  CREATE TABLE issue_events (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    key TEXT NOT NULL,
    issue_number INTEGER NOT NULL,
    event TEXT,
    created_at TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, key)
  );
  CREATE INDEX idx_issue_events_issue ON issue_events(repo_id, issue_number);

  CREATE TABLE labels (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    name TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, name)
  );

  CREATE TABLE tags (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    name TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, name)
  );

  CREATE TABLE workflows (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    id INTEGER NOT NULL,
    name TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, id)
  );

  CREATE TABLE workflow_runs (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    id INTEGER NOT NULL,
    workflow_id INTEGER,
    status TEXT,
    conclusion TEXT,
    updated_at TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, id)
  );
  CREATE INDEX idx_workflow_runs_workflow ON workflow_runs(repo_id, workflow_id);

  -- Jobs include their steps in the JSON payload.
  CREATE TABLE workflow_jobs (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    id INTEGER NOT NULL,
    run_id INTEGER,
    status TEXT,
    conclusion TEXT,
    fetched_at TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (repo_id, id)
  );
  CREATE INDEX idx_workflow_jobs_run ON workflow_jobs(repo_id, run_id);

  CREATE TABLE job_logs (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    job_id INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    log TEXT,
    PRIMARY KEY (repo_id, job_id)
  );

  -- ====================== sync job / resume bookkeeping =====================

  CREATE TABLE sync_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    kinds TEXT NOT NULL,           -- JSON array of SyncKind
    status TEXT NOT NULL,          -- running | completed | failed | cancelled
    started_at TEXT NOT NULL,
    finished_at TEXT,
    error TEXT
  );

  -- The persistent work queue. Planning inserts tasks idempotently
  -- (INSERT OR IGNORE on the unique key), workers mark them done/failed.
  -- Resuming a job simply means executing the remaining pending tasks.
  CREATE TABLE sync_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL REFERENCES sync_jobs(id),
    kind TEXT NOT NULL,
    params TEXT NOT NULL,          -- canonical JSON, part of the unique key
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    UNIQUE(job_id, kind, params)
  );
  CREATE INDEX idx_sync_tasks_pending ON sync_tasks(job_id, status);

  -- Per repo+kind watermark of the last *completed* sync, used as the
  -- \`since\` filter for incremental follow-up jobs.
  CREATE TABLE sync_state (
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    kind TEXT NOT NULL,
    last_synced_at TEXT NOT NULL,
    PRIMARY KEY (repo_id, kind)
  );

  -- ========================= layer 2: derived data ==========================

  -- Versioned analyzer bookkeeping: when an analyzer's code version changes,
  -- its derived rows are dropped and recreated from the raw layer.
  CREATE TABLE analyzer_state (
    name TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    last_run_at TEXT NOT NULL
  );

  -- Cross-references between items, e.g. "PR comment mentions #123".
  CREATE TABLE refs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    analyzer TEXT NOT NULL,
    repo_id INTEGER NOT NULL REFERENCES repos(id),
    source_type TEXT NOT NULL,     -- issue | pull | issue_comment | review | review_comment
    source_key TEXT NOT NULL,      -- issue/pull number or comment/review id
    source_issue_number INTEGER,   -- issue/PR the source belongs to, if any
    target_owner TEXT NOT NULL,
    target_repo TEXT NOT NULL,
    target_number INTEGER NOT NULL,
    target_kind TEXT,              -- issue | pull, when resolvable locally
    ref_kind TEXT NOT NULL,        -- mention | closes | url
    context TEXT                   -- surrounding text snippet
  );
  CREATE INDEX idx_refs_target ON refs(target_owner, target_repo, target_number);
  CREATE INDEX idx_refs_source ON refs(repo_id, source_type, source_key);
  CREATE INDEX idx_refs_analyzer ON refs(analyzer);
  `,
];
