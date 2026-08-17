import type { Store } from "../db/store.js";
import type { RepoRow } from "../types.js";

/**
 * Layer 2: analyzers derive data from the raw cached layer.
 *
 * Analyzers are versioned. Derived output is always dropped and recreated
 * from the raw data when an analyzer runs, so when the analyzer's code
 * evolves (bump `version`), the next `analyze` run rebuilds its output
 * consistently — the raw layer is the durable source of truth, the derived
 * layer is disposable and reproducible.
 */
export interface Analyzer {
  name: string;
  version: number;
  description: string;
  /** Drop this analyzer's derived rows for the repo. */
  clear(store: Store, repo: RepoRow): void;
  /** Recreate derived rows from the raw layer. Returns row count produced. */
  run(store: Store, repo: RepoRow): { produced: number };
}

export interface AnalyzeResult {
  analyzer: string;
  version: number;
  previousVersion: number | undefined;
  produced: number;
}

export function runAnalyzers(
  store: Store,
  repo: RepoRow,
  analyzers: Analyzer[],
  options: { log?: (message: string) => void } = {},
): AnalyzeResult[] {
  const log = options.log ?? (() => {});
  const results: AnalyzeResult[] = [];
  for (const analyzer of analyzers) {
    const previousVersion = store.getAnalyzerVersion(analyzer.name);
    if (previousVersion !== undefined && previousVersion !== analyzer.version) {
      log(
        `${analyzer.name}: code changed (v${previousVersion} -> v${analyzer.version}), rebuilding output`,
      );
    }
    const result = store.db.transaction(() => {
      analyzer.clear(store, repo);
      const { produced } = analyzer.run(store, repo);
      store.setAnalyzerVersion(analyzer.name, analyzer.version);
      return produced;
    })();
    log(`${analyzer.name} v${analyzer.version}: ${result} row(s)`);
    results.push({
      analyzer: analyzer.name,
      version: analyzer.version,
      previousVersion,
      produced: result,
    });
  }
  return results;
}
