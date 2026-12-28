// Opt-in smoke check ONLY against a disposable, freshly deployed Worker (never wrangler dev).
// Run with RESOURCE_LIMIT_SITE=https://... RESOURCE_LIMIT_SETUP_CODE=... \
//   node --test tests/resource-limits.deployed.mjs
// The setup code must be unused. The deployment must set REQUIRE_ACCOUNT_TO_PUBLISH=no.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makePasskey } from "./harness.mjs";

const address = process.env.RESOURCE_LIMIT_SITE;
const setupCode = process.env.RESOURCE_LIMIT_SETUP_CODE;
const loop = `export default {
  fetch(request) {
    if (new URL(request.url).pathname.endsWith("/stall")) while (true) {}
    return new Response("healthy");
  }
}`;

test(
  "deployed CPU limits stop a fork and a live app loop without blocking the owner",
  {
    skip: !address || !setupCode ? "requires a disposable deployed site and unused setup code" : false,
    timeout: 90_000,
  },
  async () => {
    const site = new URL(address).origin;
    assert.equal(new URL(address).protocol, "https:", "use a deployed HTTPS Worker, not wrangler dev");
    const request = (path, options = {}) => fetch(site + path, { redirect: "manual", signal: AbortSignal.timeout(12_000), ...options });
    const post = (path, body, headers = {}) =>
      request(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    const key = makePasskey(site, new URL(site).hostname);
    const step = (path, body) => post(`/_fabric/admin/sign-in/${path}`, body, { origin: site });
    const first = await step("new-options", { code: setupCode, name: "Resource test" });
    assert.equal(first.status, 200, "use a fresh, throwaway deployment and unused setup code");
    const { options, id: challengeId } = await first.json();
    const signed = await step("new", { code: setupCode, id: challengeId, response: key.created(options.challenge) });
    assert.equal(signed.status, 200);
    const cookie = signed.headers
      .getSetCookie()
      .find((value) => value.startsWith("fabric_session="))
      ?.split(";")[0];
    assert.ok(cookie);
    const form = (action, fields) =>
      request(`/_fabric/admin/${action}`, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { cookie, origin: site },
      });
    const owner = async () => assert.equal((await request("/_fabric/admin", { headers: { cookie } })).status, 200);
    const stopped = async (path) => {
      const begin = Date.now();
      const pending = request(path);
      await owner();
      const result = await pending; // An AbortSignal timeout is a failure, not proof of CPU enforcement.
      assert.ok(result.status >= 500, `expected the loop to be stopped, got ${result.status}`);
      assert.ok(Date.now() - begin < 12_000, "the worker must terminate the loop promptly");
      await owner();
    };

    const initial = Number((await (await request("/_fabric", { headers: { accept: "application/json" } })).json()).version);
    assert.equal(initial, 1, "run only against an untouched throwaway deployment");
    const offered = await post("/_fabric/pull-requests", {
      base: 1,
      note: "CPU limit smoke check",
      changes: [{ path: "app/index.js", new: loop }],
    });
    assert.equal(offered.status, 201, "the throwaway deployment must allow anonymous publishing");
    const { id } = await offered.json();
    const { revision } = await (await request(`/_fabric/pull-requests/${id}`)).json();
    assert.equal((await form("pull", { id, action: "run", revision })).status, 303);
    assert.equal((await request(`/_fabric/forks/${id}/`)).status, 200);
    await stopped(`/_fabric/forks/${id}/stall`);

    let published = false;
    try {
      const result = await post(
        "/_fabric/admin/publish",
        {
          base: 1,
          note: "CPU limit smoke check",
          changes: [{ path: "app/index.js", new: loop }],
        },
        { cookie, origin: site },
      );
      assert.equal(result.status, 303);
      published = true;
      assert.equal((await request("/")).status, 200);
      await stopped("/stall");
    } finally {
      if (published) {
        const undo = await form("undo", { id: 2 });
        assert.equal(undo.status, 303, "restore the live app even when the loop check fails");
        await owner();
      }
    }
  },
);
