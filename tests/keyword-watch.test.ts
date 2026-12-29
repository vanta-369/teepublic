// Create Product -> Keywords: which designs' listings contain a watched word.

import test from "node:test";
import assert from "node:assert/strict";

const { parseKeywords, listingHas, keywordHits } = await import("../apps/dashboard/lib/keywordWatch.ts");

const L = (title: string, extra: Partial<{ description: string; primaryTag: string; tags: string[] }> = {}) => ({
  title,
  description: extra.description ?? "",
  primaryTag: extra.primaryTag,
  tags: extra.tags ?? [],
});

test("keywords split on commas / semicolons / new lines, trimmed, no duplicates", () => {
  assert.deepEqual(parseKeywords(" cat , Dog;cat\n  funny   shirt ,, "), ["cat", "Dog", "funny shirt"]);
});

test("matches whole words, any case, in title, tags and description", () => {
  assert.equal(listingHas("cat", L("Funny CAT shirt")), true);
  assert.equal(listingHas("cat", L("Catalog design")), false);
  assert.equal(listingHas("cat", L("x", { tags: ["cat lover"] })), true);
  assert.equal(listingHas("cat", L("x", { primaryTag: "Cat" })), true);
  assert.equal(listingHas("cat", L("x", { description: "for every cat-mom" })), true);
  assert.equal(listingHas("funny shirt", L("A Funny  shirt")), false); // phrases match as typed
  assert.equal(listingHas("funny shirt", L("A funny shirt")), true);
});

test("regex characters in a keyword are taken literally", () => {
  assert.equal(listingHas("c++", L("I love c++ code")), true);
  assert.equal(listingHas("a.b", L("aXb")), false);
});

test("keywordHits lists the designs per keyword", () => {
  const designs = [
    { id: "1", listing: L("Cat dad") },
    { id: "2", listing: L("Dog mom", { tags: ["cat"] }) },
    { id: "3", listing: L("Plants") },
  ];
  const hits = keywordHits(["cat", "dog", "nike"], designs);
  assert.deepEqual(Object.fromEntries(hits), { cat: ["1", "2"], dog: ["2"], nike: [] });
});

test("keywordMatches says where the keyword is and cuts long text", async () => {
  const { keywordMatches } = await import("../apps/dashboard/lib/keywordWatch.ts");
  const l = L("Spurs Valentine", { primaryTag: "spurs", tags: ["san antonio texas", "texasstyle"], description: "x".repeat(60) + " Texas pride " + "y".repeat(60) });
  const m = keywordMatches("texas", l, 10);
  assert.deepEqual(m.map((x) => [x.field, x.match]), [["Tag", "texas"], ["Description", "Texas"]]);
  assert.deepEqual([m[0].before, m[0].after], ["san antonio ", ""]);
  assert.equal(m[1].before, "…" + "xxxxxxxxx ");
  assert.equal(m[1].after, " pride yyy…");
  assert.deepEqual(keywordMatches("ohio", l), []);
});
