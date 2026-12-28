// Resource limits that wrangler dev can exercise. CPU limits need a deployed Worker:
// dev deliberately does not enforce them, so never run a tight loop in this process.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import { startSite } from "./harness.mjs";

const site = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(site.stop);
let owner;

const stalled = `export default {
  fetch(request) {
    if (new URL(request.url).pathname.endsWith("/stall")) return new Promise(() => {});
    return new Response("healthy");
  }
}`;

// Publishing runs a disposable copy before changing the live version. A request
// that never begins its answer must not prevent the kernel from serving the owner.
test("the live, hosted fork, and throwaway loader facets specify separate CPU/subrequest caps", () => {
  const source = readFileSync(new URL("../kernel/store.ts", import.meta.url), "utf8");
  assert.match(source, /globalOutbound: null, limits/);
  assert.match(source, /facet\("live",[^\n]+\{ cpuMs: 100, subRequests: 10 \}/);
  assert.match(source, /facet\(`fork-\$\{id\}`,[^\n]+\{ cpuMs: 50, subRequests: 5 \}/);
  assert.match(source, /facet\(name,[^\n]+\{ cpuMs: 50, subRequests: 5 \}/);
});

test("a stalled publish times out without changing live or blocking the owner", async () => {
  owner = await site.setUp();
  assert.equal(owner.status, 200);
  const code = `export default { fetch() { return new Promise(() => {}); } }`;
  const begin = Date.now();
  const pending = owner.publish([{ path: "app/index.js", new: code }], 1);
  const admin = await site.get("/_fabric/admin", { cookie: owner.cookie });
  assert.equal(admin.status, 200);
  const result = await pending;
  assert.equal(result.status, 422);
  assert.ok(Date.now() - begin < 20_000, "the 10s try-out timeout must bound the publish");
  assert.equal(await site.live(), 1);
  assert.equal((await site.get("/")).status, 200);
});

test("a hosted fork's 30s response deadline leaves the owner and live app available", async () => {
  const offered = await site.post("/_fabric/pull-requests", {
    base: 1,
    note: "A stalled fork",
    changes: [{ path: "app/index.js", new: stalled }],
  });
  assert.equal(offered.status, 201);
  const { id } = await offered.json();
  const { revision } = await site.pull(id);
  assert.equal((await owner.form("pull", { id, action: "run", revision })).status, 303);
  const at = `/_fabric/forks/${id}`;
  assert.equal((await site.get(`${at}/`)).status, 200, "seed the fork before the stalled request");
  const begin = Date.now();
  const pending = site.get(`${at}/stall`);
  assert.equal((await site.get("/_fabric/admin", { cookie: owner.cookie })).status, 200);
  assert.equal((await site.get("/")).status, 200);
  const result = await pending;
  assert.ok(result.status >= 500, `expected timeout failure, got ${result.status}`);
  assert.ok(Date.now() - begin < 40_000, "the 30s response deadline must bound the fork request");
  assert.equal((await site.get("/_fabric/admin", { cookie: owner.cookie })).status, 200);
  assert.equal((await site.get("/")).status, 200);
});
