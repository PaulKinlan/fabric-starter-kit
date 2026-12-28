import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyChanges,
  buildPackfile,
  diffText,
  gitObject,
  inflateLooseGitObject,
  isPath,
  mergeText,
  parsePktLines,
  pktLine,
  readBytes,
  readChanges,
  sameTag,
  senderOf,
} from "../kernel/core.ts";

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

test("a network counts as one sender, however its address is written", () => {
  for (const ip of ["2001:db8::1", "2001:db8::2", "2001:DB8:0:0:a:b:c:d", "2001:0db8:0000::ffff"]) assert.equal(senderOf(ip), "2001:db8:0:0", ip);
  assert.equal(senderOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2");
  assert.notEqual(senderOf("2001:db8:0:1::1"), senderOf("2001:db8::1"));
  assert.equal(senderOf("::1"), "0:0:0:0");
  assert.equal(senderOf("203.0.113.9"), "203.0.113.9");
  assert.equal(senderOf("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(senderOf(null), "local");
});

test("reading stops at the limit, and doesn't take the rest first", async () => {
  let given = 0;
  const endless = new ReadableStream({
    pull(controller) {
      given++;
      controller.enqueue(new Uint8Array(1000));
    },
  });
  await assert.rejects(readBytes(endless, 5000), { status: 413 });
  assert.ok(given < 10, `${given} parts`);
  assert.equal((await readBytes(new Response("héllo").body, 100)).length, 6);
  assert.equal((await readBytes(null, 100)).length, 0);
});

test("a tag counts when a cache made it weak", () => {
  const asks = (tag) => new Request("https://a.example", { headers: { "if-none-match": tag } });
  assert.ok(sameTag(asks('"a"'), '"a"') && sameTag(asks('W/"a"'), '"a"') && sameTag(asks('"b", W/"a"'), '"a"'));
  assert.ok(!sameTag(asks('"ab"'), '"a"') && !sameTag(new Request("https://a.example"), '"a"'));
});

test("Git agrees with the name of an object", async () => {
  assert.equal((await gitObject("blob", new TextEncoder().encode("hello\n"))).id, "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("Git Smart HTTP pkt-line and v2 packfile helpers round-trip cleanly", async () => {
  const framed = pktLine("want ce013625030ba8dba906f756967f9e9ca394464a side-band-64k\n");
  assert.deepEqual(parsePktLines(framed), ["want ce013625030ba8dba906f756967f9e9ca394464a side-band-64k"]);
  const loose = await gitObject("blob", new TextEncoder().encode("hello\n"));
  const inflated = await inflateLooseGitObject(loose.bytes);
  assert.equal(inflated.type, "blob");
  assert.equal(new TextDecoder().decode(inflated.body), "hello\n");
  const pack = await buildPackfile([inflated]);
  assert.equal(new TextDecoder().decode(pack.subarray(0, 4)), "PACK");
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  assert.equal(view.getUint32(4, false), 2);
  assert.equal(view.getUint32(8, false), 1);
  assert.ok(pack.length > 32);
});
