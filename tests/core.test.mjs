import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChanges, diffText, gitObject, isPath, mergeText, readChanges } from "../kernel/core.ts";

test("paths stay inside the source", () => {
  for (const good of ["app/index.js", "README.md", ".gitignore"]) assert.ok(isPath(good), good);
  for (const bad of ["", "/a", "a//b", "../a", "a/../b", ".git/config", "a/.git/b", "a\\b", "a b", "__proto__", null]) assert.ok(!isPath(bad), String(bad));
});

test("an old text has to be there exactly once", () => {
  const texts = new Map([["a", "one two two"]]);
  const apply = (old) => applyChanges(readChanges([{ path: "a", old, new: "x" }]), texts).get("a");
  assert.equal(apply("one"), "x two two");
  assert.throws(() => apply("two"), /2 times/);
  assert.throws(() => apply("three"), /0 times/);
  assert.throws(() => apply(""), /0 times/);
  assert.equal(applyChanges(readChanges([{ path: "a", old: "one", new: "$& $1" }]), texts).get("a"), "$& $1 two two");
});

test("changes to different lines merge, and to the same line don't", () => {
  const base = "a\nb\nc\nd\ne";
  assert.equal(mergeText(base, "A\nb\nc\nd\ne", "a\nb\nc\nd\nE"), "A\nb\nc\nd\nE");
  assert.equal(mergeText(base, "a\nB\nc\nd\ne", "a\nX\nc\nd\ne"), null);
  assert.equal(mergeText(base, "a\nB\nc\nd\ne", "a\nB\nc\nd\ne"), "a\nB\nc\nd\ne");
  assert.equal(mergeText(base, "a\nb\nc\nd\ne\nf", "0\na\nb\nc\nd\ne"), "0\na\nb\nc\nd\ne\nf");
});

test("a reviewer sees characters that hide", () => assert.match(diffText("a", "a\u202eb"), /\\u\{202e\}/));

test("Git agrees with the name of an object", async () => {
  assert.equal((await gitObject("blob", new TextEncoder().encode("hello\n"))).id, "ce013625030ba8dba906f756967f9e9ca394464a");
});
