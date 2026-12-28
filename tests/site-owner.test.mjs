import assert from "node:assert/strict";
import { after, test } from "node:test";
import { startSite } from "./harness.mjs";

const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(app.stop);
const { get, post } = app;
const admin = await app.setUp(),
  { cookie, key: ownerKey } = admin,
  owner = admin.form;
const agent = await app.makeAgent(admin);
const tool = (name, args = {}, key = agent) => app.tool(name, args, key);

test("the owner's forms only work from the owner's page", async () => {
  for (const origin of ["null", "https://evil.example"]) assert.equal((await post("/_fabric/admin/undo", "id=1", { cookie, origin })).status, 403);
  assert.equal((await post("/_fabric/admin/undo", "id=1", { cookie })).status, 403);
});

test("the inbox carries a conversation", async () => {
  const fabricText = await (await get("/_fabric", { accept: "text/plain" })).text();
  assert.match(fabricText, /no webhook or email.*If-None-Match/i);
  const sent = await post("/_fabric/inbox", "Is this <b>on</b>?"),
    at = new URL(sent.headers.get("location")).pathname;
  assert.equal(sent.status, 202);
  assert.match(await sent.text(), /If-None-Match/);
  assert.equal((await get(at)).status, 202);
  assert.match((await tool("read_inbox")).text, /Is this <b>on/);
  await tool("reply", { conversation: at.split("/").pop(), body: "Yes" });
  const answered = await get(at);
  assert.equal(answered.status, 200);
  assert.match(await answered.text(), /Pat's agent: Yes/);
  assert.equal((await get(at, { "if-none-match": answered.headers.get("etag") })).status, 304);
  const page = await (await get("/_fabric/admin", { cookie })).text();
  assert.ok(page.includes("&#60;b&#62;on") && !page.includes("<b>on"));
});

test("a new key comes with buttons to copy it", async () => {
  const page = await (await owner("agent", { name: "Second <i>" })).text();
  assert.match(page, /value="fabric_[\w-]+" readonly/);
  assert.match(page, /data-copy="key" class="main">Copy key/);
  assert.ok(page.includes("Second &#60;i&#62;"));
});

test("a key that was taken back and a session that ended don't work", async () => {
  const revoked = await app.makeAgent(admin, "Disposable");
  const html = await admin.page();
  const id = /action="\/_fabric\/admin\/agent-remove"><div>Disposable <span>[\s\S]*?name="id" value="([0-9a-f-]{36})"/.exec(html)[1];
  await owner("agent-remove", { id });
  assert.equal((await post("/_fabric/admin/mcp", { id: 1 }, { authorization: `Bearer ${revoked}`, "content-type": "application/json" })).status, 401);
  const ended = await app.enter(ownerKey);
  await ended.form("sign-out", {});
  assert.equal((await get("/_fabric/admin", { cookie: ended.cookie })).status, 401);
  assert.equal((await get("/_fabric/admin", { cookie })).status, 200, "another owner session stays valid");
});
