import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db/database.js";
import { Store } from "../src/db/store.js";

function makeStore(): Store {
  return new Store(openDatabase(":memory:"));
}

describe("Store merge semantics", () => {
  it("newer issue data overwrites older data", () => {
    const store = makeStore();
    const repo = store.getOrCreateRepo("acme", "app");
    store.upsertIssue(repo.id, { number: 1, title: "old", updated_at: "2024-01-01T00:00:00Z" });
    store.upsertIssue(repo.id, { number: 1, title: "new", updated_at: "2024-02-01T00:00:00Z" });
    assert.equal(store.getIssue(repo.id, 1)?.title, "new");
  });

  it("stale double-fetch does not clobber fresher data", () => {
    const store = makeStore();
    const repo = store.getOrCreateRepo("acme", "app");
    store.upsertIssue(repo.id, { number: 1, title: "new", updated_at: "2024-02-01T00:00:00Z" });
    store.upsertIssue(repo.id, { number: 1, title: "old", updated_at: "2024-01-01T00:00:00Z" });
    assert.equal(store.getIssue(repo.id, 1)?.title, "new");
  });

  it("timeline events without ids merge via content hash", () => {
    const store = makeStore();
    const repo = store.getOrCreateRepo("acme", "app");
    const event = { event: "cross-referenced", created_at: "2024-01-01T00:00:00Z" };
    store.upsertIssueEvent(repo.id, 1, event);
    store.upsertIssueEvent(repo.id, 1, event); // double fetch
    store.upsertIssueEvent(repo.id, 1, { ...event, created_at: "2024-01-02T00:00:00Z" });
    assert.equal(store.countRows("issue_events", repo.id), 2);
  });

  it("task queue is idempotent on (job, kind, params)", () => {
    const store = makeStore();
    const repo = store.getOrCreateRepo("acme", "app");
    const job = store.createJob(repo.id, ["issues"]);
    assert.equal(store.enqueueTask(job.id, "list", { page: 1, target: "issues" }), true);
    // Same params in different key order must be recognized as the same task.
    assert.equal(store.enqueueTask(job.id, "list", { target: "issues", page: 1 }), false);
    assert.equal(store.taskCounts(job.id).total, 1);
  });

  it("failed tasks can be reset for a resumed job", () => {
    const store = makeStore();
    const repo = store.getOrCreateRepo("acme", "app");
    const job = store.createJob(repo.id, ["issues"]);
    store.enqueueTask(job.id, "list", { page: 1, target: "issues" });
    const [task] = store.claimPendingTasks(job.id, 10, []);
    store.markTask(task!.id, "failed", "boom");
    assert.equal(store.taskCounts(job.id).failed, 1);
    assert.equal(store.resetFailedTasks(job.id), 1);
    assert.equal(store.taskCounts(job.id).pending, 1);
  });
});
