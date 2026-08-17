#!/usr/bin/env node
import { Command } from "commander";
import { openDatabase } from "./db/database.js";
import { Store } from "./db/store.js";
import { GitHubClient } from "./github/client.js";
import { SyncEngine } from "./sync/engine.js";
import type { TaskKind } from "./sync/tasks.js";
import { BUILTIN_ANALYZERS, runAnalyzers } from "./analysis/index.js";
import { ProgressRenderer, formatDuration } from "./progress.js";
import { ALL_SYNC_KINDS, type SyncKind, type ProgressSnapshot, type RepoRow } from "./types.js";

interface GlobalOptions {
  db: string;
  token?: string;
  concurrency: string;
}

const program = new Command();

program
  .name("github-sync")
  .description(
    "Sync GitHub issues, pull requests and workflows (comments, status changes, labels, tags, steps, logs) into a local SQLite copy, and run analytics on top of the raw data.",
  )
  .option("--db <path>", "SQLite database file", "./github-sync.db")
  .option("--token <token>", "GitHub token (defaults to $GITHUB_TOKEN / $GH_TOKEN)")
  .option("--concurrency <n>", "parallel API requests", "8")
  .version("0.1.0");

function parseRepoArg(value: string): { owner: string; name: string } {
  const match = value.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (!match) {
    program.error(`Invalid repository "${value}" — expected the form owner/repo`);
  }
  return { owner: match![1]!, name: match![2]! };
}

function setup(cmd: Command): {
  store: Store;
  client: GitHubClient;
  makeEngine: (onProgress?: (s: ProgressSnapshot) => void) => SyncEngine;
} {
  const opts = cmd.optsWithGlobals<GlobalOptions>();
  const store = new Store(openDatabase(opts.db));
  const client = new GitHubClient({
    token: opts.token,
    concurrency: Number(opts.concurrency),
  });
  const makeEngine = (onProgress?: (s: ProgressSnapshot) => void) =>
    new SyncEngine(client, store, {
      concurrency: Number(opts.concurrency),
      onProgress,
      log: (message) => console.log(message),
    });
  return { store, client, makeEngine };
}

/** Run a job with progress rendering and Ctrl-C -> resumable cancellation. */
async function runWithProgress(
  makeEngine: (onProgress?: (s: ProgressSnapshot) => void) => SyncEngine,
  start: (engine: SyncEngine) => number,
): Promise<void> {
  const renderer = new ProgressRenderer();
  let last: ProgressSnapshot | undefined;
  const engine = makeEngine((snapshot) => {
    last = snapshot;
    renderer.update(snapshot);
  });

  const jobId = start(engine);

  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    engine.cancel();
    console.error("\nStopping after in-flight requests… (Ctrl-C again to force quit)");
  };
  process.on("SIGINT", onSigint);

  try {
    const result = await engine.runJob(jobId);
    renderer.done(last);
    if (result.status === "completed") {
      console.log(`Job #${jobId} completed: ${result.done} tasks, ${result.apiCallsUsed} API calls.`);
    } else if (result.status === "cancelled") {
      console.log(
        `Job #${jobId} paused with ${result.done} tasks done. Run the same command (or \`resume\`) to continue.`,
      );
    } else {
      console.error(
        `Job #${jobId} finished with ${result.failed} failed task(s). Re-run to retry the failed tasks.`,
      );
      process.exitCode = 1;
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

function parseKinds(value: string): SyncKind[] {
  const kinds = value.split(",").map((k) => k.trim()) as SyncKind[];
  for (const kind of kinds) {
    if (!ALL_SYNC_KINDS.includes(kind)) {
      program.error(`Unknown kind "${kind}" — valid kinds: ${ALL_SYNC_KINDS.join(", ")}`);
    }
  }
  return kinds;
}

// -------------------------------------------------------------------- sync

program
  .command("sync")
  .description(
    "Sync a repository into the local database. Resumes an unfinished job if one exists; otherwise incremental since the last completed sync.",
  )
  .argument("<owner/repo>", "repository to sync")
  .option("--kinds <kinds>", `comma-separated: ${ALL_SYNC_KINDS.join(",")}`, ALL_SYNC_KINDS.join(","))
  .option("--full", "ignore incremental watermarks and re-fetch everything", false)
  .option("--restart", "abandon any unfinished job and start a fresh one", false)
  .action(async (repoArg: string, opts: { kinds: string; full: boolean; restart: boolean }, cmd: Command) => {
    const { owner, name } = parseRepoArg(repoArg);
    const { store, makeEngine } = setup(cmd);
    const repo = store.getOrCreateRepo(owner, name);
    if (opts.restart) {
      const resumable = store.findResumableJob(repo.id);
      if (resumable) store.setJobStatus(resumable.id, "cancelled", "restarted by user");
    }
    await runWithProgress(makeEngine, (engine) => {
      const job = engine.startOrResumeSync(repo, parseKinds(opts.kinds), {
        restart: opts.restart,
        full: opts.full,
      });
      return job.id;
    });
  });

program
  .command("resume")
  .description("Resume the newest unfinished sync job (of a repo, or by job id).")
  .argument("[owner/repo]", "repository whose unfinished job to resume")
  .option("--job <id>", "resume a specific job id")
  .action(async (repoArg: string | undefined, opts: { job?: string }, cmd: Command) => {
    const { store, makeEngine } = setup(cmd);
    let jobId: number | undefined;
    if (opts.job) {
      jobId = Number(opts.job);
      if (!store.getJob(jobId)) program.error(`No such job: #${jobId}`);
      store.setJobStatus(jobId, "running");
    } else if (repoArg) {
      const { owner, name } = parseRepoArg(repoArg);
      const repo = store.findRepo(owner, name);
      const job = repo && store.findResumableJob(repo.id);
      if (!job) program.error(`No unfinished sync job for ${repoArg}`);
      jobId = job!.id;
      store.setJobStatus(jobId, "running");
    } else {
      program.error("Pass either owner/repo or --job <id>");
    }
    await runWithProgress(makeEngine, () => jobId!);
  });

// ------------------------------------------------------------------ update

const update = program
  .command("update")
  .description("Update individual items without a full sync.");

function requireRepo(store: Store, repoArg: string): RepoRow {
  const { owner, name } = parseRepoArg(repoArg);
  return store.getOrCreateRepo(owner, name);
}

async function runUpdate(
  cmd: Command,
  repoArg: string,
  seeds: Array<{ kind: TaskKind; params: Record<string, unknown> }>,
): Promise<void> {
  const { store, makeEngine } = setup(cmd);
  const repo = requireRepo(store, repoArg);
  await runWithProgress(makeEngine, (engine) => engine.createUpdateJob(repo, seeds).id);
}

update
  .command("issue")
  .description("Re-fetch a single issue with its comments and timeline events.")
  .argument("<owner/repo>")
  .argument("<numbers...>", "issue number(s)")
  .action(async (repoArg: string, numbers: string[], _opts: unknown, cmd: Command) => {
    await runUpdate(
      cmd,
      repoArg,
      numbers.map((n) => ({ kind: "issue-detail" as const, params: { number: Number(n) } })),
    );
  });

update
  .command("pull")
  .description("Re-fetch a single pull request with comments, reviews and timeline.")
  .argument("<owner/repo>")
  .argument("<numbers...>", "PR number(s)")
  .action(async (repoArg: string, numbers: string[], _opts: unknown, cmd: Command) => {
    // issue-detail detects the PR and also fetches PR payload, reviews and
    // inline review comments.
    await runUpdate(
      cmd,
      repoArg,
      numbers.map((n) => ({ kind: "issue-detail" as const, params: { number: Number(n) } })),
    );
  });

update
  .command("run")
  .description("Re-fetch a single workflow run with its jobs, steps and logs.")
  .argument("<owner/repo>")
  .argument("<run-ids...>", "workflow run id(s)")
  .action(async (repoArg: string, runIds: string[], _opts: unknown, cmd: Command) => {
    await runUpdate(
      cmd,
      repoArg,
      runIds.map((id) => ({ kind: "run-detail" as const, params: { runId: Number(id) } })),
    );
  });

update
  .command("workflow")
  .description("Re-fetch a workflow and all of its runs (jobs, steps, logs).")
  .argument("<owner/repo>")
  .argument("<workflow-ids...>", "workflow id(s)")
  .action(async (repoArg: string, workflowIds: string[], _opts: unknown, cmd: Command) => {
    await runUpdate(
      cmd,
      repoArg,
      workflowIds.map((id) => ({
        kind: "workflow-detail" as const,
        params: { workflowId: Number(id) },
      })),
    );
  });

// -------------------------------------------------------------------- jobs

program
  .command("jobs")
  .description("List sync jobs and their task progress.")
  .argument("[owner/repo]", "limit to one repository")
  .action((repoArg: string | undefined, _opts: unknown, cmd: Command) => {
    const { store } = setup(cmd);
    let repoId: number | undefined;
    if (repoArg) {
      const { owner, name } = parseRepoArg(repoArg);
      repoId = store.findRepo(owner, name)?.id;
      if (repoId === undefined) program.error(`Unknown repository: ${repoArg}`);
    }
    const jobs = store.listJobs(repoId);
    if (jobs.length === 0) {
      console.log("No sync jobs yet.");
      return;
    }
    for (const job of jobs) {
      const repo = store.db
        .prepare("SELECT owner, name FROM repos WHERE id = ?")
        .get(job.repo_id) as { owner: string; name: string };
      const total = job.pending + job.done + job.failed;
      console.log(
        `#${job.id}  ${repo.owner}/${repo.name}  [${job.kinds.join(",") || "update"}]  ` +
          `${job.status}  ${job.done}/${total} tasks` +
          (job.failed ? ` (${job.failed} failed)` : "") +
          `  started ${job.started_at}` +
          (job.error ? `  error: ${job.error}` : ""),
      );
    }
  });

// ------------------------------------------------------------------- stats

program
  .command("stats")
  .description("Show row counts of the local copy for a repository.")
  .argument("<owner/repo>")
  .action((repoArg: string, _opts: unknown, cmd: Command) => {
    const { store } = setup(cmd);
    const { owner, name } = parseRepoArg(repoArg);
    const repo = store.findRepo(owner, name);
    if (!repo) program.error(`Repository ${repoArg} is not in the local database yet.`);
    const tables = [
      ["issues", "issues (incl. PR shadow rows)"],
      ["pulls", "pull requests"],
      ["issue_comments", "issue/PR comments"],
      ["review_comments", "review comments"],
      ["reviews", "reviews"],
      ["issue_events", "timeline events"],
      ["labels", "labels"],
      ["tags", "tags"],
      ["workflows", "workflows"],
      ["workflow_runs", "workflow runs"],
      ["workflow_jobs", "workflow jobs"],
      ["job_logs", "job logs"],
      ["refs", "cross-references (layer 2)"],
    ] as const;
    for (const [table, label] of tables) {
      console.log(`${String(store.countRows(table, repo!.id)).padStart(8)}  ${label}`);
    }
    for (const kind of ALL_SYNC_KINDS) {
      const at = store.getLastSyncedAt(repo!.id, kind);
      if (at) console.log(`          last full ${kind} sync: ${at}`);
    }
  });

// ----------------------------------------------------------------- analyze

program
  .command("analyze")
  .description(
    "Run layer-2 analyzers over the raw cached data (drops and recreates derived rows, e.g. issue cross-reference links).",
  )
  .argument("<owner/repo>")
  .option("--analyzer <name>", "run a single analyzer by name")
  .action((repoArg: string, opts: { analyzer?: string }, cmd: Command) => {
    const { store } = setup(cmd);
    const { owner, name } = parseRepoArg(repoArg);
    const repo = store.findRepo(owner, name);
    if (!repo) program.error(`Repository ${repoArg} is not synced yet — run \`sync\` first.`);
    let analyzers = BUILTIN_ANALYZERS;
    if (opts.analyzer) {
      analyzers = analyzers.filter((a) => a.name === opts.analyzer);
      if (analyzers.length === 0) {
        program.error(
          `Unknown analyzer "${opts.analyzer}". Available: ${BUILTIN_ANALYZERS.map((a) => a.name).join(", ")}`,
        );
      }
    }
    const started = Date.now();
    runAnalyzers(store, repo!, analyzers, { log: (message) => console.log(message) });
    console.log(`Analysis finished in ${formatDuration(Math.round((Date.now() - started) / 1000))}.`);
  });

program
  .command("analyzers")
  .description("List available layer-2 analyzers and their versions.")
  .action((_opts: unknown, cmd: Command) => {
    const { store } = setup(cmd);
    for (const analyzer of BUILTIN_ANALYZERS) {
      const stored = store.getAnalyzerVersion(analyzer.name);
      const state =
        stored === undefined
          ? "never run"
          : stored === analyzer.version
            ? `up to date (v${stored})`
            : `stale output from v${stored} — run \`analyze\` to rebuild`;
      console.log(`${analyzer.name} v${analyzer.version} — ${state}`);
      console.log(`    ${analyzer.description}`);
    }
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
