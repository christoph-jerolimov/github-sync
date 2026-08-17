import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractReferences } from "../src/analysis/references.js";
import { parseLinkHeader } from "../src/github/client.js";

describe("extractReferences", () => {
  it("finds short refs in the same repo", () => {
    const refs = extractReferences("This duplicates #42.", "acme", "app");
    assert.equal(refs.length, 1);
    assert.deepEqual(
      { owner: refs[0]!.owner, repo: refs[0]!.repo, number: refs[0]!.number, refKind: refs[0]!.refKind },
      { owner: "acme", repo: "app", number: 42, refKind: "mention" },
    );
  });

  it("finds cross-repo refs", () => {
    const refs = extractReferences("see other-org/lib#7", "acme", "app");
    assert.equal(refs.length, 1);
    assert.equal(refs[0]!.owner, "other-org");
    assert.equal(refs[0]!.repo, "lib");
    assert.equal(refs[0]!.number, 7);
  });

  it("classifies closing keywords", () => {
    const refs = extractReferences("Fixes #12 and mentions #13", "acme", "app");
    assert.equal(refs.length, 2);
    assert.equal(refs.find((r) => r.number === 12)?.refKind, "closes");
    assert.equal(refs.find((r) => r.number === 13)?.refKind, "mention");
  });

  it("finds full GitHub URLs", () => {
    const refs = extractReferences(
      "see https://github.com/acme/app/pull/99 for details",
      "acme",
      "app",
    );
    assert.equal(refs.length, 1);
    assert.equal(refs[0]!.refKind, "url");
    assert.equal(refs[0]!.number, 99);
  });

  it("ignores refs embedded in words, anchors and URLs", () => {
    assert.equal(extractReferences("channel#12", "a", "b").length, 0);
    assert.equal(
      extractReferences("https://example.com/page#123", "a", "b").length,
      0,
    );
    assert.equal(extractReferences("?tab=1#42", "a", "b").length, 0);
  });

  it("dedupes repeated refs and includes a context snippet", () => {
    const refs = extractReferences("#5 relates. Also #5 again.", "acme", "app");
    assert.equal(refs.length, 1);
    assert.match(refs[0]!.context, /#5 relates/);
  });
});

describe("parseLinkHeader", () => {
  it("extracts next url and last page", () => {
    const header =
      '<https://api.github.com/repos/a/b/issues?page=2>; rel="next", ' +
      '<https://api.github.com/repos/a/b/issues?page=17>; rel="last"';
    const parsed = parseLinkHeader(header);
    assert.equal(parsed.lastPage, 17);
    assert.match(parsed.nextUrl ?? "", /page=2/);
  });

  it("handles missing headers", () => {
    assert.deepEqual(parseLinkHeader(null), { nextUrl: null, lastPage: null });
  });
});
