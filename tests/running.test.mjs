// The app's code when it hangs, floods, fails or changes at a bad moment, and two people who do things at once.
// An endless loop isn't here. Cloudflare ends one when its CPU time is up, but `wrangler dev` has no such limit and would hang for good, so
// AGENTS.md has it as something to check on a site that is deployed.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sha, startSite } from "./harness.mjs";

let site, pat, key;
before(async () => {
  site = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no", REPORTS: "off" } });
  pat = await site.setUp("Pat");
  key = /fabric_[\w-]{20,}/.exec(await (await pat.form("agent", { name: "helper" })).text())[0];
});
after(() => site?.stop());

const app = (fetchBody, more = "") => [{ path: "app/index.js", new: `export default { async fetch(request, { store }) { ${fetchBody} }, ${more} }` }];
const fork = async (changes, note = "A test") => {
  const { text, isError } = await site.tool(key, "make_fork", { note, base: 1, changes });
  assert.ok(!isError, text);
  return JSON.parse(text).id;
};
const offer = async (changes, note = "A test", base = 1, headers = {}) => (await site.post("/_fabric/pull-requests", { note, base, changes }, headers)).json();
const decide = async (id, action, revision) => pat.form("pull", { id, action, revision: revision ?? (await site.pull(id)).revision ?? "" });
const quickly = async (most, work) => {
  const start = Date.now(),
    done = await work();
  assert.ok(Date.now() - start < most, `it took ${Date.now() - start} ms`);
  return done;
};
const SLOW = `await new Promise((go) => setTimeout(go, 1500)); return new Response("slow");`;

test("code that hangs or never stops talking can't go live, and doesn't take the site with it", async () => {
  const [hangs, floods] = await quickly(25_000, () =>
    Promise.all([
      pat.publish(app("return new Promise(() => {});"), 1),
      pat.publish(app(`return new Response(new ReadableStream({ pull(to) { to.enqueue(new Uint8Array(1_000_000)); } }));`), 1),
      site.get("/_fabric/admin", { cookie: pat.cookie }).then(({ status }) => assert.equal(status, 200)),
    ]),
  );
  assert.deepEqual([hangs.status, floods.status], [422, 422]);
  assert.match((await hangs.json()).error, /longer than 10 seconds/);
  assert.equal(await site.live(), 1);
  assert.equal((await site.get("/")).status, 200);
});

test("two visitors who open a new fork at once both find it filled, once", async () => {
  const id = await fork(
    app(
      `return Response.json(await store.get("n") ?? null);`,
      `async seed(data, { store }) { await new Promise((go) => setTimeout(go, 300)); await store.put("n", (await store.get("n") ?? 0) + 1); }`,
    ),
  );
  const seen = await Promise.all([1, 2, 3].map(() => site.get(`/_fabric/forks/${id}/`).then((answer) => answer.json())));
  assert.deepEqual(seen, [1, 1, 1]);
  assert.equal(await (await site.get(`/_fabric/forks/${id}/`)).json(), 1);
});

test("a fork that couldn't be filled is filled the next time", async () => {
  const id = await fork(
    app(
      `return Response.json(await store.get("n") ?? null);`,
      `async seed(data, { store }) { if (!(await store.get("tried"))) { await store.put("tried", true); throw new Error("not yet"); } await store.put("n", 7); }`,
    ),
  );
  assert.equal((await site.get(`/_fabric/forks/${id}/`)).status, 500);
  assert.equal(await (await site.get(`/_fabric/forks/${id}/`)).json(), 7);
});

test("closing a pull request while it is being merged keeps it out", async () => {
  const { id } = await offer(app(SLOW)),
    { revision } = await site.pull(id),
    before = await site.live();
  const merging = decide(id, "merge", revision);
  await new Promise((go) => setTimeout(go, 500));
  assert.equal((await decide(id, "close", revision)).status, 303);
  assert.equal((await merging).status, 409);
  assert.equal((await site.pull(id)).status, "closed");
  assert.equal(await site.live(), before);
});

test("new code that arrives while the old is being merged isn't called merged", async () => {
  const { id, statusUrl } = await offer(app(SLOW)),
    { revision } = await site.pull(id),
    before = await site.live();
  const merging = decide(id, "merge", revision);
  await new Promise((go) => setTimeout(go, 500));
  assert.equal((await site.post(new URL(statusUrl).pathname, { note: "Other", base: 1, changes: app(`return new Response("other");`) })).status, 201);
  assert.equal((await merging).status, 409);
  assert.equal((await site.pull(id)).status, "open");
  assert.equal(await site.live(), before);
});

test("two merges at the same moment give two versions or one 409, and lose nothing", async () => {
  const before = await site.live();
  const [a, b] = [await offer([{ path: "app/one.txt", new: "one" }]), await offer([{ path: "app/two.txt", new: "two" }])];
  const answers = await Promise.all([a, b].map(({ id }) => decide(id, "merge")));
  const merged = answers.filter(({ status }) => status === 303).length;
  assert.ok(merged >= 1 && answers.every(({ status }) => status === 303 || status === 409));
  assert.equal(await site.live(), before + merged);
  const files = await (await site.get("/_fabric/source/live")).json();
  for (const [i, path] of ["app/one.txt", "app/two.txt"].entries()) {
    assert.equal(Object.hasOwn(files, path), answers[i].status === 303);
    assert.equal((await site.pull([a, b][i].id)).status, answers[i].status === 303 ? "merged" : "open");
  }
  // The same for two versions that were written against one base.
  const base = await site.live(),
    published = await Promise.all(["x", "y"].map((name) => pat.publish([{ path: `app/${name}.txt`, new: name }], base)));
  assert.deepEqual(published.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(await site.live(), base + 1);
});

test("the private address changes the code of a fork, and not whose it is", async () => {
  const [ann, eve] = [await site.makeAccount("Ann"), await site.makeAccount("Eve")];
  const page = (who) => ({ cookie: who.cookie, origin: site.site });
  const mine = await (await site.post("/_fabric/forks", { note: "Ann's", base: 1, changes: app(`return new Response("a");`) }, page(ann))).json(),
    at = new URL(mine.statusUrl).pathname;
  assert.equal((await site.pull(mine.id)).by, "Ann");
  const update = (headers) => site.post(at, { note: "New", base: 1, changes: app(`return new Response("b");`) }, headers);
  assert.equal((await update(page(eve))).status, 403, "another account");
  assert.equal((await update({})).status, 201, "whoever has the address");
  const after = await site.pull(mine.id);
  assert.deepEqual([after.by, after.accountId, after.verified, after.note], ["Ann", ann.id, true, "New"]);
  assert.equal((await update(page(ann))).status, 201);
});

test("limits count bytes, and hidden names are refused", async () => {
  const publish = async (path, text) => pat.publish([{ path, new: text }], await site.live());
  assert.equal((await publish("app/long.txt", "語".repeat(200_000))).status, 413, "600 KB in 200,000 characters");
  for (const path of ["app/.env", "app/.dev.vars", "app/.hidden/x.txt", ".env"]) assert.equal((await publish(path, "x")).status, 400, path);
  assert.equal((await publish("app/fine.txt", "語")).status, 200);
});

test("an agent gets the scopes it asked for, or none", async () => {
  const ask = async (scopes) => {
    const answer = await site.post("/_fabric/agents/register", { name: "bot", ...(scopes !== undefined && { scopes }) });
    return [answer.status, (await answer.json()).scopes];
  };
  assert.deepEqual(await ask(["inbox"]), [201, ["inbox"]]);
  assert.deepEqual(await ask(undefined), [201, ["inbox", "forks", "pull-requests"]]);
  for (const wrong of [[], ["bogus"], ["inbox", "bogus"], "inbox", [["inbox"]]]) assert.equal((await ask(wrong))[0], 400, JSON.stringify(wrong));
});

test("the owner page stays small, whatever strangers send", async () => {
  const text = `${"a line of a long file\n".repeat(20_000)}`;
  const { id } = await offer(
    [
      { path: "app/big.txt", new: text },
      { path: "app/small.txt", new: "a small one" },
    ],
    "A big one",
  );
  const page = await pat.page();
  assert.ok(page.length < 1_000_000, `${page.length}`);
  assert.match(page, new RegExp(`Too long to show here: <code>app/big.txt</code>. <a href="/_fabric/changes/${id}">`));
  assert.match(page, /\+ a small one/);
});

test("an app that answers every address doesn't hide /llms.txt", async () => {
  assert.equal(
    (await pat.publish(app(`return new Response("<h1>Everything</h1>", { headers: { "content-type": "text/html" } });`), await site.live())).status,
    200,
  );
  assert.match(await (await site.get("/llms.txt")).text(), /_fabric\/pull-requests/);
  await pat.publish(app(`return new Response("my own words", { headers: { "content-type": "text/plain" } });`), await site.live());
  assert.equal(await (await site.get("/llms.txt")).text(), "my own words", "one that has its own keeps it");
});

test("a fork says where its own /_fabric is, and who may read its inbox", async () => {
  const id = await fork(app(`return new Response("<head></head><h1>Hi</h1>", { headers: { "content-type": "text/html" } });`)),
    own = `/_fabric/forks/${id}/_fabric`;
  const page = await site.get(`/_fabric/forks/${id}/`);
  assert.equal(page.headers.get("link"), `<${own}>; rel="fabric"`);
  assert.match(await page.text(), new RegExp(`<link rel="fabric" href="${own}">`));
  const about = await (await site.get(own, { accept: "application/json" })).json();
  assert.equal(about.app, `${site.site}/_fabric/run/${id}/`);
  assert.equal((await site.get(new URL(about.app).pathname)).status, 200);
  const stranger = await site.get(`${own}/inbox`);
  assert.deepEqual([stranger.status, stranger.headers.get("access-control-allow-origin")], [401, "*"], "anyone may read that it needs a sign-in");
  const bob = await site.makeAccount("Bob"),
    { claimCode } = await (await bob.step("claim-code")).json(),
    { token } = await (await site.post("/_fabric/agents/claim", { claimCode, name: "bob-bot" })).json();
  const theirs = await (
    await site.post("/_fabric/forks", { note: "Bob's", base: 1, changes: app(`return new Response("b");`) }, { authorization: `Bearer ${token}` })
  ).json();
  const inbox = await site.get(`/_fabric/forks/${theirs.id}/_fabric/inbox`, { authorization: `Bearer ${token}` });
  assert.equal(inbox.status, 200);
  assert.equal(inbox.headers.get("access-control-allow-origin"), null);
});

test("pages that look the same to everyone can be read by other sites, and those of one person can't", async () => {
  const dan = await site.makeAccount("Dan"),
    allowed = async (path, headers) => (await site.get(path, { accept: "text/html", ...headers })).headers.get("access-control-allow-origin");
  for (const path of [
    "/_fabric/try",
    "/_fabric/fork",
    "/_fabric/forks",
    "/_fabric/changes",
    "/_fabric/versions/1",
    "/_fabric/agents/pair",
    "/_fabric/voice",
    "/_fabric/account",
    "/_fabric/reports",
  ])
    assert.equal(await allowed(path), "*", path);
  assert.equal(await allowed("/_fabric/account", { cookie: dan.cookie }), null);
  assert.equal(await allowed("/_fabric/admin", { cookie: pat.cookie }), null);
  const voice = await site.get("/_fabric/voice");
  assert.match(voice.headers.get("link"), /<\/_fabric>; rel="fabric"/);
});

test("a path that starts with // can't stop the app front door with a kernel 500", async () => {
  const { request } = await import("node:http"),
    { port } = site;
  // A scanner asks for these (issue #114). fetch() keeps the path as it is, so this asks by hand.
  const raw = (path) =>
    new Promise((resolve, no) =>
      request({ port, host: "localhost", path }, (answer) => {
        answer.resume();
        resolve(answer.statusCode);
      })
        .once("error", no)
        .end(),
    );
  // The kernel used to hand the app `new URL(path + search, origin)`, which reads a path that starts
  // with "//" as an address with another host, and throws on "//" itself: the site answered 500 ("The app
  // stopped") and logged an error, where the app's own answer (here: its 404) belongs.
  for (const path of ["//", "//wp-content/themes/purevision/scripts/admin/uploadify/uploadify.css", "//[bad", "//host:99999/"])
    assert.notEqual(await raw(path), 500, path);
});

test("a source address leads to the files of the source and to nothing else", async () => {
  const { request } = await import("node:http"),
    { port } = site;
  // fetch() tidies "../" away before it asks, so this asks by hand.
  const raw = (path) =>
    new Promise((resolve, no) =>
      request({ port, host: "localhost", path }, async (answer) => {
        let text = "";
        for await (const part of answer) text += part;
        resolve(/root:|"name"/.test(text) ? `leaked ${path}` : answer.statusCode);
      })
        .once("error", no)
        .end(),
    );
  const id = await fork([{ path: "app/note.txt", new: "x" }]);
  for (const at of ["/_fabric/source/live/", `/_fabric/forks/${id}/_fabric/source/`])
    for (const path of [
      ".env",
      ".dev.vars",
      "%2e%2e%2f%2e%2e%2fpackage.json",
      "..%2fwrangler.jsonc",
      "app/..%2f..%2f.env",
      "%E0%A4%A",
      "%00",
      "__proto__",
      "constructor",
      "node_modules/wrangler/package.json",
    ])
      assert.equal(await raw(at + path), 404, at + path);
  // These leave /_fabric/source, so the app answers them. What counts is that no file comes with it.
  for (const path of ["../../.env", "../../../../etc/passwd", "../../../package.json"])
    assert.equal(typeof (await raw(`/_fabric/source/live/${path}`)), "number", path);
  const files = await (await site.get("/_fabric/source/live")).json(),
    body = Buffer.from(await (await site.get("/_fabric/source/live/package.json")).arrayBuffer());
  assert.equal(sha(body).toString("hex"), files["package.json"]);
});

test("the twenty-first change in a day from one network gets 429, and other networks go on", async () => {
  const from = (network, path = "/_fabric/pull-requests", body = "Words") =>
    site.post(path, body, { "cf-connecting-ip": network }).then(({ status }) => status);
  for (const [path, good] of [
    ["/_fabric/pull-requests", 201],
    ["/_fabric/inbox", 202],
  ]) {
    const answers = [];
    for (let n = 0; n < 21; n++) answers.push(await from("203.0.113.9", path));
    assert.deepEqual(answers, [...Array(20).fill(good), 429], path);
    assert.equal(await from("203.0.113.10", path), good);
  }
  // One household has a whole /64 of IPv6, so it counts as one.
  for (let n = 0; n < 20; n++) await from(`2001:db8:1:2::${n + 1}`);
  assert.equal(await from("2001:db8:1:2:ffff::1"), 429);
  assert.equal(await from("2001:db8:1:3::1"), 201);
});

test("the file with everything about someone has what the kernel keeps, and no key", async () => {
  const eve = await site.makeAccount("Eve", undefined, "203.0.113.40"),
    other = await site.makeAccount("Other", undefined, "203.0.113.41");
  const { token } = await (await eve.step("agent-create", { name: "Eve's helper" })).json(),
    json = { "content-type": "application/json" };
  const sent = await site.post(
      "/_fabric/pull-requests",
      { note: "Eve's idea", base: 1, changes: app("return new Response('eve');") },
      { ...json, authorization: `Bearer ${token}` },
    ),
    { id, statusUrl } = await sent.json();
  assert.equal(sent.status, 201);
  assert.equal((await site.post(`/_fabric/forks/${id}/_fabric/inbox`, "Hello Eve", { cookie: other.cookie, origin: site.site })).status, 202);
  assert.equal((await site.post("/_fabric/inbox", "From Eve", { authorization: `Bearer ${token}` })).status, 202);

  const take = async ({ cookie }) => (await site.get("/_fabric/account/data", { cookie })).text(),
    text = await take(eve),
    { account, kernel, mine } = JSON.parse(text);
  assert.ok(account.passkeys === 1 && mine);
  assert.deepEqual(
    kernel.passkeys.map(({ id }) => id),
    [eve.key.id],
  );
  assert.deepEqual(
    kernel.agents.map(({ name, revoked }) => [name, revoked]),
    [["Eve's helper", null]],
  );
  assert.deepEqual(
    kernel.forks.map((fork) => [fork.id, fork.note, fork.status, fork.agent]),
    [[id, "Eve's idea", "open", "Eve's helper"]],
  );
  assert.deepEqual([kernel.messages.sent.map(({ body }) => body), kernel.messages.received.map(({ body }) => body)], [["From Eve"], ["Hello Eve"]]);
  assert.ok(!text.includes(token) && !text.includes(statusUrl.split("/").at(-1)) && !/public_?key|token|conversation/i.test(JSON.stringify(kernel)));
  const theirs = JSON.parse(await take(other)).kernel;
  // Other wrote from the browser, where a message has no name on it. So the site can't tell that it is Other's.
  assert.deepEqual([theirs.forks, theirs.agents, theirs.messages], [[], [], { sent: [], received: [] }]);
  // The same file can come back.
  assert.equal((await eve.step("import", JSON.parse(text))).status, 200);
});
