import assert from "node:assert/strict";
import { test } from "node:test";
import { feedOf, hookBody, nextTry, noticeText, readHook } from "../kernel/notices.ts";

const site = new URL("https://garden.example");
const refused = (address, kinds = ["message"], at = site) =>
  assert.throws(
    () => readHook(address, kinds, at),
    (error) => error.status === 400,
    address,
  );

test("a hook goes out over https, and never to this site", () => {
  assert.deepEqual(readHook(" https://hooks.slack.com/services/a/b ", ["pull", "nonsense", "message"], site), {
    address: "https://hooks.slack.com/services/a/b",
    kinds: ["message", "pull"],
  });
  for (const address of [
    "",
    "slack",
    "http://example.com/",
    "http://localhost:80/",
    "ftp://example.com/",
    "javascript:alert(1)",
    "https://pat:secret@example.com/",
    "https://garden.example/_fabric/inbox",
    "https://GARDEN.example:443/x",
    `https://example.com/${"x".repeat(1000)}`,
  ])
    refused(address);
  refused("https://example.com/", []);
  const local = new URL("http://localhost:8787");
  assert.equal(readHook("http://localhost:9000/", ["message"], local).address, "http://localhost:9000/");
  refused("http://localhost:8787/_fabric/inbox", ["message"], local);
});

test("each chat service gets the form that it takes", () => {
  const more = { site: site.origin, id: 7, new: { message: 2, pull: 1 } },
    text = noticeText(more.new, site.origin);
  assert.equal(text, "2 new messages and 1 new pull request at garden.example: https://garden.example/_fabric/admin");
  assert.deepEqual(hookBody("https://hooks.slack.com/services/x", text, more), { text });
  assert.deepEqual(hookBody("https://discord.com/api/webhooks/1/x", text, more), { content: text, allowed_mentions: { parse: [] } });
  assert.deepEqual(hookBody("https://notdiscord.com/", text, more), { text, ...more });
});

test("a hook that fails is asked less and less often", () => {
  assert.deepEqual(
    [1, 2, 5, 9, 30].map((n) => nextTry(n) / 60_000),
    [1, 2, 16, 256, 360],
  );
});

test("a feed can be read when it is empty, and holds no markup of others", () => {
  assert.match(feedOf([], site.origin, 0), /<updated>1970-01-01T00:00:00.000Z<\/updated>\n\n<\/feed>/);
  const feed = feedOf([{ id: 3, kind: "pull", path: "/_fabric/changes/<b>&", at: 1000 }], site.origin, 0);
  assert.match(feed, /<title>New pull request<\/title>/);
  assert.ok(feed.includes('href="https://garden.example/_fabric/changes/&#60;b&#62;&#38;"'));
});
