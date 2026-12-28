// Owners, their passkeys and their agents' keys: the settings that nobody may lose or keep by accident.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startSite } from "./harness.mjs";

let site, pat;
before(async () => {
  site = await startSite();
  pat = await site.setUp("Pat");
});
after(() => site?.stop());
const network = (n) => `10.1.${n >> 8}.${n & 255}`;

test("keys that are made at the same moment all work", async () => {
  const pages = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => pat.form("agent", { name: `agent ${n}` }).then((answer) => answer.text())));
  const keys = pages.map((page) => /fabric_[\w-]{20,}/.exec(page)[0]);
  const works = (key) =>
    site
      .post("/_fabric/admin/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${key}`, "content-type": "application/json" })
      .then(({ status }) => status);
  assert.deepEqual(
    await Promise.all(keys.map(works)),
    keys.map(() => 200),
  );
  assert.equal((await pat.page()).match(/admin\/agent-remove"/g).length, 6);
});

test("a passkey of the owner is one thing on both pages", async () => {
  // Added on the account page, it is on the owner page.
  const second = site.makePasskey(),
    { options, id } = await (await pat.step("new-options", { label: "From the account page" })).json();
  assert.equal((await pat.step("new", { id, response: second.created(options.challenge) })).status, 200);
  assert.match(await pat.page(), /From the account page/);
  assert.equal((await site.enter(second)).status, 200);

  // Removed on the account page, it opens neither.
  assert.equal((await pat.step("passkey-remove", { passkeyId: second.id })).status, 200);
  assert.doesNotMatch(await pat.page(), /From the account page/);
  assert.equal((await site.enter(second)).status, 403);
  const again = await (await pat.step("options")).json();
  assert.equal((await pat.step("check", { id: again.id, response: second.signed(again.options.challenge) })).status, 403);

  // And the last one stays, whichever page asks.
  assert.equal((await pat.step("passkey-remove", { passkeyId: pat.key.id })).status, 409);
  assert.equal((await site.post("/_fabric/admin/passkey/remove", { passkeyId: pat.key.id }, { cookie: pat.cookie, origin: site.site })).status, 409);
  assert.equal((await site.enter(pat.key)).status, 200);
});

test("only accounts can be adopted, and only up to 20 owners at once", async () => {
  const nobody = "00000000-0000-4000-8000-000000000000";
  assert.equal((await pat.form("owner-add", { id: nobody })).status, 404);
  const accounts = [];
  for (let n = 0; n < 21; n++) accounts.push(await site.makeAccount(`Person ${n}`, undefined, network(n)));
  assert.equal((await pat.form("owner-remove", { id: accounts[0].id })).status, 404, "not an owner yet");
  // Pat is one, so 19 of these fit, also when they arrive together.
  const answers = await Promise.all(accounts.map(({ id }) => pat.form("owner-add", { id }).then(({ status }) => status)));
  assert.equal(answers.filter((status) => status === 303).length, 19);
  assert.equal(answers.filter((status) => status === 400).length, 2);
  assert.equal((await pat.page()).match(/\(Owner\)/g).length, 20, "none got lost");
});

test("the first owner can go when another one stays, and the last one can't", async () => {
  const page = await pat.page(),
    owners = [...page.matchAll(/admin\/owner-remove"><button name="id" value="([^"]+)"/g)].map(([, id]) => id);
  const first = JSON.parse(await (await site.get("/_fabric/account/data", { cookie: pat.accountCookie })).text()).account;
  assert.ok(owners.includes(first.id));
  const others = owners.filter((id) => id !== first.id);
  for (const id of others.slice(2)) assert.equal((await pat.form("owner-remove", { id })).status, 303);

  // One of the two that stay takes the first owner away.
  const sam = await site.makeAccount("Sam", undefined, network(900));
  await pat.form("owner-add", { id: sam.id });
  const samOwner = await site.enter(sam.key);
  assert.equal(samOwner.status, 200);
  assert.equal((await samOwner.form("owner-remove", { id: first.id })).status, 303);
  assert.equal((await site.get("/_fabric/admin", { cookie: pat.cookie })).status, 401, "their session ends");
  assert.equal((await site.enter(pat.key)).status, 403);
  assert.equal((await site.get("/_fabric/account/data", { cookie: pat.accountCookie })).status, 200, "the account stays");

  // All that are left, at the same moment. One has to stay.
  const answers = await Promise.all([...others.slice(0, 2), sam.id].map((id) => samOwner.form("owner-remove", { id }).then(({ status }) => status)));
  assert.ok(answers.includes(303));
  assert.match(await (await site.get("/_fabric/admin")).text(), /id="sign-in"/, "the site still has an owner");
});
