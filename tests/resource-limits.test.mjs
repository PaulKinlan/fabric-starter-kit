// Resource limits that wrangler dev can exercise. CPU limits need a deployed Worker:
// dev deliberately does not enforce them, so never run a tight loop in this process.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { startSite } from "./harness.mjs";

const site = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(site.stop);

const stalled = `export default {
  fetch(request) {
    if (new URL(request.url).pathname.endsWith("/stall")) return new Promise(() => {});
    return new Response("healthy");
  }
}`;

// Publishing runs a disposable copy before changing the live version. A request
// that never begins its answer must not prevent the kernel from serving the owner.
test("a stalled publish times out without changing live or blocking the owner", async () => {
  const owner = await site.setUp();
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
