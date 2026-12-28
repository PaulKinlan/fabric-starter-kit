import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { heading, sha, startSite, UUID_RE } from "./harness.mjs";

const app = await startSite({ vars: { REQUIRE_ACCOUNT_TO_PUBLISH: "no" } });
after(app.stop);
const { port, site, folder, get, post, live, pull, offer } = app;
const admin = await app.setUp(),
  { cookie } = admin,
  owner = admin.form;
const agent = await app.makeAgent(admin);
const tool = (name, args = {}, key = agent) => app.tool(name, args, key);
const source = (path) => get(`/_fabric/source/live/${path}`).then((answer) => answer.text());
const currentHeading = async () => /<h1>[^<]*<\/h1>/.exec(await source("app/page.html"))[0];

test("a fork runs after the owner's yes, on its own data, and new code asks again", async () => {
  const base = await live(),
    old = await currentHeading();
  const { id, statusUrl } = await offer(heading(old, "<h1>My fork</h1>"), "A test", base);
  const plants = /aria-label="\d+ plants"/.exec(await (await get("/")).text())[0];
  assert.match(id, UUID_RE, "fork/PR IDs must be strong UUIDv4 GUIDs");
  assert.equal((await get("/_fabric/pull-requests/1")).status, 404, "guessable integer PR ID returns 404");
  assert.equal((await get("/_fabric/forks/1/")).status, 404, "guessable integer fork ID returns 404");
  assert.equal((await get("/_fabric/changes/1")).status, 404, "guessable integer change ID returns 404");
  const at = `/_fabric/forks/${id}/`;
  assert.equal((await get(at)).status, 404);
  assert.equal((await owner("pull", { id, action: "run", revision: "0".repeat(64) })).status, 409, "only the code the owner saw");
  assert.equal((await owner("pull", { id, action: "run", revision: (await pull(id)).revision })).status, 303);
  const fork = await get(at),
    body = await fork.text();
  assert.match(body, /<h1>My fork/);
  assert.match(body, new RegExp(`<base href="${at}">`));
  assert.match(fork.headers.get("content-security-policy"), /^sandbox allow-scripts allow-forms; default-src http/);
  assert.equal((await post(`${at}plant`, "")).status, 303);
  assert.match(await (await get(at)).text(), /aria-label="1 plants"/);
  assert.match(await (await get("/")).text(), new RegExp(plants), "the live app has none of it");
  const update = await post(new URL(statusUrl).pathname, { note: "Other code", base, changes: heading(old, "<h1>Swapped</h1>") });
  assert.equal(update.status, 201);
  assert.equal((await get(at)).status, 404, "swapped code doesn't run");
});

test("the app's code reaches nothing", async () => {
  const code = `export default { async fetch(request, given) {
    const net = await fetch("https://example.com/").then(() => "network", () => "none");
    return new Response(JSON.stringify({ net, given: Object.keys(given), cookie: request.headers.get("cookie"), auth: request.headers.get("authorization") }), { headers: { "set-cookie": "fabric_session=x; Path=/", "content-security-policy": "x" } });
  } }`;
  const { text } = await tool("make_fork", { note: "Look around", base: await live(), changes: [{ path: "app/index.js", new: code }] }),
    { id } = JSON.parse(text);
  const response = await get(`/_fabric/forks/${id}/`, { cookie, authorization: "Bearer x" });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.match(response.headers.get("content-security-policy"), /^sandbox/);
  assert.deepEqual(await response.json(), { net: "none", given: ["store", "user", "mine", "tell"], cookie: null, auth: null });
});

test("an agent can make forks and answer, but not publish", async () => {
  const names = (
    await (
      await post(
        "/_fabric/admin/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { authorization: `Bearer ${agent}`, "content-type": "application/json" },
      )
    ).json()
  ).result.tools.map(({ name }) => name);
  assert.ok(names.includes("make_fork") && !names.includes("publish") && !names.includes("merge_pull_request"));
  const before = await live();
  assert.equal((await tool("publish", { note: "x", base: before, changes: heading("Anyone can plant", "Eve") })).isError, true);
  assert.equal(await live(), before);
});

test("a merge keeps both sides, and refuses the same lines", async () => {
  const base = await live(),
    old = await currentHeading(),
    css = await source("app/style.css");
  const oldHeight = /min-height: \d+px/.exec(css)[0],
    newHeight = oldHeight === "min-height: 200px" ? "min-height: 240px" : "min-height: 200px";
  const a = await offer(heading(old, "<h1>One</h1>"), "A test", base),
    b = await offer(heading(old, "<h1>Two</h1>"), "A test", base);
  const c = await offer([{ path: "app/style.css", old: oldHeight, new: newHeight }], "A test", base);
  const merge = async ({ id }) => (await owner("pull", { id, action: "merge", revision: (await pull(id)).revision, answer: "Thanks" })).status;
  assert.equal(await merge(a), 303);
  assert.equal(await merge(b), 409);
  assert.equal(await merge(c), 303);
  assert.equal(await live(), base + 2);
  assert.match(await (await get("/")).text(), /<h1>One/);
  const status = await (await fetch(a.statusUrl)).json();
  assert.deepEqual([status.status, status.version, status.answer], ["merged", String(base + 1), "Thanks"]);
});

test("broken code and changes to the kernel don't go live", async () => {
  const previous = await live(),
    old = await currentHeading();
  const valid = await offer(heading(old, `<h1>Valid base ${previous + 1}</h1>`), "A valid base", previous);
  assert.equal((await owner("pull", { id: valid.id, action: "merge", revision: (await pull(valid.id)).revision })).status, 303);
  const base = await live();
  assert.equal(base, previous + 1);
  const publish = (changes) => post("/_fabric/admin/publish", { base, note: "x", changes }, { cookie, origin: site });
  assert.equal((await publish([{ path: "app/index.js", new: "export default {" }])).status, 422);
  assert.equal((await publish([{ path: "app/index.js", new: "export default { fetch() { throw new Error('no') } }" }])).status, 422);
  assert.equal((await publish([{ path: "kernel/worker.ts", new: "" }])).status, 409);
  assert.equal(
    (await post("/_fabric/admin/publish", { base: base - 1, note: "x", changes: heading("Anyone can plant", "Old") }, { cookie, origin: site })).status,
    409,
  );
  assert.equal(await live(), base);
  assert.equal((await get("/")).status, 200);
});

test("undo takes back one version and keeps the ones after it", async () => {
  const base = await live(),
    old = await currentHeading(),
    css = await source("app/style.css");
  const oldHeight = /min-height: \d+px/.exec(css)[0],
    newHeight = oldHeight === "min-height: 200px" ? "min-height: 240px" : "min-height: 200px";
  const first = await offer(heading(old, `<h1>Undo ${base + 1}</h1>`), "Undo target", base);
  const later = await offer([{ path: "app/style.css", old: oldHeight, new: newHeight }], "Later work", base);
  for (const change of [first, later])
    assert.equal((await owner("pull", { id: change.id, action: "merge", revision: (await pull(change.id)).revision })).status, 303);
  const into = join(folder, "undo-clone");
  execFileSync("git", ["clone", "-q", site, into]);
  assert.equal((await owner("undo", { id: base + 1 })).status, 303);
  assert.ok((await (await get("/")).text()).includes(old));
  assert.match(await source("app/style.css"), new RegExp(newHeight));
  execFileSync("git", ["-C", into, "pull", "-q", "--ff-only"]);
  assert.match(readFileSync(join(into, "app/style.css"), "utf8"), new RegExp(newHeight));
});

test("anyone can open an old version, see what it changed and run it", async () => {
  const base = await live(),
    old = await currentHeading();
  const made = await offer(heading(old, `<h1>Version ${base + 1}</h1>`), "A version to inspect", base);
  assert.equal((await owner("pull", { id: made.id, action: "merge", revision: (await pull(made.id)).revision })).status, 303);
  const list = await (await get("/_fabric/versions")).json(),
    now = await live(),
    id = base + 1;
  assert.equal(list[0].id, now);
  const second = await (await get(`/_fabric/versions/${id}`)).json(),
    files = await (await get(`/_fabric/source/${id}`)).json();
  assert.equal(second.id, id);
  assert.ok(Object.keys(second.diff).length > 0);
  for (const [path, text] of Object.entries(second.app)) assert.equal(sha(text).toString("hex"), files[path], path);
  assert.ok(Object.keys(second.app).every((path) => path.startsWith("app/")));
  const page = await get(`/_fabric/versions/${id}`, { accept: "text/html" });
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(await page.text(), new RegExp(`/_fabric/try#version=${id}`));
  for (const none of ["0", "-1", "1.5", "x", String(now + 1), `${id}/more`]) assert.equal((await get(`/_fabric/versions/${none}`)).status, 404, none);
});

test("a page that asks again gets nothing when nothing changed", async () => {
  const css = await get("/_fabric/browser/style.css");
  assert.equal((await get("/_fabric/browser/style.css", { "if-none-match": `W/${css.headers.get("etag")}` })).status, 304);
  assert.equal((await get("/_fabric/browser/try.js", { "if-none-match": css.headers.get("etag") })).status, 200);

  const { id } = JSON.parse(
      (await tool("make_fork", { note: "Asked for", base: await live(), changes: heading(await currentHeading(), "<h1>Asked for</h1>") })).text,
    ),
    at = `/_fabric/pull-requests/${id}`;
  const first = await get(at);
  assert.ok((await first.json()).app["app/index.js"]);
  assert.equal((await get(at, { "if-none-match": first.headers.get("etag") })).status, 304);
  await owner("pull", { id, action: "stop" });
  const second = await get(at, { "if-none-match": first.headers.get("etag") });
  assert.equal((await second.json()).running, false, "it stopped, so the answer is another one");
  await owner("pull", { id, action: "close", answer: "No" });
  assert.equal((await get(at, { "if-none-match": second.headers.get("etag") })).status, 200);
});

// A page that listens: what it heard, and a way to wait for the next one.
const listen = (path, topics) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`${site.replace("http", "ws")}${path}?${new URLSearchParams(topics.map((topic) => ["topic", topic]))}`),
      heard = [],
      waiting = [];
    socket.onmessage = ({ data }) => {
      const next = waiting.shift();
      if (next) next(data);
      else heard.push(data);
    };
    socket.onopen = () =>
      resolve({
        socket,
        heard,
        next: () =>
          heard.length
            ? Promise.resolve(heard.shift())
            : new Promise((resolve, reject) => {
                const late = setTimeout(() => reject(new Error("Nothing came")), 5000);
                waiting.push((data) => {
                  clearTimeout(late);
                  resolve(data);
                });
              }),
        closed: new Promise((resolve) => {
          socket.onclose = ({ code }) => resolve(code);
        }),
      });
    socket.onerror = () => reject(new Error("It didn't open"));
  });

test("what the app tells reaches the pages that listen, and only those of the same copy", async () => {
  assert.match(await (await get("/")).text(), /window\.fabric = \{/);
  assert.equal((await get("/_fabric/listen?topic=plants")).status, 426);
  for (const bad of [[], ["a b"], ["x".repeat(65)], Array.from({ length: 9 }, (_, i) => `t${i}`)])
    await assert.rejects(listen("/_fabric/listen", bad), undefined, JSON.stringify(bad));
  const page = await listen("/_fabric/listen", ["plants", "other"]),
    elsewhere = await listen("/_fabric/listen", ["weather"]);
  assert.equal((await post("/plant", "")).status, 303);
  assert.equal(await page.next(), '["plants",null]');
  page.socket.send("ping");
  assert.equal(await page.next(), "pong");

  // A fork tells its own pages. What it sends too much of or too long fails there, and pages of a fork that stops are let go.
  const code = `export default { async fetch(request, { tell }) { const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/tell") tell("plants", { words: searchParams.get("words") });
    if (pathname === "/long") tell("plants", "x".repeat(3000));
    if (pathname === "/many") for (let i = 0; i < 11; i++) tell("plants", i);
    if (pathname === "/broken") { tell("plants", "before it failed"); throw new Error("No"); }
    return new Response("ok"); } }`;
  const { id } = JSON.parse((await tool("make_fork", { note: "Tells", base: await live(), changes: [{ path: "app/index.js", new: code }] })).text),
    at = `/_fabric/forks/${id}`;
  const visitor = await listen(`${at}/_fabric/listen`, ["plants"]);
  assert.equal((await get(`${at}/tell?words=${encodeURIComponent("<b>é")}`)).status, 200);
  assert.equal(await visitor.next(), '["plants",{"words":"<b>é"}]');
  for (const path of ["long", "many", "broken"]) assert.equal((await get(`${at}/${path}`)).status, 500, path);
  assert.deepEqual([page.heard, elsewhere.heard, visitor.heard], [[], [], []]);
  assert.match((await get(`${at}/`)).headers.get("content-security-policy"), new RegExp(`connect-src [^;]*ws://localhost:${port}${at}/ `));
  await owner("pull", { id, action: "stop" });
  for (let i = 0; i < 50 && visitor.socket.readyState < WebSocket.CLOSING; i++) await new Promise((resolve) => setTimeout(resolve, 20)); // `wrangler dev` takes long to finish it.
  assert.ok(visitor.socket.readyState >= WebSocket.CLOSING, "the pages of a fork that stopped are let go");
  await assert.rejects(listen(`${at}/_fabric/listen`, ["plants"]));

  // Pages only listen.
  page.socket.send("hello");
  assert.equal(await page.closed, 1008);
  elsewhere.socket.close();
});
