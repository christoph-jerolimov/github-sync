import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db/database.js";
import { Store } from "../src/db/store.js";
import { GitHubClient } from "../src/github/client.js";
import { SyncEngine } from "../src/sync/engine.js";
import { BUILTIN_ANALYZERS, runAnalyzers } from "../src/analysis/index.js";

/**
 * A small fake GitHub REST API covering everything the sync touches:
 * 3 issues (one of them a PR) across two list pages, comments, reviews,
 * timelines, one workflow with one run, one job (with steps) and its log.
 */
interface FakeState {
  /** While true, timeline requests for issue #3 return 404 (fail injection). */
  timelineFails: boolean;
}

const API = "https://api.github.com";

const issue1 = {
  id: 1, number: 1, title: "First issue", body: "intro text",
  state: "open", updated_at: "2024-01-05T00:00:00Z",
};
const issue2 = {
  id: 2, number: 2, title: "A PR", body: "Fixes #1",
  state: "open", updated_at: "2024-01-06T00:00:00Z",
  pull_request: { url: `${API}/repos/acme/app/pulls/2` },
};
const issue3 = {
  id: 3, number: 3, title: "Third issue", body: null,
  state: "closed", updated_at: "2024-01-07T00:00:00Z",
};
const pull2 = {
  id: 2, number: 2, title: "A PR", state: "open",
  updated_at: "2024-01-06T00:00:00Z", merged: false, additions: 10,
};
const comment100 = {
  id: 100, body: "See #2", updated_at: "2024-01-05T01:00:00Z",
  issue_url: `${API}/repos/acme/app/issues/1`,
};
const reviewComment200 = {
  id: 200, body: "relates to acme/app#3", updated_at: "2024-01-06T01:00:00Z",
  pull_request_url: `${API}/repos/acme/app/pulls/2`,
};
const review500 = { id: 500, body: "fixes #1", state: "APPROVED" };
const workflow10 = { id: 10, name: "CI", path: ".github/workflows/ci.yml" };
const run1000 = {
  id: 1000, workflow_id: 10, status: "completed", conclusion: "success",
  updated_at: "2024-01-08T00:00:00Z",
};
const job2000 = {
  id: 2000, run_id: 1000, status: "completed", conclusion: "success",
  steps: [{ name: "checkout", status: "completed" }, { name: "test", status: "completed" }],
};

function fakeFetch(state: FakeState): typeof fetch {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : (input as Request).url ?? String(input));
    const p = url.pathname;
    const page = Number(url.searchParams.get("page") ?? "1");
    const json = (data: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(data), { status: 200, headers });

    if (p === "/repos/acme/app/issues") {
      if (page === 1) {
        return json([issue1, issue2], {
          link: `<${API}/repos/acme/app/issues?page=2>; rel="next", <${API}/repos/acme/app/issues?page=2>; rel="last"`,
        });
      }
      return json([issue3]);
    }
    if (p === "/repos/acme/app/issues/comments") return json(page === 1 ? [comment100] : []);
    if (p === "/repos/acme/app/pulls/comments") return json(page === 1 ? [reviewComment200] : []);
    if (p === "/repos/acme/app/pulls") return json(page === 1 ? [pull2] : []);
    if (p === "/repos/acme/app/labels") return json(page === 1 ? [{ id: 1, name: "bug" }] : []);
    if (p === "/repos/acme/app/tags") return json(page === 1 ? [{ name: "v1.0.0" }] : []);
    if (p === "/repos/acme/app/actions/workflows") {
      return json({ total_count: 1, workflows: page === 1 ? [workflow10] : [] });
    }
    if (p === "/repos/acme/app/actions/runs") {
      return json({ total_count: 1, workflow_runs: page === 1 ? [run1000] : [] });
    }
    if (p === "/repos/acme/app/actions/runs/1000/jobs") {
      return json({ total_count: 1, jobs: page === 1 ? [job2000] : [] });
    }
    if (p === "/repos/acme/app/actions/jobs/2000/logs") {
      return new Response("log line 1\nlog line 2\n", { status: 200 });
    }

    let m = p.match(/^\/repos\/acme\/app\/issues\/(\d+)\/timeline$/);
    if (m) {
      const num = Number(m[1]);
      if (num === 3 && state.timelineFails) return new Response("boom", { status: 404 });
      return json(
        page === 1
          ? [{ id: 9000 + num, event: "labeled", created_at: "2024-01-04T00:00:00Z", label: { name: "bug" } }]
          : [],
      );
    }
    m = p.match(/^\/repos\/acme\/app\/issues\/(\d+)\/comments$/);
    if (m) return json(page === 1 && m[1] === "1" ? [comment100] : []);
    m = p.match(/^\/repos\/acme\/app\/issues\/(\d+)$/);
    if (m) return json([issue1, issue2, issue3].find((i) => i.number === Number(m![1])));
    if (p === "/repos/acme/app/pulls/2/reviews") return json(page === 1 ? [review500] : []);
    if (p === "/repos/acme/app/pulls/2/comments") return json(page === 1 ? [reviewComment200] : []);
    if (p === "/repos/acme/app/pulls/2") return json(pull2);

    return new Response(`no fake route for ${p}`, { status: 500 });
  };
}

function makeWorld(state: FakeState) {
  const store = new Store(openDatabase(":memory:"));
  const client = new GitHubClient({
    token: "test-token",
    fetchImpl: fakeFetch(state),
    sleepImpl: async () => {},
    maxRetries: 0,
  });
  const engine = new SyncEngine(client, store, { concurrency: 4 });
  const repo = store.getOrCreateRepo("acme", "app");
  return { store, client, engine, repo };
}

describe("SyncEngine end to end", () => {
  it("syncs a full repository into the local copy", async () => {
    const { store, engine, repo } = makeWorld({ timelineFails: false });
    const job = engine.startOrResumeSync(repo, ["issues", "pulls", "workflows", "labels", "tags"]);
    const result = await engine.runJob(job.id);

    assert.equal(result.status, "completed");
    assert.equal(store.countRows("issues", repo.id), 3);
    assert.equal(store.countRows("pulls", repo.id), 1);
    assert.equal(store.countRows("issue_comments", repo.id), 1);
    assert.equal(store.countRows("review_comments", repo.id), 1);
    assert.equal(store.countRows("reviews", repo.id), 1);
    assert.equal(store.countRows("issue_events", repo.id), 3);
    assert.equal(store.countRows("labels", repo.id), 1);
    assert.equal(store.countRows("tags", repo.id), 1);
    assert.equal(store.countRows("workflows", repo.id), 1);
    assert.equal(store.countRows("workflow_runs", repo.id), 1);
    assert.equal(store.countRows("workflow_jobs", repo.id), 1);
    assert.equal(store.countRows("job_logs", repo.id), 1);

    // Steps travel inside the job payload.
    const jobRow = store.db
      .prepare("SELECT data FROM workflow_jobs WHERE repo_id = ? AND id = 2000")
      .get(repo.id) as { data: string };
    assert.equal((JSON.parse(jobRow.data).steps as unknown[]).length, 2);

    // Completion wrote the incremental watermarks.
    assert.equal(store.getLastSyncedAt(repo.id, "issues"), job.started_at);
    assert.equal(store.getLastSyncedAt(repo.id, "workflows"), job.started_at);
  });

  it("persists failures and resumes where it stopped", async () => {
    const state: FakeState = { timelineFails: true };
    const { store, engine, repo } = makeWorld(state);
    const job = engine.startOrResumeSync(repo, ["issues"]);
    const firstRun = await engine.runJob(job.id);

    assert.equal(firstRun.status, "failed");
    assert.equal(store.taskCounts(job.id).failed, 1);
    assert.equal(store.getJob(job.id)?.status, "failed");
    // Everything except the failing timeline made it into the copy.
    assert.equal(store.countRows("issues", repo.id), 3);
    assert.equal(store.countRows("issue_events", repo.id), 2);

    // The next `sync` finds and resumes the same job...
    const resumed = engine.startOrResumeSync(repo, ["issues"]);
    assert.equal(resumed.id, job.id);

    // ...and after the API recovers, only the missing work is redone.
    state.timelineFails = false;
    const doneBefore = store.taskCounts(job.id).done;
    const secondRun = await engine.runJob(job.id);
    assert.equal(secondRun.status, "completed");
    assert.equal(store.taskCounts(job.id).done, doneBefore + 1);
    assert.equal(store.countRows("issue_events", repo.id), 3);
  });

  it("update job refreshes a single PR including reviews and comments", async () => {
    const { store, engine, repo } = makeWorld({ timelineFails: false });
    const job = engine.createUpdateJob(repo, [
      { kind: "issue-detail", params: { number: 2 } },
    ]);
    const result = await engine.runJob(job.id);

    assert.equal(result.status, "completed");
    assert.equal(store.countRows("pulls", repo.id), 1);
    assert.equal(store.countRows("reviews", repo.id), 1);
    assert.equal(store.countRows("review_comments", repo.id), 1);
    // Update jobs must not move the incremental watermark.
    assert.equal(store.getLastSyncedAt(repo.id, "pulls"), undefined);
  });

  it("progress reaches a stable total and 100%", async () => {
    const snapshots: Array<{ total: number; done: number; estimating: boolean }> = [];
    const store = new Store(openDatabase(":memory:"));
    const client = new GitHubClient({
      fetchImpl: fakeFetch({ timelineFails: false }),
      sleepImpl: async () => {},
    });
    const engine = new SyncEngine(client, store, {
      concurrency: 2,
      onProgress: (s) => snapshots.push({ total: s.total, done: s.done, estimating: s.estimating }),
    });
    const repo = store.getOrCreateRepo("acme", "app");
    const job = engine.startOrResumeSync(repo, ["issues", "pulls"]);
    await engine.runJob(job.id);

    const final = snapshots[snapshots.length - 1]!;
    assert.equal(final.done, final.total);
    assert.equal(final.estimating, false);
    // The total grows while enumeration pages register more work.
    assert.ok(snapshots[0]!.total < final.total);
  });
});

describe("layer 2 analysis", () => {
  it("extracts cross-reference links from the raw copy and is rebuildable", async () => {
    const { store, engine, repo } = makeWorld({ timelineFails: false });
    const job = engine.startOrResumeSync(repo, ["issues", "pulls"]);
    await engine.runJob(job.id);

    runAnalyzers(store, repo, BUILTIN_ANALYZERS);
    const refs = store.db
      .prepare("SELECT * FROM refs WHERE repo_id = ? ORDER BY source_type, source_key")
      .all(repo.id) as Array<Record<string, unknown>>;

    // PR #2 body "Fixes #1", comment "See #2", review "fixes #1",
    // review comment "relates to acme/app#3".
    assert.equal(refs.length, 4);
    const prBodyRef = refs.find((r) => r.source_type === "pull");
    assert.equal(prBodyRef?.target_number, 1);
    assert.equal(prBodyRef?.ref_kind, "closes");
    assert.equal(prBodyRef?.target_kind, "issue");
    const commentRef = refs.find((r) => r.source_type === "issue_comment");
    assert.equal(commentRef?.target_number, 2);
    assert.equal(commentRef?.target_kind, "pull");

    // Re-running recreates instead of duplicating.
    runAnalyzers(store, repo, BUILTIN_ANALYZERS);
    assert.equal(store.countRefs(repo.id), 4);
  });
});

describe("GitHubClient rate limiting", () => {
  it("waits for the reset and retries when the primary limit is hit", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const client = new GitHubClient({
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30),
            },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "x-ratelimit-remaining": "4999" },
        });
      },
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await client.getJson<{ ok: boolean }>("/rate-limited");
    assert.equal(res.data.ok, true);
    assert.equal(calls, 2);
    assert.ok(sleeps.length >= 1, "client must sleep until the rate limit reset");
    assert.ok(sleeps[0]! > 25_000, "sleep should span until the reset timestamp");
  });

  it("honors retry-after on secondary rate limits", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const client = new GitHubClient({
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("slow down", {
            status: 403,
            headers: { "retry-after": "7" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await client.getJson<{ ok: boolean }>("/secondary");
    assert.equal(res.data.ok, true);
    assert.deepEqual(sleeps, [7000]);
  });
});
