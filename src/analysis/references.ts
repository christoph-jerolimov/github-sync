import type { Store } from "../db/store.js";
import type { RepoRow } from "../types.js";
import type { Analyzer } from "./analyzer.js";

/**
 * Cross-reference analyzer: scans issue/PR titles, bodies, comments and
 * reviews in the raw layer for references to other issues/PRs and turns
 * them into link rows in `refs` — e.g. a PR comment saying "fixes #123"
 * produces a `closes` link from that comment to issue 123.
 */

export interface ReferenceMatch {
  owner: string;
  repo: string;
  number: number;
  refKind: "mention" | "closes" | "url";
  context: string;
}

const CLOSING_KEYWORDS =
  /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)$/i;

// #123 or owner/repo#123 — the char before must not be part of a word or
// a URL fragment so commit hashes / anchors don't false-positive.
const SHORT_REF = /(?:([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+))?#(\d+)\b/g;
const URL_REF =
  /https?:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)/g;

export function extractReferences(
  text: string,
  defaultOwner: string,
  defaultRepo: string,
): ReferenceMatch[] {
  const matches: ReferenceMatch[] = [];
  const seen = new Set<string>();

  const push = (
    owner: string,
    repo: string,
    number: number,
    refKind: ReferenceMatch["refKind"],
    index: number,
    length: number,
  ) => {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}:${refKind}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({
      owner,
      repo,
      number,
      refKind,
      context: snippet(text, index, length),
    });
  };

  for (const match of text.matchAll(URL_REF)) {
    const [full, owner, repo, num] = match;
    push(owner!, repo!, Number(num), "url", match.index, full.length);
  }

  for (const match of text.matchAll(SHORT_REF)) {
    const [full, owner, repo, num] = match;
    const index = match.index;
    // Ignore matches embedded in a larger token or URL (query strings,
    // anchors, domains, paths) — the char before the match must be a boundary.
    const before = index > 0 ? text[index - 1]! : " ";
    if (/[\w/&#=?.:-]/.test(before)) continue;
    const isCloses = CLOSING_KEYWORDS.test(text.slice(Math.max(0, index - 12), index).trim());
    push(
      owner ?? defaultOwner,
      repo ?? defaultRepo,
      Number(num),
      isCloses ? "closes" : "mention",
      index,
      full.length,
    );
  }

  return matches;
}

function snippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + length + 40);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${
    end < text.length ? "…" : ""
  }`;
}

export const referencesAnalyzer: Analyzer = {
  name: "issue-references",
  // Bump this when the extraction logic changes — the next `analyze` run
  // then reports the version change and rebuilds all links from raw data.
  version: 1,
  description:
    "Extracts issue/PR cross-references (#123, owner/repo#123, GitHub URLs, closing keywords) from bodies, comments and reviews into the refs table.",

  clear(store: Store, repo: RepoRow): void {
    store.deleteRefsByAnalyzer(this.name, repo.id);
  },

  run(store: Store, repo: RepoRow): { produced: number } {
    let produced = 0;
    // Matches are buffered until the read cursor is exhausted — SQLite (via
    // better-sqlite3) rejects mutations while an iterator is open.
    const buffered: Array<{
      source: { sourceType: string; sourceKey: string; issueNumber: number | null };
      match: ReferenceMatch;
    }> = [];
    for (const source of store.iterateTextSources(repo.id)) {
      for (const match of extractReferences(source.text, repo.owner, repo.name)) {
        // Self-references (an issue mentioning itself, usually via its own
        // title showing up in a quote) carry no signal.
        if (
          match.owner === repo.owner &&
          match.repo === repo.name &&
          source.issueNumber !== null &&
          match.number === source.issueNumber
        ) {
          continue;
        }
        buffered.push({ source, match });
      }
    }
    for (const { source, match } of buffered) {
      // Resolve issue-vs-pull when the target is cached locally.
      let targetKind: string | null = null;
      const targetRepo = store.findRepo(match.owner, match.repo);
      if (targetRepo) {
        const isPull = store.isPull(targetRepo.id, match.number);
        if (isPull !== undefined) targetKind = isPull ? "pull" : "issue";
      }
      store.insertRef({
        analyzer: this.name,
        repoId: repo.id,
        sourceType: source.sourceType,
        sourceKey: source.sourceKey,
        sourceIssueNumber: source.issueNumber,
        targetOwner: match.owner,
        targetRepo: match.repo,
        targetNumber: match.number,
        targetKind,
        refKind: match.refKind,
        context: match.context,
      });
      produced += 1;
    }
    return { produced };
  },
};
