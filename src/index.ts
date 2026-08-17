/**
 * github-sync public API.
 *
 * Programmatic usage:
 *
 * ```ts
 * import { openDatabase, Store, GitHubClient, SyncEngine } from "github-sync";
 *
 * const db = openDatabase("./github-sync.db");
 * const store = new Store(db);
 * const client = new GitHubClient({ token: process.env.GITHUB_TOKEN });
 * const engine = new SyncEngine(client, store, { concurrency: 8 });
 *
 * const repo = store.getOrCreateRepo("owner", "name");
 * const job = engine.startOrResumeSync(repo, ["issues", "pulls"]);
 * await engine.runJob(job.id);
 * ```
 */

export { openDatabase, type Database } from "./db/database.js";
export { Store, canonicalJson } from "./db/store.js";
export { GitHubClient, GitHubHttpError, parseLinkHeader, type GitHubClientOptions } from "./github/client.js";
export { SyncEngine, type SyncEngineOptions, type SyncRunResult } from "./sync/engine.js";
export { executeTask, type TaskContext, type TaskKind, type ListTarget } from "./sync/tasks.js";
export {
  runAnalyzers,
  BUILTIN_ANALYZERS,
  referencesAnalyzer,
  extractReferences,
  type Analyzer,
  type AnalyzeResult,
  type ReferenceMatch,
} from "./analysis/index.js";
export { ProgressRenderer, formatProgress, formatDuration } from "./progress.js";
export * from "./types.js";
