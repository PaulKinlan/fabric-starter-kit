import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { heading, makePasskey, session, startSite } from "./harness.mjs";

test("anyone can make an account, and the app hears who they are", async (t) => {
  const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
  t.after(app.stop);
  const { site, get, post, accountPost, form, plant } = app;
  await app.setUp(); // The owner exists, as every test here assumes.
  const samKey = makePasskey(site);
  assert.equal((await post("/_fabric/account/new-options", { name: "Eve" }, { origin: "null" })).status, 403, "the app's pages can't do this");
  assert.equal((await accountPost("new-options", { name: " \u202e " })).status, 400);
  const { options, id } = await (await accountPost("new-options", { name: "Sam <b>" })).json(),
    made = await accountPost("new", { id, response: samKey.created(options.challenge) });
  assert.equal(made.status, 200);
  assert.match(made.headers.get("set-cookie"), /Path=\/; HttpOnly; SameSite=Lax/);
  const again = await (await accountPost("options", {})).json(),
    entered = await accountPost("check", { id: again.id, response: samKey.signed(again.options.challenge) });
  assert.equal(entered.status, 200);
  const sam = session(entered),
    front = await get("/", { cookie: sam }),
    page = await front.text();
  assert.match(page, /Your account, Sam &#60;b&#62;/);
  assert.match(front.headers.get("cache-control"), /private, no-store/);
  assert.ok(!page.includes(sam.split("=")[1]), "the page never holds the cookie");
  assert.doesNotMatch(await (await get("/")).text(), /fabric-ticket/);

  assert.equal((await plant(sam)).status, 303);
  assert.doesNotMatch(await (await get("/")).text(), /Planted by/, "a form from another site has no ticket, so it is nobody's");
  assert.equal((await plant("", "0".repeat(64))).status, 303);
  assert.doesNotMatch(await (await get("/")).text(), /Planted by/);
  assert.equal((await plant("", await form(sam))).status, 303);
  assert.match(await (await get("/")).text(), /Planted by Sam/);
  assert.match(await (await get("/", { cookie: sam })).text(), /Your last plant was/);
  assert.equal(
    (await fetch(`${site}/plant`, { method: "POST", redirect: "manual", headers: { "fabric-ticket": await form(sam) } })).status,
    303,
    "fetch() sends it as a header",
  );
  assert.equal((await (await get("/")).text()).match(/Planted by Sam/g).length, 2);
  const upload = new FormData();
  upload.set("fabric-ticket", await form(sam));
  assert.equal((await fetch(`${site}/plant`, { method: "POST", redirect: "manual", body: upload })).status, 303);
  assert.equal((await (await get("/")).text()).match(/Planted by Sam/g).length, 3);
  assert.equal((await get("/_fabric/admin", { cookie: sam })).status, 401, "an account isn't the owner");
});

test("what someone keeps stays theirs, and comes with them", async (t) => {
  const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
  t.after(app.stop);
  const { get, live, pull, offer, accountPost, form, plant } = app;
  const admin = await app.setUp(),
    owner = admin.form;
  const { cookie: account } = await app.makeAccount("Sam <b>");
  for (let i = 0; i < 3; i++) await plant(account, await form(account));
  const shared = await (await get("/_fabric/data/live")).text();
  assert.ok(!shared.includes("Sam") && !shared.includes("~people"));
  assert.equal((await get("/_fabric/account/data")).status, 401);
  const text = await (await get("/_fabric/account/data", { cookie: account })).text(),
    file = JSON.parse(text);
  assert.equal(file.account.name, "Sam <b>");
  assert.equal(file.shared.plants.length, 3);
  assert.ok(file.mine.last);
  assert.equal((await accountPost("import", { mine: { last: "🌵", note: { a: 1 } } }, { cookie: account })).status, 200);
  assert.match(await (await get("/", { cookie: account })).text(), /Your last plant was 🌵/);
  assert.equal((await accountPost("import", { mine: [] }, { cookie: account })).status, 400);

  const spy = `export default { async fetch(request, { store, user }) { return Response.json({ user, all: (await store.list()).map(([key]) => key), direct: await store.get("~people/x").then(() => "read", () => "refused") }); } }`;
  const sent = await offer([{ path: "app/index.js", new: spy }], "Look at people", await live());
  await owner("pull", { id: sent.id, action: "run", revision: (await pull(sent.id)).revision });
  assert.deepEqual(
    await (await get(`/_fabric/forks/${sent.id}/`, { cookie: account })).json(),
    { user: null, all: [], direct: "refused" },
    "a fork doesn't hear who it is",
  );
  await owner("pull", { id: sent.id, action: "merge", revision: (await pull(sent.id)).revision });
  const { user, all, direct } = await (await get("/", { cookie: account })).json();
  assert.equal(user.name, "Sam <b>");
  assert.ok(all.length && all.every((key) => key.startsWith("plant:")) && direct === "refused");
  await owner("undo", { id: await live() });
});

test("deleting an account takes its data, its sign-in and its name off what stays", async (t) => {
  const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
  t.after(app.stop);
  const { get, post, live, accountPost, form, plant } = app;
  const { cookie } = await app.setUp(); // The owner exists; only their cookie is needed here.
  const { cookie: account, key: samKey } = await app.makeAccount("Sam <b>");
  await plant(account, await form(account));
  const firstClaim = await (await accountPost("claim-code", {}, { cookie: account })).json();
  const publisher = await (await post("/_fabric/agents/claim", { claimCode: firstClaim.claimCode, name: "publisher" })).json();
  const published = await post(
    "/_fabric/forks",
    { note: "Their fork", base: await live(), changes: heading("Anyone can plant", "Their plant") },
    { authorization: `Bearer ${publisher.token}`, "content-type": "application/json" },
  );
  assert.equal(published.status, 201);
  const {
    account: { id: theirId, name },
  } = await (await get("/_fabric/account/data", { cookie: account })).json();
  const lists = async () => [...(await (await get("/_fabric/forks")).json()), ...(await (await get("/_fabric/pull-requests")).json())];
  const mine = (await lists()).filter(({ accountId }) => accountId === theirId);
  assert.ok(mine.length && mine.every(({ by }) => by.startsWith(name)));
  const { claimCode } = await (await accountPost("claim-code", {}, { cookie: account })).json();
  const { token } = await (await post("/_fabric/agents/claim", { claimCode, name: "last-bot" })).json();
  const asked = new URL((await post("/_fabric/inbox", "From someone who leaves", { authorization: `Bearer ${token}` })).headers.get("location")).pathname;
  assert.ok((await (await get(asked)).text()).startsWith(name));
  const toFork = await post(`/_fabric/forks/${mine[0].id}/_fabric/inbox`, "For the fork's owner alone");
  const head = async () => (await (await get(`/_fabric/git/forks/${mine[0].id}/info/refs`)).text()).split("\t")[0],
    commit = await head(),
    object = (id) => get(`/_fabric/git/objects/${id.slice(0, 2)}/${id.slice(2)}`);
  assert.equal((await object(commit)).status, 200);

  assert.match(await (await get("/_fabric/admin", { cookie })).text(), /2 people have/);
  assert.equal((await accountPost("delete", {})).status, 401);
  assert.equal((await accountPost("delete", {}, { cookie: account })).status, 200);
  assert.match(await (await get("/_fabric/admin", { cookie })).text(), /1 person has/);
  assert.equal((await get("/_fabric/account/data", { cookie: account })).status, 401);
  assert.doesNotMatch(await (await get("/")).text(), /Planted by/);
  const after = (await lists()).filter(({ id }) => mine.some((one) => one.id === id));
  assert.equal(after.length, mine.length, "what they published stays");
  assert.ok(after.every(({ by, accountId, agentName, verified }) => by === "someone" && accountId === null && agentName === null && verified === false));
  assert.equal(await (await get(asked)).text(), "sender: From someone who leaves\n");
  assert.equal((await get(new URL(toFork.headers.get("location")).pathname)).status, 404);
  assert.doesNotMatch(
    await (await get("/_fabric/admin", { cookie })).text(),
    /For the fork.{1,5}s owner alone/,
    "what was for them alone doesn't go to the site's owner",
  );
  assert.equal((await object(commit)).status, 404, "the commit with their name");
  const nameless = inflateSync(Buffer.from(await (await object(await head())).arrayBuffer())).toString();
  assert.match(nameless, /author someone </);

  const again = await (await accountPost("options", {})).json();
  assert.equal((await accountPost("check", { id: again.id, response: samKey.signed(again.options.challenge) })).status, 403);
});
