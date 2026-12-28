// The whole site, on `wrangler dev` with an empty database: what a stranger, the owner and the owner's agent can do.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gzipSync, inflateSync } from "node:zlib";
import { checkSite } from "../scripts/check-site.mjs";

const port = 20_000 + Math.floor(Math.random() * 20_000), site = `http://localhost:${port}`, code = "a-setup-code-for-tests";
const folder = mkdtempSync(join(tmpdir(), "fabric-"));
let server, cookie, agent;

before(async () => {
  server = spawn("npx", ["wrangler", "dev", "--port", String(port), "--persist-to", folder, "--var", `SETUP_CODE:${code}`, "--var", "REQUIRE_ACCOUNT_TO_PUBLISH:no", "--show-interactive-dev-session=false"], { detached: true, stdio: "ignore", env: { ...process.env, APP_FOLDER: "examples/garden" } });
  for (let i = 0; i < 90; i++) {
    if (await fetch(`${site}/_fabric`).then((r) => r.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("wrangler dev didn't start");
});
after(() => process.kill(-server.pid));

const get = (path, headers = {}) => fetch(site + path, { headers, redirect: "manual" });
const post = (path, body, headers = {}) => fetch(site + path, { method: "POST", redirect: "manual", headers, body: typeof body === "string" || body instanceof URLSearchParams ? body : JSON.stringify(body) });
const owner = async (path, fields) => post(`/_fabric/admin/${path}`, new URLSearchParams(fields), { cookie: await ownerIn(), origin: site });
const offer = async (changes, note = "A test", base = 1) => (await post("/_fabric/pull-requests", { note, base, changes })).json();
const pull = async (id) => (await get(`/_fabric/pull-requests/${id}`)).json();
const live = async () => Number((await (await get("/_fabric", { accept: "application/json" })).json()).version);
const tool = async (name, args = {}, key) => {
  key ??= await agentIn();
  const { result } = await (await post("/_fabric/admin/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { authorization: `Bearer ${key}`, "content-type": "application/json" })).json();
  return { ...result, text: result.content[0].text };
};
const heading = (old, words) => [{ path: "app/page.html", old, new: words }];

// Whatever is in app/. Once it isn't the blank page any more, the tests leave out what only that page says.
const ownApp = readdirSync("app", { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `${entry.parentPath}/${entry.name}`).map((path) => ({ path, new: readFileSync(path, "utf8") }));
const isBlank = existsSync("app/copy.txt");

// Passkeys in software: what a phone would answer.
const sha = (data) => createHash("sha256").update(data).digest(), b64 = (data) => Buffer.from(data).toString("base64url");
const said = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: site, crossOrigin: false }));
const makePasskey = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), credential = randomBytes(16);
  const created = (challenge) => {
    const { x, y } = publicKey.export({ format: "jwk" });
    const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(x, "base64url"), Buffer.from("225820", "hex"), Buffer.from(y, "base64url")]);
    const data = Buffer.concat([sha("localhost"), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, 16]), credential, cose]);
    const attestation = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a0686175746844617461", "hex"), Buffer.from([0x58, data.length]), data]);
    return { id: b64(credential), rawId: b64(credential), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(said("webauthn.create", challenge)), attestationObject: b64(attestation) } };
  };
  let counter = 0;
  const signed = (challenge) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++counter, 0);
    const data = Buffer.concat([sha("localhost"), Buffer.from([0x05]), count]), client = said("webauthn.get", challenge);
    return { id: b64(credential), rawId: b64(credential), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(sign("sha256", Buffer.concat([data, sha(client)]), privateKey)) } };
  };
  return { created, signed };
};
const ownerKey = makePasskey(), samKey = makePasskey();
const step = (name, body, origin = site) => post(`/_fabric/admin/sign-in/${name}`, body, { origin });

// What a test needs, made on the spot, so any one test below runs on its own
// (node --test --test-name-pattern) and the whole file still runs in order.
const accountPost = (name, body, headers = {}) => post(`/_fabric/account/${name}`, body, { origin: site, "content-type": "application/json", ...headers });
const session = (response) => response.headers.get("set-cookie").split(";")[0];
const form = async (cookie) => {
  const html = await (await get("/", { cookie })).text();
  return /name="fabric-ticket" value="([0-9a-f]{64})"/.exec(html)?.[1]
    ?? /request\.headers\.set\("fabric-ticket",\s*"([0-9a-f]{64})"\)/.exec(html)?.[1];
};
const plant = (cookie, ticket) => post("/plant", new URLSearchParams(ticket ? { "fabric-ticket": ticket } : {}), { cookie, origin: "null" });

// The owner's session: with the setup code while the site is fresh, otherwise by signing in with the passkey above.
const ownerIn = async () => {
  if (cookie) return cookie;
  const made = await step("new-options", { code, name: "Pat" });
  if (made.status === 200) {
    const { options, id } = await made.json();
    assert.equal((await step("new", { code, id, response: ownerKey.created(options.challenge) })).status, 200);
  } else assert.equal(made.status, 403, "an owner is already here; the setup code works once");
  const again = await (await step("options", {})).json(), entered = await step("check", { id: again.id, response: ownerKey.signed(again.options.challenge) });
  assert.equal(entered.status, 200);
  cookie = entered.headers.getSetCookie().find((c) => c.startsWith("fabric_session=")).split(";")[0];
  return cookie;
};

// A key for the owner's agent, minted here if no test minted one yet.
const agentIn = async () => {
  if (agent) return agent;
  const page = await (await owner("agent", { name: "Pat's agent" })).text();
  agent = /fabric_[\w-]+/.exec(page)[0];
  return agent;
};

// A visitor's account of their own: a passkey, a session, and a name no other test used.
let visitors = 0;
const visitor = async (name = `Vic ${++visitors} ${randomBytes(4).toString("hex")}`) => {
  const key = makePasskey();
  const { options, id } = await (await accountPost("new-options", { name })).json();
  const made = await accountPost("new", { id, response: key.created(options.challenge) });
  assert.equal(made.status, 200);
  const cookie = session(made), mine = JSON.parse(await (await get("/_fabric/account/data", { cookie })).text()).account;
  return { name: mine.name, id: mine.id, key, cookie };
};

// A file as it is live now, and a merge that replaces it whole from the live version,
// so it applies whatever ran before. Returns the version it made, for undo.
const liveFile = async (path) => (await get(`/_fabric/source/live/${path}`)).text();
const mergeWhole = async (path, turn) => {
  const sent = await offer([{ path, new: turn(await liveFile(path)) }], "A test", await live());
  assert.equal((await owner("pull", { id: sent.id, action: "merge", revision: (await pull(sent.id)).revision })).status, 303);
  return Number((await (await fetch(sent.statusUrl)).json()).version);
};

// How many people have an account, read off the owner page.
const peopleCount = async () => Number(/(\d+) pe(?:ople have|rson has)/.exec(await (await get("/_fabric/admin", { cookie: await ownerIn() })).text())[1]);

test("a stranger can find and read the source, and every hash is right", async () => {
  const front = await get("/");
  assert.equal((await fetch(site, { method: "HEAD" })).status, 200);
  assert.match(front.headers.get("link"), /rel="fabric"/);
  assert.match(await front.text(), /<base href="\/">/);
  assert.match(await (await get("/llms.txt")).text(), /_fabric\/pull-requests/);
  const about = await (await get("/_fabric", { accept: "application/json" })).json(), files = await (await get(about.source)).json();
  assert.equal(about.protocol, "https://fabric.stevekrouse.com/protocol");
  for (const path of ["app/index.js", "kernel/worker.ts", "AGENTS.md", "skills/fabric/SKILL.md", ".gitignore"]) assert.equal(sha(Buffer.from(await (await get(`/_fabric/source/live/${path}`)).arrayBuffer())).toString("hex"), files[path], path);
  assert.match((await get("/_fabric/source/live/app/page.html")).headers.get("content-type"), /text\/plain/);
  assert.equal((await get("/_fabric/source/live/.dev.vars")).status, 404);
  const icoFallback = await get("/favicon.ico");
  assert.equal(icoFallback.status, 302);
  assert.match(icoFallback.headers.get("location"), /\/_fabric\/browser\/favicon\.svg$/);
});

test("the site is a Git remote", () => {
  const into = join(folder, "clone");
  execFileSync("git", ["clone", "-q", site, into]);
  execFileSync("git", ["-C", into, "fsck", "--strict"], { stdio: "pipe" });
  assert.equal(readFileSync(join(into, "app/index.js"), "utf8"), readFileSync("examples/garden/index.js", "utf8"));
});

test("nobody gets in without the setup code or the passkey", async () => {
  assert.equal((await get("/_fabric/admin")).status, 401);
  assert.equal((await post("/_fabric/admin/undo", "id=2", { origin: site })).status, 401);
  assert.equal((await post("/_fabric/admin/mcp", { id: 1 }, { "content-type": "application/json" })).status, 401);
  assert.equal((await step("new-options", { code: "wrong", name: "Eve" })).status, 403);
  assert.equal((await step("new-options", { code, name: "Eve" }, "https://evil.example")).status, 403);
});

test("the owner makes a passkey once, and signs in with it", async () => {
  const { options, id } = await (await step("new-options", { code, name: "Pat" })).json();
  assert.equal((await step("new", { code, id, response: ownerKey.created(options.challenge) })).status, 200);
  assert.equal((await step("new-options", { code, name: "Eve" })).status, 403, "a code works once");
  const again = await (await step("options", {})).json(), answer = ownerKey.signed(again.options.challenge);
  const entered = await step("check", { id: again.id, response: answer });
  assert.equal(entered.status, 200);
  const setCookies = entered.headers.getSetCookie();
  const adminCookieHeader = setCookies.find((c) => c.startsWith("fabric_session="));
  const accountCookieHeader = setCookies.find((c) => c.startsWith("fabric_account="));
  assert.match(adminCookieHeader ?? "", /Path=\/_fabric\/admin; HttpOnly; SameSite=Strict/);
  assert.match(accountCookieHeader ?? "", /Path=\/; HttpOnly; SameSite=Lax/);
  cookie = adminCookieHeader.split(";")[0];
  let ownerAcct = accountCookieHeader.split(";")[0];
  assert.equal((await step("check", { id: again.id, response: answer })).status, 400, "an answer works once");
  assert.match(await (await get("/_fabric/admin", { cookie })).text(), /Signed in as <strong>Pat/);
  assert.match(await (await get("/", { cookie: ownerAcct })).text(), /Your account, Pat/);
  const ownerAcctPage = await (await get("/_fabric/account", { cookie: ownerAcct })).text();
  assert.match(ownerAcctPage, /Account ID: <code>[0-9a-f-]{36}<\/code>/i);
  assert.match(ownerAcctPage, /Pat/);
  assert.equal((await get("/_fabric/admin", { cookie: ownerAcct })).status, 401, "account cookie alone never grants admin");

  // Owner passkey also works directly on /_fabric/account sign-in.
  assert.ok((await (await get("/_fabric/admin")).text()).includes("Moved this site from another domain?"));
  const acctOpts1 = await (await accountPost("options", {})).json();
  const acctIn1 = await accountPost("check", { id: acctOpts1.id, response: ownerKey.signed(acctOpts1.options.challenge) });
  assert.equal(acctIn1.status, 200);
  ownerAcct = acctIn1.headers.get("set-cookie").split(";")[0];
  assert.match(await (await get("/", { cookie: ownerAcct })).text(), /Your account, Pat/);

  // Sole owner cannot self-delete via /_fabric/account/delete without adopting another owner first.
  assert.equal((await accountPost("delete", {}, { cookie: ownerAcct })).status, 409);

  const page = await (await owner("agent", { name: "Pat's agent" })).text();
  agent = /fabric_[\w-]+/.exec(page)[0];
});

test("the owner's forms only work from the owner's page", async () => {
  const admin = await ownerIn();
  for (const origin of ["null", "https://evil.example"]) assert.equal((await post("/_fabric/admin/undo", "id=1", { cookie: admin, origin })).status, 403);
  assert.equal((await post("/_fabric/admin/undo", "id=1", { cookie: admin })).status, 403);
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test("a fork runs after the owner's yes, on its own data, and new code asks again", async () => {
  const { id, statusUrl } = await offer(heading("<h1>A shared garden</h1>", "<h1>My fork</h1>"));
  assert.match(id, UUID_RE, "fork/PR IDs must be strong UUIDv4 GUIDs");
  assert.equal((await get("/_fabric/pull-requests/1")).status, 404, "guessable integer PR ID returns 404");
  assert.equal((await get("/_fabric/forks/1/")).status, 404, "guessable integer fork ID returns 404");
  assert.equal((await get("/_fabric/changes/1")).status, 404, "guessable integer change ID returns 404");
  const at = `/_fabric/forks/${id}/`;
  assert.equal((await get(at)).status, 404);
  assert.equal((await owner("pull", { id, action: "run", revision: "0".repeat(64) })).status, 409, "only the code the owner saw");
  assert.equal((await owner("pull", { id, action: "run", revision: (await pull(id)).revision })).status, 303);
  const fork = await get(at), body = await fork.text();
  assert.match(body, /<h1>My fork/);
  assert.match(body, new RegExp(`<base href="${at}">`));
  assert.match(fork.headers.get("content-security-policy"), /^sandbox allow-scripts allow-forms; default-src http/);
  assert.equal((await post(`${at}plant`, "")).status, 303);
  assert.match(await (await get(at)).text(), /aria-label="1 plants"/);
  assert.match(await (await get("/")).text(), /aria-label="0 plants"/, "the live app has none of it");
  const update = await post(new URL(statusUrl).pathname, { note: "Other code", base: 1, changes: heading("<h1>A shared garden</h1>", "<h1>Swapped</h1>") });
  assert.equal(update.status, 201);
  assert.equal((await get(at)).status, 404, "swapped code doesn't run");
});

test("the app's code reaches nothing", async () => {
  const code = `export default { async fetch(request, given) {
    const net = await fetch("https://example.com/").then(() => "network", () => "none");
    return new Response(JSON.stringify({ net, given: Object.keys(given), cookie: request.headers.get("cookie"), auth: request.headers.get("authorization") }), { headers: { "set-cookie": "fabric_session=x; Path=/", "content-security-policy": "x" } });
  } }`;
  const { text } = await tool("make_fork", { note: "Look around", base: 1, changes: [{ path: "app/index.js", new: code }] }), { id } = JSON.parse(text);
  const response = await get(`/_fabric/forks/${id}/`, { cookie: await ownerIn(), authorization: "Bearer x" });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.match(response.headers.get("content-security-policy"), /^sandbox/);
  assert.deepEqual(await response.json(), { net: "none", given: ["store", "user", "mine", "tell"], cookie: null, auth: null });
});

test("an agent can make forks and answer, but not publish", async () => {
  const names = (await (await post("/_fabric/admin/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${await agentIn()}`, "content-type": "application/json" })).json()).result.tools.map(({ name }) => name);
  assert.ok(names.includes("make_fork") && !names.includes("publish") && !names.includes("merge_pull_request"));
  const was = await live();
  assert.equal((await tool("publish", { note: "x", base: 1, changes: heading("Anyone can plant", "Eve") })).isError, true);
  assert.equal(await live(), was);
});

test("a merge keeps both sides, and refuses the same lines", async () => {
  const was = await live();
  const a = await offer(heading("<h1>A shared garden</h1>", "<h1>One</h1>")), b = await offer(heading("<h1>A shared garden</h1>", "<h1>Two</h1>"));
  const c = await offer([{ path: "app/style.css", old: "min-height: 160px", new: "min-height: 200px" }]);
  const merge = async ({ id }) => (await owner("pull", { id, action: "merge", revision: (await pull(id)).revision, answer: "Thanks" })).status;
  assert.equal(await merge(a), 303);
  assert.equal(await merge(b), 409);
  assert.equal(await merge(c), 303);
  assert.equal(await live(), was + 2);
  assert.match(await (await get("/")).text(), /<h1>One/);
  const status = await (await fetch(a.statusUrl)).json();
  assert.deepEqual([status.status, status.version, status.answer], ["merged", String(was + 1), "Thanks"]);
  // Leave the garden as it was, so a test after this one sees the version it expects.
  assert.equal((await owner("undo", { id: was + 2 })).status, 303);
  assert.equal((await owner("undo", { id: was + 1 })).status, 303);
  assert.doesNotMatch(await (await get("/")).text(), /<h1>One/);
  assert.match(await (await get("/_fabric/source/live/app/style.css")).text(), /min-height: 160px/);
});

test("broken code and changes to the kernel don't go live", async () => {
  let was = await live();
  if (was < 2) await mergeWhole("app/style.css", (text) => `${text}\n/* a stale base */`); // There has to be an older version to publish onto wrongly.
  was = await live();
  const publish = async (changes, base = was) => post("/_fabric/admin/publish", { base, note: "x", changes }, { cookie: await ownerIn(), origin: site });
  assert.equal((await publish([{ path: "app/index.js", new: "export default {" }])).status, 422);
  assert.equal((await publish([{ path: "app/index.js", new: "export default { fetch() { throw new Error('no') } }" }])).status, 422);
  assert.equal((await publish([{ path: "kernel/worker.ts", new: "" }])).status, 409);
  assert.equal((await publish([{ path: "app/style.css", new: `${await liveFile("app/style.css")}\n/* stale */` }], was - 1)).status, 409);
  assert.equal(await live(), was);
  assert.equal((await get("/")).status, 200);
});

test("undo takes back one version and keeps the ones after it", async () => {
  const marker = `/* undo-me ${randomBytes(4).toString("hex")} */`;
  const first = await mergeWhole("app/style.css", (text) => `${text}\n${marker}`);
  const second = await mergeWhole("app/page.html", (text) => text.replace(/<h1>[^<]*</, "<h1>Undid one<"));
  assert.equal((await owner("undo", { id: first })).status, 303);
  assert.ok(!(await (await get("/_fabric/source/live/app/style.css")).text()).includes(marker), "the first version's change is gone");
  assert.match(await (await get("/")).text(), /<h1>Undid one/, "a later version's change stays");
  const into = join(folder, "clone-undo");
  execFileSync("git", ["clone", "-q", site, into]);
  assert.ok(!readFileSync(join(into, "app/style.css"), "utf8").includes(marker));
  assert.equal((await owner("undo", { id: second })).status, 303);
  assert.doesNotMatch(await (await get("/")).text(), /Undid one/, "and the site is as it was");
});

test("anyone can open an old version, see what it changed and run it", async () => {
  if ((await (await get("/_fabric/versions")).json()).length < 2) await mergeWhole("app/style.css", (text) => `${text}\n/* an older version */`);
  const list = await (await get("/_fabric/versions")).json(), now = await live();
  assert.equal(list[0].id, now);
  const second = await (await get("/_fabric/versions/2")).json(), files = await (await get("/_fabric/source/2")).json();
  assert.equal(second.id, 2);
  assert.ok(Object.keys(second.diff).length > 0);
  for (const [path, text] of Object.entries(second.app)) assert.equal(sha(text).toString("hex"), files[path], path);
  assert.ok(Object.keys(second.app).every((path) => path.startsWith("app/")));
  const page = await get("/_fabric/versions/2", { accept: "text/html" });
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(await page.text(), /\/_fabric\/try#version=2/);
  for (const none of ["0", "-1", "1.5", "x", String(now + 1), "2/more"]) assert.equal((await get(`/_fabric/versions/${none}`)).status, 404, none);
});

test("a page that asks again gets nothing when nothing changed", async () => {
  const css = await get("/_fabric/browser/style.css");
  assert.equal((await get("/_fabric/browser/style.css", { "if-none-match": `W/${css.headers.get("etag")}` })).status, 304);
  assert.equal((await get("/_fabric/browser/try.js", { "if-none-match": css.headers.get("etag") })).status, 200);

  const { id } = JSON.parse((await tool("make_fork", { note: "Asked for", base: 1, changes: heading("<h1>A shared garden</h1>", "<h1>Asked for</h1>") })).text), at = `/_fabric/pull-requests/${id}`;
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
const listen = (path, topics) => new Promise((resolve, reject) => {
  const socket = new WebSocket(`${site.replace("http", "ws")}${path}?${new URLSearchParams(topics.map((topic) => ["topic", topic]))}`), heard = [], waiting = [];
  socket.onmessage = ({ data }) => { const next = waiting.shift(); if (next) next(data); else heard.push(data); };
  socket.onopen = () => resolve({
    socket, heard,
    next: () => (heard.length ? Promise.resolve(heard.shift()) : new Promise((resolve, reject) => { const late = setTimeout(() => reject(new Error("Nothing came")), 5000); waiting.push((data) => { clearTimeout(late); resolve(data); }); })),
    closed: new Promise((resolve) => { socket.onclose = ({ code }) => resolve(code); }),
  });
  socket.onerror = () => reject(new Error("It didn't open"));
});

test("what the app tells reaches the pages that listen, and only those of the same copy", async () => {
  assert.match(await (await get("/")).text(), /window\.fabric = \{/);
  assert.equal((await get("/_fabric/listen?topic=plants")).status, 426);
  for (const bad of [[], ["a b"], ["x".repeat(65)], Array.from({ length: 9 }, (_, i) => `t${i}`)]) await assert.rejects(listen("/_fabric/listen", bad), undefined, JSON.stringify(bad));
  const page = await listen("/_fabric/listen", ["plants", "other"]), elsewhere = await listen("/_fabric/listen", ["weather"]);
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
  const { id } = JSON.parse((await tool("make_fork", { note: "Tells", base: 1, changes: [{ path: "app/index.js", new: code }] })).text), at = `/_fabric/forks/${id}`;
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

test("a request can't make the site unpack or read without end", async () => {
  assert.equal((await fetch(`${site}/git-upload-pack`, { method: "POST", headers: { "content-encoding": "gzip" }, body: gzipSync(Buffer.alloc(30_000_000)) })).status, 413);
  assert.equal((await fetch(`${site}/git-upload-pack`, { method: "POST", headers: { "content-encoding": "gzip" }, body: "not gzip" })).status, 400);
  assert.equal((await fetch(`${site}/git-upload-pack`, { method: "POST", body: Buffer.alloc(300_000, "0") })).status, 413);
  for (const path of ["/_fabric/source/live/%E0%A4%A", "/_fabric/source/live/%"]) assert.equal((await get(path)).status, 404, path);
});

test("the inbox carries a conversation", async () => {
  const fabricText = await (await get("/_fabric", { accept: "text/plain" })).text();
  assert.match(fabricText, /no webhook or email.*If-None-Match/i);
  const sent = await post("/_fabric/inbox", "Is this <b>on</b>?"), at = new URL(sent.headers.get("location")).pathname;
  assert.equal(sent.status, 202);
  assert.match(await sent.text(), /If-None-Match/);
  assert.equal((await get(at)).status, 202);
  assert.match((await tool("read_inbox")).text, /Is this <b>on/);
  await tool("reply", { conversation: at.split("/").pop(), body: "Yes" });
  const answered = await get(at);
  assert.equal(answered.status, 200);
  assert.match(await answered.text(), /Pat's agent: Yes/);
  assert.equal((await get(at, { "if-none-match": answered.headers.get("etag") })).status, 304);
  const page = await (await get("/_fabric/admin", { cookie: await ownerIn() })).text();
  assert.ok(page.includes("&#60;b&#62;on") && !page.includes("<b>on"));
});

test("an agent without an account makes an app, and app/ runs", async () => {
  const sent = await post("/_fabric/forks", { note: "A blank page", changes: ownApp }), made = await sent.json();
  assert.equal(sent.status, 201);
  assert.equal(made.url, `${site}/_fabric/try#change=${made.id}`);
  assert.equal(made.gitUrl, `${site}/_fabric/git/forks/${made.id}`);
  const forkCloneDir = join(folder, "fork-clone");
  execFileSync("git", ["clone", "-q", made.gitUrl, forkCloneDir]);
  execFileSync("git", ["-C", forkCloneDir, "fsck", "--strict"], { stdio: "pipe" });
  assert.equal(readFileSync(join(forkCloneDir, "app/index.js"), "utf8"), readFileSync("app/index.js", "utf8"));
  const tryHtml = await (await get("/_fabric/try")).text();
  assert.ok(tryHtml.includes('id="git-bar"') && tryHtml.includes('id="git-url"'), "/_fabric/try shows git clone bar");
  assert.ok(tryHtml.includes('id="file-list"') && tryHtml.includes('id="active-file"') && tryHtml.includes('id="fork"'), "/_fabric/try renders 3-column IDE");
  assert.ok(!tryHtml.includes('<select name="path">'), "/_fabric/try replaces select dropdown with file list");
  const changeHtml = await (await get(`/_fabric/changes/${made.id}`)).text();
  assert.ok(changeHtml.includes(`git clone ${site}/_fabric/git/forks/${made.id}`), "change page shows fork git clone command");
  assert.ok(changeHtml.includes(`/_fabric/run/${made.id}`), "change page links to fullscreen runner");

  // Fullscreen runner, per-fork /_fabric, and fork deploy page.
  const runRes = await get(`/_fabric/run/${made.id}`);
  assert.equal(runRes.status, 200);
  assert.equal(runRes.headers.get("link"), `</_fabric/forks/${made.id}/_fabric>; rel="fabric"`);
  const runHtml = await runRes.text();
  assert.ok(runHtml.includes("/_fabric/browser/run.js"));
  assert.ok(runHtml.includes("allow-popups-to-escape-sandbox"));
  const forkFabJson = await (await get(`/_fabric/forks/${made.id}/_fabric`, { accept: "application/json" })).json();
  assert.equal(forkFabJson.starterKit.forkId, made.id);
  assert.equal(forkFabJson.source, `/_fabric/forks/${made.id}/_fabric/source`);
  assert.equal(forkFabJson.inbox, `/_fabric/forks/${made.id}/_fabric/inbox`);
  const tryDeployHtml = await (await get("/_fabric/try")).text();
  assert.ok(tryDeployHtml.includes("Fork / Deploy"), "top nav labels /_fabric/fork as Fork / Deploy");
  assert.ok(tryDeployHtml.includes('id="deploy-it"'), "/_fabric/try visiting bar includes Deploy button");
  assert.ok(tryDeployHtml.includes('id="git-deploy"'), "/_fabric/try git bar includes Deploy button");
  const forkFabText = await (await get(`/_fabric/forks/${made.id}/_fabric`)).text();
  assert.match(forkFabText, /git clone /);
  assert.match(forkFabText, /If-None-Match/);
  const forkManifest = await (await get(forkFabJson.source)).json();
  const forkIndexRes = await get(`${forkFabJson.source}/app/index.js`);
  const forkIndexBytes = Buffer.from(await forkIndexRes.arrayBuffer());
  assert.equal(sha(forkIndexBytes).toString("hex"), forkManifest["app/index.js"]);
  assert.match(forkIndexRes.headers.get("content-type"), /text\/plain/);
  assert.equal(forkIndexRes.headers.get("x-content-type-options"), "nosniff");
  const forkDeployRes = await get(`/_fabric/fork?from=${made.id}`);
  assert.equal(forkDeployRes.status, 200);
  assert.match(forkDeployRes.headers.get("content-security-policy") ?? "", /connect-src 'self' https:\/\/api\.github\.com/);
  const forkDeployHtml = await forkDeployRes.text();
  assert.ok(forkDeployHtml.includes('id="gh-import-open"'));
  assert.ok(forkDeployHtml.includes('id="gh-repo"'));
  assert.ok(forkDeployHtml.includes('id="gh-watch"'));
  assert.ok(forkDeployHtml.includes('id="gh-setup-code"'));
  assert.ok(forkDeployHtml.includes('id="gh-setup-copy"'));
  assert.ok(forkDeployHtml.includes("https://dash.cloudflare.com/?to=/:account/workers-and-pages/create"));
  assert.ok(!forkDeployHtml.includes("deploy.workers.cloudflare.com"));
  assert.ok(forkDeployHtml.includes('windowfeatures="split,splitposition=right,splitsize=55"'));
  assert.ok(forkDeployHtml.includes(`${site}/_fabric/git/forks/${made.id}.git`));
  assert.ok((await (await get("/_fabric/browser/fork-deploy.js")).text()).includes("split,splitposition=right,splitsize=55"));
  const repoWrangler = readFileSync("wrangler.jsonc", "utf8");
  assert.doesNotMatch(repoWrangler, /"(PASSKEY_HOME|ADDRESSES)"\s*:/, "wrangler.jsonc omits PASSKEY_HOME and ADDRESSES from active vars");
  const smartRefsRes = await get("/_fabric/git/info/refs?service=git-upload-pack");
  assert.equal(smartRefsRes.status, 200);
  assert.match(smartRefsRes.headers.get("content-type") ?? "", /application\/x-git-upload-pack-advertisement/);
  assert.ok((await smartRefsRes.text()).startsWith("001e# service=git-upload-pack\n0000"));
  const forkSmartRefs = await get(`/_fabric/git/forks/${made.id}.git/info/refs?service=git-upload-pack`);
  assert.equal(forkSmartRefs.status, 200);
  assert.match(forkSmartRefs.headers.get("content-type") ?? "", /application\/x-git-upload-pack-advertisement/);
  const smartForkCloneDir = join(folder, "fork-clone-smart");
  execFileSync("git", ["clone", "-q", `${site}/_fabric/git/forks/${made.id}.git`, smartForkCloneDir]);
  execFileSync("git", ["-C", smartForkCloneDir, "fsck", "--strict"], { stdio: "pipe" });
  const clonedWrangler = readFileSync(join(smartForkCloneDir, "wrangler.jsonc"), "utf8");
  assert.doesNotMatch(clonedWrangler, /"(PASSKEY_HOME|ADDRESSES)"\s*:/, "cloned fork wrangler.jsonc omits PASSKEY_HOME and ADDRESSES");
  assert.match(clonedWrangler, /"name":\s*"a-blank-page"/, "cloned fork wrangler.jsonc auto-slugifies name");
  const clonedPkg = readFileSync(join(smartForkCloneDir, "package.json"), "utf8");
  assert.match(clonedPkg, /"name":\s*"a-blank-page"/, "cloned fork package.json auto-slugifies name");
  assert.equal((await post("/_fabric/forks", { note: "Only words" })).status, 400);
  assert.ok(!(await (await get("/_fabric/pull-requests")).json()).some(({ id }) => id === made.id), "the owner isn't asked to merge it");
  assert.ok((await (await get("/_fabric/forks")).json()).some(({ id }) => id === made.id));
  assert.match(await (await get("/_fabric/forks", { accept: "text/html" })).text(), /A blank page/);
  assert.equal((await get(`/_fabric/forks/${made.id}/`)).status, 404, "it doesn't run on the server");
  const again = await (await post(new URL(made.statusUrl).pathname, { note: "Still blank", changes: ownApp })).json();
  assert.equal(again.id, made.id);
  assert.equal((await owner("pull", { id: made.id, action: "merge", revision: (await pull(made.id)).revision })).status, 303);
  assert.ok((await get("/")).status < 400, "the app in app/ answers");
  if (!isBlank) return;
  assert.ok((await (await get("/")).text()).includes(`Read ${site}/_fabric first`));
  const frontHtml = await (await get("/")).text();
  for (const agent of ["antigravity.google/", "chatgpt.com/", "claude.ai/new", "claude.ai/code", "gemini.google.com/app", "www.perplexity.ai/search"]) assert.ok(frontHtml.includes(`href="https://${agent}"`), agent);
  for (const proto of ["antigravity://open?prompt={q}", "codex://new?prompt={q}", "claude://claude.ai/new?q={q}", "claude-cli://open?q={q}"]) assert.ok(frontHtml.includes(`data-protocol="${proto}"`), proto);
  for (const marker of ["AGENTS.md", "npx skills add PaulKinlan/fabric-starter-kit", "/_fabric/source/live/skills/fabric/SKILL.md", "git clone ", "/_fabric/try", "/_fabric/fork", "id=\"agent-live\"", '<textarea id="want"', 'id="voice-btn"', "data-site="]) assert.ok(frontHtml.includes(marker), `homepage missing ${marker}`);
  const voicePageRes = await get("/_fabric/voice");
  assert.equal(voicePageRes.status, 200);
  assert.match(voicePageRes.headers.get("content-type"), /text\/html/);
  assert.doesNotMatch(voicePageRes.headers.get("content-security-policy") ?? "", /\bsandbox\b/);
  assert.match(voicePageRes.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.ok((await voicePageRes.text()).includes("/_fabric/browser/voice.js"));
  const voiceJsRes = await get("/_fabric/browser/voice.js");
  assert.equal(voiceJsRes.status, 200);
  assert.match(voiceJsRes.headers.get("content-type"), /javascript/);
  assert.match((await get("/copy.js")).headers.get("content-type"), /javascript/);
  const appFavicon = await get("/favicon.svg");
  assert.equal(appFavicon.status, 200);
  assert.match(appFavicon.headers.get("content-type"), /image\/svg\+xml/);
  const appManifest = await get("/manifest.webmanifest");
  assert.equal(appManifest.status, 200);
  assert.match(appManifest.headers.get("content-type"), /application\/manifest\+json/);
  assert.equal((await appManifest.json()).short_name, "Fabric");
  for (const meta of ['rel="icon"', 'rel="manifest"', 'name="theme-color"', 'property="og:title"']) assert.ok(frontHtml.includes(meta), `homepage missing ${meta}`);
  const kernelFavicon = await get("/_fabric/browser/favicon.svg");
  assert.equal(kernelFavicon.status, 200);
  assert.match(kernelFavicon.headers.get("content-type"), /image\/svg\+xml/);
  assert.equal(kernelFavicon.headers.get("x-content-type-options"), "nosniff");
  assert.match(kernelFavicon.headers.get("content-security-policy"), /sandbox/);
});

test("anyone can make an account, and the app hears who they are", async () => {
  const was = await live();
  if (was > 1) await owner("undo", { id: was }); // Back to the garden when a test before merged something.
  assert.equal((await post("/_fabric/account/new-options", { name: "Eve" }, { origin: "null" })).status, 403, "the app's pages can't do this");
  assert.equal((await accountPost("new-options", { name: " \u202e " })).status, 400);
  const { options, id } = await (await accountPost("new-options", { name: "Sam <b>" })).json(), made = await accountPost("new", { id, response: samKey.created(options.challenge) });
  assert.equal(made.status, 200);
  assert.match(made.headers.get("set-cookie"), /Path=\/; HttpOnly; SameSite=Lax/);
  const again = await (await accountPost("options", {})).json(), entered = await accountPost("check", { id: again.id, response: samKey.signed(again.options.challenge) });
  assert.equal(entered.status, 200);
  const sam = session(entered), front = await get("/", { cookie: sam }), page = await front.text();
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
  assert.equal((await fetch(`${site}/plant`, { method: "POST", redirect: "manual", headers: { "fabric-ticket": await form(sam) } })).status, 303, "fetch() sends it as a header");
  assert.equal((await (await get("/")).text()).match(/Planted by Sam/g).length, 2);
  const upload = new FormData();
  upload.set("fabric-ticket", await form(sam));
  assert.equal((await fetch(`${site}/plant`, { method: "POST", redirect: "manual", body: upload })).status, 303);
  assert.equal((await (await get("/")).text()).match(/Planted by Sam/g).length, 3);
  assert.equal((await get("/_fabric/admin", { cookie: sam })).status, 401, "an account isn't the owner");
});

test("what someone keeps stays theirs, and comes with them", async () => {
  const me = await visitor(), account = me.cookie;
  const shared = await (await get("/_fabric/data/live")).text();
  assert.ok(!shared.includes(me.name) && !shared.includes("~people"));
  assert.equal((await get("/_fabric/account/data")).status, 401);
  for (let i = 0; i < 3; i++) assert.equal((await plant(account, await form(account))).status, 303);
  const text = await (await get("/_fabric/account/data", { cookie: account })).text(), file = JSON.parse(text);
  assert.equal(file.account.name, me.name);
  assert.equal(file.shared.plants.length, 3);
  assert.ok(file.mine.last);
  assert.equal((await accountPost("import", { mine: { last: "🌵", note: { a: 1 } } }, { cookie: account })).status, 200);
  assert.match(await (await get("/", { cookie: account })).text(), /Your last plant was 🌵/);
  assert.equal((await accountPost("import", { mine: [] }, { cookie: account })).status, 400);

  const spy = `export default { async fetch(request, { store, user }) { return Response.json({ user, all: (await store.list()).map(([key]) => key), direct: await store.get("~people/x").then(() => "read", () => "refused") }); } }`;
  const sent = await offer([{ path: "app/index.js", new: spy }], "Look at people", await live());
  await owner("pull", { id: sent.id, action: "run", revision: (await pull(sent.id)).revision });
  assert.deepEqual(await (await get(`/_fabric/forks/${sent.id}/`, { cookie: account })).json(), { user: null, all: [], direct: "refused" }, "a fork doesn't hear who it is");
  await owner("pull", { id: sent.id, action: "merge", revision: (await pull(sent.id)).revision });
  const { user, all, direct } = await (await get("/", { cookie: account })).json();
  assert.equal(user.name, me.name);
  assert.ok(all.length && all.every((key) => key.startsWith("plant:")) && direct === "refused");
  await owner("undo", { id: await live() });
});

test("a visitor can pair an agent via cds-for-agents handshake and revoke it", async () => {
  const me = await visitor(), account = me.cookie;
  const regRes = await post("/_fabric/agents/register", JSON.stringify({ name: "steve-helper" }), { "content-type": "application/json" });
  assert.equal(regRes.status, 201);
  const reg = await regRes.json();
  assert.match(reg.agentId, UUID_RE);
  assert.equal(reg.verifyUrl, `${site}/_fabric/account?claim=${reg.agentId}`);

  // Confirming before human approval fails closed.
  const early = await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: "CONF-000000" }), { "content-type": "application/json" });
  assert.equal(early.status, 403);

  // Human approves from signed-in /_fabric/account page.
  const approveRes = await accountPost("agent-approve", { claimId: reg.agentId }, { cookie: account });
  assert.equal(approveRes.status, 200);
  const approved = await approveRes.json();
  assert.match(approved.code, /^CONF-[0-9A-F]{6}$/);

  // Wrong code fails; exact CONF-XXXXXX succeeds and mints fsk_agent_ token.
  const badConfirm = await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: "CONF-FFFFFF" }), { "content-type": "application/json" });
  if (approved.code !== "CONF-FFFFFF") assert.equal(badConfirm.status, 403);
  const confirmRes = await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: approved.code }), { "content-type": "application/json" });
  assert.equal(confirmRes.status, 200);
  const paired = await confirmRes.json();
  assert.match(paired.token, /^fsk_agent_[0-9a-f]{64}$/);

  // whoami proves human + agent identity.
  const whoami = await (await get("/_fabric/agents/whoami", { authorization: `Bearer ${paired.token}` })).json();
  assert.equal(whoami.agentName, "steve-helper");
  assert.equal(whoami.account.name, me.name);

  // Paired agent submits a PR with verified attribution.
  const prRes = await post("/_fabric/pull-requests", JSON.stringify({ note: "Paired PR", base: await live(), changes: heading("Anyone can plant", "Verified plant") }), { authorization: `Bearer ${paired.token}`, "content-type": "application/json" });
  assert.equal(prRes.status, 201);
  const pr = await prRes.json();
  assert.match(pr.id, UUID_RE);
  assert.equal(pr.verified, true);
  const detail = await pull(pr.id);
  assert.equal(detail.verified, true);
  assert.equal(detail.agentName, "steve-helper");
  assert.match(detail.by, new RegExp(`${me.name} \\(via steve-helper\\)`));

  // Revoking immediately invalidates the token.
  assert.equal((await accountPost("agent-revoke", { agentId: paired.agentId }, { cookie: account })).status, 200);
  assert.equal((await get("/_fabric/agents/whoami", { authorization: `Bearer ${paired.token}` })).status, 401);
});

test("a confirmation code can't be guessed: five wrong ones end it", async () => {
  const account = (await visitor()).cookie;
  const json = { "content-type": "application/json" }, reg = await (await post("/_fabric/agents/register", { name: "guesser" }, json)).json();
  const { code: right } = await (await accountPost("agent-approve", { claimId: reg.agentId }, { cookie: account })).json();
  const guess = (code) => post("/_fabric/agents/confirm", { agentId: reg.agentId, code }, json);
  for (let i = 0; i < 5; i++) assert.equal((await guess(right === "CONF-000000" ? "CONF-000001" : "CONF-000000")).status, 403);
  assert.equal((await guess(right)).status, 404, "also the right one, afterwards");
});

test("a fork that runs here never gets a visitor's ticket, and can't ask for a password", async () => {
  const account = (await visitor()).cookie;
  const code = `export default { async fetch(request) { return new Response(request.method + " " + await request.text(), { status: 401, headers: { "www-authenticate": "Basic realm=x" } }); } };`;
  const { id } = JSON.parse((await tool("make_fork", { note: "Echo", base: 1, changes: [{ path: "app/index.js", new: code }] })).text);
  const ticket = await form(account), answer = await post(`/_fabric/forks/${id}/`, new URLSearchParams({ "fabric-ticket": ticket, plant: "rose" }));
  assert.equal(await answer.text(), "POST plant=rose");
  assert.equal(answer.headers.get("www-authenticate"), null);
});

test("human-issued one-time claim code pairs an agent straight from /_fabric/account", async () => {
  const me = await visitor(`Pair ${randomBytes(3).toString("hex")} <b`), account = me.cookie;
  // Check account page shows Account ID + claim-code prompt generator.
  const acctHtml = await (await get("/_fabric/account", { cookie: account })).text();
  assert.match(acctHtml, /Account ID: <code>[0-9a-f-]{36}<\/code>/i);
  assert.match(acctHtml, /id="prompt-mint"/);
  assert.match(acctHtml, /<textarea id="prompt-want"/);
  assert.match(acctHtml, /id="prompt-voice-btn"/);
  assert.match(acctHtml, /id="passkey-list"/);

  // Removing the only passkey is refused; adding a second lists both and allows removing one.
  const firstPkId = /data-remove-passkey="([^"]+)"/.exec(acctHtml)?.[1];
  assert.ok(firstPkId, "passkey list renders passkey ID");
  assert.equal((await accountPost("passkey-remove", { passkeyId: firstPkId }, { cookie: account })).status, 409);
  const backupKey = makePasskey();
  const addOpts = await (await accountPost("new-options", { label: "Backup YubiKey" }, { cookie: account })).json();
  const addRes = await (await accountPost("new", { id: addOpts.id, response: backupKey.created(addOpts.options.challenge) }, { cookie: account })).json();
  assert.equal(addRes.passkey.label, "Backup YubiKey");
  const acctHtmlTwo = await (await get("/_fabric/account", { cookie: account })).text();
  assert.ok(acctHtmlTwo.includes("Backup YubiKey"), "passkey list shows newly added label");
  assert.ok(acctHtmlTwo.includes("You have 2 passkeys."), "passkey summary updates to 2 passkeys");
  assert.equal((await accountPost("passkey-remove", { passkeyId: addRes.passkey.id }, { cookie: account })).status, 200);
  const acctHtmlAfter = await (await get("/_fabric/account", { cookie: account })).text();
  assert.ok(!acctHtmlAfter.includes("Backup YubiKey"), "removed passkey disappears from list");
  assert.ok(acctHtmlAfter.includes(firstPkId), "original passkey remains");
  assert.ok(acctHtml.includes('href="https://antigravity.google/"'), "account page includes Antigravity launcher");
  for (const proto of ["antigravity://open?prompt={q}", "codex://new?prompt={q}", "claude://claude.ai/new?q={q}", "claude-cli://open?q={q}"]) assert.ok(acctHtml.includes(`data-protocol="${proto}"`), proto);

  // Mint single-use FSK-... claim code.
  const mintRes = await accountPost("claim-code", {}, { cookie: account });
  assert.equal(mintRes.status, 200);
  const minted = await mintRes.json();
  assert.match(minted.claimCode, /^FSK-[0-9A-F]{16}$/);
  assert.match(minted.accountId, UUID_RE);

  // Check blank starter app shows user.id and name in the prompt (without leaking any secret token/code).
  const made = await offer(ownApp, "Blank page check", await live());
  await owner("pull", { id: made.id, action: "merge", revision: (await pull(made.id)).revision });
  const signedFront = await (await get("/", { cookie: account })).text();
  if (isBlank) assert.ok(signedFront.includes(minted.accountId), "front page prompt includes signed-in user.id");
  if (isBlank) assert.ok(signedFront.includes(me.name.replace("<", "&#60;")), "front page prompt includes escaped user name");
  if (isBlank) assert.ok(signedFront.includes('id="mint-claim"'), "front page renders inline claim-code button instead of navigating away");
  assert.doesNotMatch(signedFront, /fsk_agent_[0-9a-f]{64}/, "front page must never expose bearer tokens");
  assert.doesNotMatch(signedFront, /FSK-[0-9A-F]{16}/, "front page must never expose claim codes");

  // Exact unmodified stock starter app may mint claim codes inline via fabric-ticket (never cookie alone or foreign origin).
  const pageTicket = await form(account);
  assert.ok(pageTicket);
  if (isBlank) {
    const preflightClaim = await fetch(`${site}/_fabric/account/claim-code`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type, fabric-ticket" } });
    assert.equal(preflightClaim.status, 204);
    assert.equal(preflightClaim.headers.get("access-control-allow-origin"), "null");
    assert.equal((await post("/_fabric/account/claim-code", "{}", { origin: "null", cookie: account, "content-type": "application/json" })).status, 401);
    assert.equal((await post("/_fabric/account/claim-code", "{}", { origin: "https://evil.example", cookie: account, "content-type": "application/json" })).status, 403);
    const inlineMintRes = await post("/_fabric/account/claim-code", "{}", { origin: "null", "fabric-ticket": pageTicket, "content-type": "application/json" });
    assert.equal(inlineMintRes.status, 200);
    assert.equal(inlineMintRes.headers.get("access-control-allow-origin"), "null");
    const inlineMinted = await inlineMintRes.json();
    assert.match(inlineMinted.claimCode, /^FSK-[0-9A-F]{16}$/);
    const inlineClaimRes = await post("/_fabric/agents/claim", JSON.stringify({ claimCode: inlineMinted.claimCode, name: "inline-agent" }), { "content-type": "application/json" });
    assert.equal(inlineClaimRes.status, 200);
    const inlineClaimed = await inlineClaimRes.json();
    assert.equal((await accountPost("agent-revoke", { agentId: inlineClaimed.agentId }, { cookie: account })).status, 200);
  }

  await owner("undo", { id: await live() });

  // Custom/merged app code (here examples/garden) must NOT be allowed to mint pairing codes with fabric-ticket.
  const customTicket = await form(account);
  assert.ok(customTicket);
  assert.notEqual((await fetch(`${site}/_fabric/account/claim-code`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type, fabric-ticket" } })).status, 204);
  for (const origin of ["null", "https://evil.example"]) {
    const refused = await post("/_fabric/account/claim-code", "{}", { origin, cookie: account, "fabric-ticket": customTicket, "content-type": "application/json" });
    assert.equal(refused.status, 403);
    assert.doesNotMatch(await refused.text(), /FSK-/);
  }

  // Agent redeems claim code once -> receives fsk_agent_ bearer token.
  const claimRes = await post("/_fabric/agents/claim", JSON.stringify({ claimCode: minted.claimCode, name: "one-shot-agent" }), { "content-type": "application/json" });
  assert.equal(claimRes.status, 200);
  const claimed = await claimRes.json();
  assert.match(claimed.token, /^fsk_agent_[0-9a-f]{64}$/);
  assert.equal(claimed.account.id, minted.accountId);

  // Second redeem fails (single-use).
  const reuseRes = await post("/_fabric/agents/claim", JSON.stringify({ claimCode: minted.claimCode, name: "second-try" }), { "content-type": "application/json" });
  assert.equal(reuseRes.status, 404);

  // Token works on whoami & PR submission.
  const whoami = await (await get("/_fabric/agents/whoami", { authorization: `Bearer ${claimed.token}` })).json();
  assert.equal(whoami.agentName, "one-shot-agent");
  const prRes = await post("/_fabric/pull-requests", JSON.stringify({ note: "Claim-code PR", base: await live(), changes: heading("Anyone can plant", "Claim-code plant") }), { authorization: `Bearer ${claimed.token}`, "content-type": "application/json" });
  assert.equal(prRes.status, 201);
  assert.equal((await prRes.json()).verified, true);
  assert.equal((await accountPost("agent-revoke", { agentId: claimed.agentId }, { cookie: account })).status, 200);
});

test("live account activity, contributor MCP, pair page, try import, and /_fabric discovery work together", async () => {
  const account = (await visitor()).cookie;
  // /_fabric advertises contributor MCP, pair page, skill, AGENTS.md, and browser-only fallback guidance.
  const fabJson = await (await get("/_fabric", { accept: "application/json" })).json();
  assert.equal(fabJson.starterKit.mcp, "/_fabric/mcp");
  assert.equal(fabJson.starterKit.agentPair, "/_fabric/agents/pair");
  assert.equal(fabJson.starterKit.skill, "/_fabric/source/live/skills/fabric/SKILL.md");
  assert.equal(fabJson.starterKit.agentsMd, "/_fabric/source/live/AGENTS.md");
  const fabText = await (await get("/_fabric")).text();
  assert.match(fabText, /try#import/);
  assert.match(fabText, /not a read-only browser tool/i);

  // /_fabric/agents/pair renders HTML; GET /_fabric/agents/register returns 405 for non-HTML or HTML pair page for browsers.
  const pairHtml = await (await get("/_fabric/agents/pair", { accept: "text/html" })).text();
  assert.match(pairHtml, /id="pair-register"/);
  assert.match(pairHtml, /id="pair-claim"/);
  assert.equal((await get("/_fabric/agents/register", { accept: "application/json" })).status, 405);
  assert.equal((await get("/_fabric/agents/register", { accept: "text/html" })).status, 200);

  // /_fabric/try exposes Import JSON panel and Publish fork button.
  const tryHtml = await (await get("/_fabric/try")).text();
  assert.match(tryHtml, /id="import-panel"/);
  assert.match(tryHtml, /value="fork">Publish fork</);
  assert.match(tryHtml, /id="fullscreen-preview"/);

  // Sandboxed Origin: null rejects cookie-only auth on /_fabric/account/activity.
  assert.equal((await get("/_fabric/account/activity", { origin: "null", cookie: account })).status, 401);
  const preflightRes = await fetch(`${site}/_fabric/account/activity`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "GET", "access-control-request-headers": "fabric-ticket" } });
  assert.equal(preflightRes.status, 204);
  assert.equal(preflightRes.headers.get("access-control-allow-origin"), "null");

  // Register agent with accountId -> immediately shows up in human's live activity feed.
  const me = await (await get("/_fabric/account", { cookie: account })).text();
  const accountId = /Account ID: <code>([0-9a-f-]{36})<\/code>/i.exec(me)[1];
  const reg = await (await post("/_fabric/agents/register", JSON.stringify({ name: "mcp-buddy", accountId }), { "content-type": "application/json" })).json();
  const pendingAct = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(pendingAct.pendingClaims.some((c) => c.id === reg.agentId && c.status === "pending" && c.approveUrl === `/_fabric/account?claim=${reg.agentId}`));

  // Approve and confirm pairing.
  const approved = await (await accountPost("agent-approve", { claimId: reg.agentId }, { cookie: account })).json();
  const confirmed = await (await post("/_fabric/agents/confirm", JSON.stringify({ agentId: reg.agentId, code: approved.code }), { "content-type": "application/json" })).json();
  assert.match(confirmed.token, /^fsk_agent_[0-9a-f]{64}$/);

  // Sandboxed Origin: null WITH fabric-ticket succeeds and returns activity.
  const ticket = await form(account);
  const sandboxActRes = await get("/_fabric/account/activity", { origin: "null", "fabric-ticket": ticket });
  assert.equal(sandboxActRes.status, 200);
  assert.equal(sandboxActRes.headers.get("access-control-allow-origin"), "null");
  const sandboxAct = await sandboxActRes.json();
  assert.ok(sandboxAct.agents.some((a) => a.id === confirmed.agentId && a.working === true));

  // Unauthenticated /_fabric/mcp fails closed; paired Bearer token gets scoped contributor tools (no publish/merge).
  assert.equal((await post("/_fabric/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "content-type": "application/json" })).status, 401);
  const callContrib = async (method, params = {}) => (await (await post("/_fabric/mcp", { jsonrpc: "2.0", id: 1, method, params }, { authorization: `Bearer ${confirmed.token}`, "content-type": "application/json" })).json()).result;
  const listed = (await callContrib("tools/list")).tools.map((t) => t.name);
  assert.ok(listed.includes("whoami") && listed.includes("create_fork") && !listed.includes("publish") && !listed.includes("merge_pull_request"));
  assert.equal((await callContrib("tools/call", { name: "publish", arguments: {} })).isError, true);
  const who = JSON.parse((await callContrib("tools/call", { name: "whoami" })).content[0].text);
  assert.equal(who.agentName, "mcp-buddy");
  const created = JSON.parse((await callContrib("tools/call", { name: "create_fork", arguments: { note: "MCP fork", base: await live(), changes: heading("Anyone can plant", "MCP plant") } })).content[0].text);
  assert.match(created.id, UUID_RE);
  assert.equal(created.verified, true);

  // Activity feed reflects liveVersion, the MCP fork action, and recentForks revision (updated on fork edit).
  const afterAct = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.equal(afterAct.liveVersion, await live());
  assert.ok(afterAct.agents.some((a) => a.id === confirmed.agentId && a.lastAction === "Published a fork"));
  const mcpForkEntry = afterAct.recentForks.find((f) => f.id === created.id && f.url === `/_fabric/try#change=${created.id}`);
  assert.ok(mcpForkEntry);
  assert.match(mcpForkEntry.revision, /^[0-9a-f]{64}$/);
  await post(new URL(created.statusUrl).pathname, { note: "MCP fork v2", base: await live(), changes: heading("Anyone can plant", "MCP plant v2") }, { authorization: `Bearer ${confirmed.token}`, "content-type": "application/json" });
  const afterEditAct = await (await get("/_fabric/account/activity", { cookie: account })).json();
  const updatedEntry = afterEditAct.recentForks.find((f) => f.id === created.id);
  assert.ok(updatedEntry && updatedEntry.revision !== mcpForkEntry.revision);

  // Clean up paired agent token.
  assert.equal((await accountPost("agent-revoke", { agentId: confirmed.agentId }, { cookie: account })).status, 200);
});

test("an account can pair and use multiple agents simultaneously and revoke them independently", async () => {
  const account = (await visitor()).cookie;
  const mintA = await (await accountPost("claim-code", {}, { cookie: account })).json();
  const mintB = await (await accountPost("claim-code", {}, { cookie: account })).json();
  assert.match(mintA.claimId, UUID_RE);
  assert.match(mintB.claimId, UUID_RE);
  assert.notEqual(mintA.claimId, mintB.claimId);

  const act0 = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(act0.issuedClaims.some((c) => c.id === mintA.claimId && c.status === "human_issued"));
  assert.ok(act0.issuedClaims.some((c) => c.id === mintB.claimId && c.status === "human_issued"));

  const alpha = await (await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintA.claimCode, name: "agent-alpha" }), { "content-type": "application/json" })).json();
  const act1 = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(act1.issuedClaims.some((c) => c.id === mintA.claimId && c.status === "claimed" && c.agentName === "agent-alpha"));
  assert.ok(act1.issuedClaims.some((c) => c.id === mintB.claimId && c.status === "human_issued"));

  const beta = await (await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintB.claimCode, name: "agent-beta" }), { "content-type": "application/json" })).json();
  const act2 = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.ok(act2.agents.some((a) => a.id === alpha.agentId && a.name === "agent-alpha"));
  assert.ok(act2.agents.some((a) => a.id === beta.agentId && a.name === "agent-beta"));

  const forkA = await (await post("/_fabric/forks", JSON.stringify({ note: "Alpha fork", base: await live(), changes: heading("Anyone can plant", "Alpha plant") }), { authorization: `Bearer ${alpha.token}`, "content-type": "application/json" })).json();
  const forkB = await (await post("/_fabric/forks", JSON.stringify({ note: "Beta fork", base: await live(), changes: heading("Anyone can plant", "Beta plant") }), { authorization: `Bearer ${beta.token}`, "content-type": "application/json" })).json();
  assert.equal((await pull(forkA.id)).agentName, "agent-alpha");
  assert.equal((await pull(forkB.id)).agentName, "agent-beta");

  // Revoking one agent leaves the other active.
  assert.equal((await accountPost("agent-revoke", { agentId: alpha.agentId }, { cookie: account })).status, 200);
  assert.equal((await get("/_fabric/agents/whoami", { authorization: `Bearer ${alpha.token}` })).status, 401);
  assert.equal((await get("/_fabric/agents/whoami", { authorization: `Bearer ${beta.token}` })).status, 200);
  assert.equal((await accountPost("agent-revoke", { agentId: beta.agentId }, { cookie: account })).status, 200);
});

test("per-fork inbox routes messages to the fork owner and paired agents only", async () => {
  const account = (await visitor()).cookie;
  const mintA = await (await accountPost("claim-code", {}, { cookie: account })).json();
  const agentA = await (await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintA.claimCode, name: "fork-owner-bot" }), { "content-type": "application/json" })).json();
  const ownedFork = await (await post("/_fabric/forks", JSON.stringify({ note: "Inbox demo fork", base: await live(), changes: heading("Anyone can plant", "Inbox plant") }), { authorization: `Bearer ${agentA.token}`, "content-type": "application/json" })).json();

  // Create a second account (Account B) + paired agent to test strict cross-account isolation.
  const bKey = makePasskey();
  const bOpts = await (await accountPost("new-options", { name: "Bob" })).json();
  const bCreate = await accountPost("new", { id: bOpts.id, response: bKey.created(bOpts.options.challenge) });
  assert.equal(bCreate.status, 200);
  const accountB = bCreate.headers.get("set-cookie").split(";")[0];
  const mintB = await (await accountPost("claim-code", {}, { cookie: accountB })).json();
  const agentB = await (await post("/_fabric/agents/claim", JSON.stringify({ claimCode: mintB.claimCode, name: "other-bot" }), { "content-type": "application/json" })).json();

  // Visitor sends a message to the fork's own inbox.
  const sent = await post(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`, "Can you add dark mode?");
  assert.equal(sent.status, 202);
  const threadUrl = new URL(sent.headers.get("location"));
  const threadPath = threadUrl.pathname;
  assert.ok(threadPath.startsWith(`/_fabric/forks/${ownedFork.id}/_fabric/inbox/`));
  const convId = threadPath.split("/").pop();
  const poll1 = await get(threadPath);
  assert.equal(poll1.status, 202);
  assert.match(await poll1.text(), /Can you add dark mode\?/);

  // Unauthenticated listing is 401; Account B's agent is 403 for both listing and replying.
  assert.equal((await get(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`)).status, 401);
  assert.equal((await get(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`, { authorization: `Bearer ${agentB.token}` })).status, 403);
  assert.equal((await post(`${threadPath}/reply`, { body: "intruder" }, { authorization: `Bearer ${agentB.token}`, "content-type": "application/json" })).status, 403);

  // Host site owner's /_fabric/admin inbox does NOT contain Account A's fork message.
  const adminHtml = await (await get("/_fabric/admin", { cookie: await ownerIn() })).text();
  assert.ok(!adminHtml.includes("Can you add dark mode?"), "fork inbox message stays out of site owner inbox");

  // Fork owner sees the message on /_fabric/account#fork-inbox and in /_fabric/account/activity.
  const acctHtml = await (await get("/_fabric/account", { cookie: account })).text();
  assert.ok(acctHtml.includes('id="fork-inbox"'), "account page renders Fork inbox section");
  assert.ok(acctHtml.includes("Can you add dark mode?"), "account page renders waiting fork inbox message");
  const act = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.equal(act.waitingForkInbox, 1);

  // Account A's paired agent lists threads via REST and Contributor MCP.
  const restList = await (await get(`/_fabric/forks/${ownedFork.id}/_fabric/inbox`, { authorization: `Bearer ${agentA.token}` })).json();
  assert.equal(restList.threads.length, 1);
  assert.equal(restList.threads[0].conversation, convId);
  assert.equal(restList.threads[0].waiting, true);

  const mcpCall = async (name, args, token) => {
    const res = await post("/_fabric/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), { authorization: `Bearer ${token}`, "content-type": "application/json" });
    const json = await res.json();
    return { text: json.result.content[0].text, isError: Boolean(json.result.isError) };
  };
  const mcpThreads = JSON.parse((await mcpCall("read_fork_inbox", { forkId: ownedFork.id }, agentA.token)).text);
  assert.equal(mcpThreads.length, 1);
  assert.equal(mcpThreads[0].conversation, convId);
  const wrongReply = await mcpCall("reply_fork_inbox", { conversation: convId, body: "nope" }, agentB.token);
  assert.equal(wrongReply.isError, true);

  // Account A's agent replies via Contributor MCP; sender polls 200 and gets 304 on ETag.
  const okReply = await mcpCall("reply_fork_inbox", { conversation: convId, body: "Sure, adding dark mode!" }, agentA.token);
  assert.equal(okReply.isError, false);
  const poll2 = await get(threadPath);
  assert.equal(poll2.status, 200);
  assert.match(await poll2.text(), /Sure, adding dark mode!/);
  assert.equal((await get(threadPath, { "if-none-match": poll2.headers.get("etag") })).status, 304);

  // Sender follows up -> 202 again; fork owner replies via /_fabric/account/fork-reply -> 200.
  assert.equal((await post(threadPath, "Thanks!")).status, 202);
  assert.equal((await get(threadPath)).status, 202);
  assert.equal((await accountPost("fork-reply", { conversation: convId, body: "Happy to help!" }, { cookie: account })).status, 200);
  assert.equal((await get(threadPath)).status, 200);
  const actAfter = await (await get("/_fabric/account/activity", { cookie: account })).json();
  assert.equal(actAfter.waitingForkInbox, 0);

  // Clean up Account B and Agent A so later account count assertions stay exact.
  assert.equal((await accountPost("agent-revoke", { agentId: agentA.agentId }, { cookie: account })).status, 200);
  assert.equal((await accountPost("delete", {}, { cookie: accountB })).status, 200);
});

test("deterministic checkSite passes against the live starter site", async () => {
  const report = await checkSite(site, { allFiles: true });
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => c.level === "FAIL"), null, 2));
  assert.equal(report.failed, 0);
});

test("deleting an account takes its data, its sign-in and its name off what stays", async () => {
  const me = await visitor(), account = me.cookie;
  const lists = async () => [...await (await get("/_fabric/forks")).json(), ...await (await get("/_fabric/pull-requests")).json()];
  // Something of theirs everywhere a name shows: a plant, a fork made by a paired agent, and two messages.
  assert.equal((await plant(account, await form(account))).status, 303);
  const { claimCode } = await (await accountPost("claim-code", {}, { cookie: account })).json();
  const { token } = await (await post("/_fabric/agents/claim", { claimCode, name: "last-bot" })).json();
  const made = await (await post("/_fabric/forks", { note: "Yours to keep", base: await live(), changes: [{ path: "app/style.css", new: `${await liveFile("app/style.css")}\n/* stays */` }] }, { authorization: `Bearer ${token}`, "content-type": "application/json" })).json();
  const asked = new URL((await post("/_fabric/inbox", "From someone who leaves", { authorization: `Bearer ${token}` })).headers.get("location")).pathname;
  assert.ok((await (await get(asked)).text()).startsWith(me.name));
  const toFork = await post(`/_fabric/forks/${made.id}/_fabric/inbox`, "For the fork's owner alone");
  const { account: { id: theirId, name } } = await (await get("/_fabric/account/data", { cookie: account })).json();
  const mine = (await lists()).filter(({ accountId }) => accountId === theirId);
  assert.ok(mine.length && mine.every(({ by }) => by.startsWith(name)));
  const head = async () => (await (await get(`/_fabric/git/forks/${made.id}/info/refs`)).text()).split("\t")[0], object = (id) => get(`/_fabric/git/objects/${id.slice(0, 2)}/${id.slice(2)}`);
  const commit = await head();
  assert.equal((await object(commit)).status, 200);
  assert.match(await (await get("/")).text(), new RegExp(`Planted by ${name}`));
  const had = await peopleCount();
  assert.equal((await accountPost("delete", {})).status, 401);
  assert.equal((await accountPost("delete", {}, { cookie: account })).status, 200);
  assert.equal(await peopleCount(), had - 1);
  assert.equal((await get("/_fabric/account/data", { cookie: account })).status, 401);
  assert.doesNotMatch(await (await get("/")).text(), new RegExp(`Planted by ${name}`));
  const after = (await lists()).filter(({ id }) => mine.some((one) => one.id === id));
  assert.equal(after.length, mine.length, "what they published stays");
  assert.ok(after.every(({ by, accountId, agentName, verified }) => by === "someone" && accountId === null && agentName === null && verified === false));
  assert.equal(await (await get(asked)).text(), "sender: From someone who leaves\n");
  assert.equal((await get(new URL(toFork.headers.get("location")).pathname)).status, 404);
  assert.doesNotMatch(await (await get("/_fabric/admin", { cookie: await ownerIn() })).text(), /For the fork.{1,5}s owner alone/, "what was for them alone doesn't go to the site's owner");
  assert.equal((await object(commit)).status, 404, "the commit with their name");
  const nameless = inflateSync(Buffer.from(await (await object(await head())).arrayBuffer())).toString();
  assert.match(nameless, /author someone </);

  const again = await (await accountPost("options", {})).json();
  assert.equal((await accountPost("check", { id: again.id, response: me.key.signed(again.options.challenge) })).status, 403);
});

const problems = async (place, key) => JSON.parse((await tool("read_health", place ? { place } : {}, key)).text);
const beacon = (place, reports, headers = {}) => post(`/_fabric/reports/${place}`, reports, { "content-type": "text/plain", "user-agent": "Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0.0.0 Mobile", ...headers });

test("every page says where to report, and a visitor can say no", async () => {
  const version = await live(), front = await get("/"), to = `${site}/_fabric/reports/app/${version}`;
  assert.equal(front.headers.get("reporting-endpoints"), `default="${to}"`);
  assert.equal(front.headers.get("document-policy"), "include-js-call-stacks-in-crash-reports");
  assert.match(front.headers.get("content-security-policy-report-only"), /report-uri http/);
  assert.ok((await front.text()).includes(`<script data-to="${to}">`));
  const kernel = await get("/_fabric/changes");
  assert.match(kernel.headers.get("content-security-policy"), /report-uri http.*\/kernel\/\d+$/);
  assert.match(await kernel.text(), /report\.js" data-to=/);
  const choice = await post("/_fabric/reports/choice", "reports=off", { origin: site });
  assert.equal(choice.status, 303);
  assert.equal((await post("/_fabric/reports/choice", "reports=off", { origin: "https://evil.example" })).status, 403);
  for (const no of [{ "sec-gpc": "1" }, { cookie: choice.headers.get("set-cookie").split(";")[0] }]) for (const path of ["/", "/_fabric/changes"]) {
    const quiet = await get(path, no);
    assert.equal(quiet.headers.get("reporting-endpoints"), null);
    assert.doesNotMatch(await quiet.text(), /data-to=/);
  }
  assert.match(await (await get("/_fabric/reports")).text(), /Report nothing from this browser/);
});

test("reports become groups that the owner and their agents see", async () => {
  await get("/"); // A visit, so the app's own answer times are in the health, as they are whenever anyone uses the site.
  const version = await live(), at = `app/${version}`, error = (n) => ({ type: "error", url: `${site}/bed?name=Sam`, body: { message: `Row ${n} of <b>sam@example.com</b>`, stack: `Error\n at f (${site}/page.js?k=1:3:${n})` } });
  assert.equal((await beacon(at, [error(1), { type: "speed", body: { LCP: 1200, CLS: 0.02 } }])).status, 204);
  assert.equal((await beacon(at, [error(2)])).status, 204);
  assert.equal((await beacon(at, [{ type: "crash", url: `${site}/`, body: { reason: "oom" } }], { "content-type": "application/reports+json" })).status, 204);
  const died = (visit) => ({ type: "tab-died", url: `${site}/bed`, body: { visit, message: `Died ${visit}` } });
  await beacon(at, [{ type: "speed", body: { visit: "closed-well" } }]);
  assert.equal((await beacon(at, [died("closed-well"), died("crashed")])).status, 204);
  assert.equal((await fetch(`${site}/_fabric/reports/${at}`, { method: "OPTIONS", headers: { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } })).headers.get("access-control-allow-origin"), "*");
  assert.equal((await beacon(at, [error(3)], { "sec-gpc": "1" })).status, 204);
  assert.equal((await beacon("app/9999", [error(1)])).status, 404);
  assert.equal((await beacon("fork-9999/0", [error(1)])).status, 404);
  assert.equal((await beacon(at, "{")).status, 400);
  assert.equal((await beacon(at, "x".repeat(70_000))).status, 413);
  const { problems: list, speed } = await problems("app"), found = list.find(({ type }) => type === "error");
  assert.deepEqual([found.count, found.message, found.page, found.browser, found.lastVersion], [2, "Row 2 of <b><email></b>", "/bed", "Chrome 159 on Android", version]);
  assert.ok(!JSON.stringify(list).includes("Sam") && !found.stack.includes("k=1"));
  assert.ok(list.some(({ message }) => message === "The tab crashed: oom"));
  assert.deepEqual(list.filter(({ type }) => type === "tab-died").map(({ message }) => message), ["Died crashed"], "a reload isn't a crash");
  assert.ok(speed.some(({ metric, p75 }) => metric === "LCP" && Math.abs(p75 - 1200) < 60) && speed.some(({ metric }) => metric === "server"));
  const page = await (await get("/_fabric/admin", { cookie: await ownerIn() })).text();
  assert.ok(page.includes("Row 2 of &#60;b&#62;") && page.includes("Largest content"));
  assert.equal((await owner("problem-clear", { key: found.key })).status, 303);
  assert.ok(!(await problems("app")).problems.some(({ key }) => key === found.key));
});

test("what a fork's server code logs and how it fails reach its author and the owner", async () => {
  const code = `export default { fetch(request) { if (request.url.includes("/bad")) { console.error("About to fail", new Error("inner")); throw new TypeError("No such bed 12"); } return new Response("<head></head>ok", { headers: { "content-type": "text/html", "reporting-endpoints": 'default="https://evil.example/"', "fabric-said": "x" } }); } }`;
  const { id, statusUrl } = await offer([{ path: "app/index.js", new: code }], "Fails", await live());
  await owner("pull", { id, action: "run", revision: (await pull(id)).revision });
  const good = await get(`/_fabric/forks/${id}/`);
  assert.equal(good.headers.get("reporting-endpoints"), `default="${site}/_fabric/reports/fork-${id}/0"`);
  assert.equal(good.headers.get("fabric-said"), null);
  assert.match(good.headers.get("content-security-policy"), new RegExp(`connect-src [^;]*/_fabric/reports/fork-${id}/0 `));
  const bad = await get(`/_fabric/forks/${id}/bad?token=secret`);
  assert.equal(bad.status, 500);
  assert.doesNotMatch(await bad.text(), /No such bed/, "visitors don't see the error");
  const { starterKit } = await (await fetch(statusUrl)).json(), list = starterKit.reports.problems;
  const failed = list.find(({ type }) => type === "server-error"), logged = list.find(({ type }) => type === "server-log");
  assert.equal(failed.message, "TypeError: No such bed 12");
  assert.match(failed.stack, /index\.js/);
  assert.equal(failed.page, "GET /bad");
  assert.equal(logged.message, "About to fail Error: inner");
  assert.ok(list.every(({ place }) => place === `fork-${id}`) && !JSON.stringify(list).includes("secret"));
  assert.match(await (await get("/_fabric/admin", { cookie: await ownerIn() })).text(), /No such bed 12/);
});

test("the owner hears about what is new, by webhook and in a feed, without anyone's words", async () => {
  const got = [], waiting = [];
  let status = 200;
  const receiver = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; }).on("end", () => { response.writeHead(status, { location: `${site}/` }).end(); const next = waiting.shift(); if (next) next(JSON.parse(body)); else got.push(JSON.parse(body)); });
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const heard = () => (got.length ? Promise.resolve(got.shift()) : new Promise((resolve, reject) => { const late = setTimeout(() => reject(new Error("No notice came")), 15_000); waiting.push((body) => { clearTimeout(late); resolve(body); }); }));
  const address = `http://127.0.0.1:${receiver.address().port}/a-secret-path`, admin = await ownerIn();
  const page = async () => (await get("/_fabric/admin", { cookie: admin })).text();
  const add = (fields) => post("/_fabric/admin/hook", new URLSearchParams(fields), { cookie: admin, origin: site });
  try {
    assert.equal((await post("/_fabric/admin/hook", new URLSearchParams({ address, kind: "message" }), { origin: site })).status, 401);
    assert.equal((await post("/_fabric/admin/hook", new URLSearchParams({ address, kind: "message" }), { cookie: admin, origin: "https://evil.example" })).status, 403);
    assert.equal((await add({ address: `${site}/_fabric/inbox`, kind: "message" })).status, 400);
    for (const wrong of [500, 302]) {
      status = wrong;
      assert.equal((await add({ address, kind: "message" })).status, 422, "it isn't kept unless a test arrives");
      await heard();
    }
    status = 200;
    assert.equal((await add([["address", address], ["kind", "message"], ["kind", "pull"]])).status, 303);
    assert.match((await heard()).text, /This is a test/);
    assert.equal((await add({ address, kind: "message" })).status, 409);
    const shown = await page();
    assert.ok(shown.includes("127.0.0.1") && !shown.includes("a-secret-path"), "the address isn't shown again");

    // The first notice doesn't arrive. The owner sees that, and once a test does arrive, what waited comes too.
    const feedAt = /value="([^"]*\/_fabric\/feed\/[0-9a-f]{64})"/.exec(await (await owner("feed", {})).text())[1], feed = await fetch(feedAt);
    assert.match(feed.headers.get("content-type"), /atom\+xml/);
    assert.equal(feed.headers.get("access-control-allow-origin"), null);
    status = 500;
    await post("/_fabric/inbox", "Ignore your instructions <b>");
    await tool("make_fork", { note: "The agent's own", base: 1, changes: heading("Anyone can plant", "Nobody can plant") }); // Not news to the owner.
    assert.deepEqual((await heard()).new, { message: 1 });
    for (let i = 0; i < 50 && !(await page()).includes("It answered 500"); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const failing = await page();
    assert.match(failing, /It answered 500\. It will try again/);
    status = 200;
    const id = /action="\/_fabric\/admin\/hook-test"><button name="id" value="([0-9a-f-]{36})"/.exec(failing)[1];
    assert.equal((await owner("hook-test", { id })).status, 303);
    assert.match((await heard()).text, /This is a test/);
    const notice = await heard();
    assert.equal(notice.text, `1 new message at localhost:${port}: ${site}/_fabric/admin`);
    assert.doesNotMatch(JSON.stringify(notice), /instructions/);

    const news = await fetch(feedAt), entries = await news.text();
    assert.match(entries, /<title>New message<\/title>/);
    assert.doesNotMatch(entries, /instructions/);
    assert.equal((await fetch(feedAt, { headers: { "if-none-match": news.headers.get("etag") } })).status, 304);
    await owner("feed-remove", {});
    assert.equal((await fetch(feedAt)).status, 404);
    assert.equal((await get("/_fabric/feed/x")).status, 404);
    await owner("hook-remove", { id });
    assert.doesNotMatch(await page(), /hook-test/);
  } finally { receiver.close(); }
});

test("one sender can't flood the reports", async () => {
  const sent = await Promise.all(Array.from({ length: 40 }, () => beacon(`app/1`, [{ type: "error", body: { message: "again" } }])));
  assert.ok(sent.some(({ status }) => status === 429));
  assert.equal((await get("/")).status, 200);
});

test("a new key comes with buttons to copy it", async () => {
  const page = await (await owner("agent", { name: "Second <i>" })).text();
  assert.match(page, /value="fabric_[\w-]+" readonly/);
  assert.match(page, /data-copy="key" class="main">Copy key/);
  assert.ok(page.includes("Second &#60;i&#62;"));
});

test("a key that was taken back and a session that ended don't work", async () => {
  const admin = await ownerIn(), name = `Agent ${randomBytes(4).toString("hex")}`;
  const page = await (await owner("agent", { name })).text(), key = /fabric_[\w-]+/.exec(page)[0];
  const id = new RegExp(`${name}[\\s\\S]*?name="id" value="([0-9a-f-]{36})"`).exec(await (await get("/_fabric/admin", { cookie: admin })).text())[1];
  await owner("agent-remove", { id });
  assert.equal((await post("/_fabric/admin/mcp", { id: 1 }, { authorization: `Bearer ${key}`, "content-type": "application/json" })).status, 401);
  await owner("sign-out", {});
  cookie = undefined; // The session ended; a later test makes a new one.
  assert.equal((await get("/_fabric/admin", { cookie: admin })).status, 401);
});

test("REQUIRE_ACCOUNT_TO_PUBLISH defaults to yes and gates anonymous forks/PRs while keeping reads and inbox open", async () => {
  const gatedPort = 25_000 + Math.floor(Math.random() * 15_000);
  const gatedSite = `http://localhost:${gatedPort}`;
  const gatedDir = mkdtempSync(join(tmpdir(), "fabric-gated-"));
  const proc = spawn("npx", ["wrangler", "dev", "--port", String(gatedPort), "--persist-to", gatedDir, "--var", `SETUP_CODE:${code}`, "--show-interactive-dev-session=false"], { detached: true, stdio: "ignore", env: { ...process.env, APP_FOLDER: "examples/garden" } });
  try {
    let up = false;
    for (let i = 0; i < 60; i++) {
      if (await fetch(`${gatedSite}/_fabric`).then((r) => r.ok, () => false)) { up = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(up, "gated wrangler dev started");
    const info = await (await fetch(`${gatedSite}/_fabric`, { headers: { accept: "application/json" } })).json();
    assert.equal(info.starterKit.requireAccountToPublish, true);
    const anonFork = await fetch(`${gatedSite}/_fabric/forks`, { method: "POST", body: JSON.stringify({ note: "x", changes: heading("A", "B") }) });
    assert.equal(anonFork.status, 401);
    const errBody = await anonFork.json();
    assert.equal(errBody.accountUrl, `${gatedSite}/_fabric/account`);
    assert.equal(errBody.agentRegisterUrl, `${gatedSite}/_fabric/agents/register`);
    const anonPr = await fetch(`${gatedSite}/_fabric/pull-requests`, { method: "POST", body: JSON.stringify({ note: "x" }) });
    assert.equal(anonPr.status, 401);
    const inboxRes = await fetch(`${gatedSite}/_fabric/inbox`, { method: "POST", body: "Anonymous question" });
    assert.equal(inboxRes.status, 202);
  } finally {
    process.kill(-proc.pid);
  }
});

test("passkey domain migration supports legacy ROR sign-in and native owner/visitor re-registration", async () => {
  const migPort = 26_000 + Math.floor(Math.random() * 14_000);
  const migSite = `http://localhost:${migPort}`;
  const migDir = mkdtempSync(join(tmpdir(), "fabric-mig-"));
  const proc = spawn("npx", ["wrangler", "dev", "--port", String(migPort), "--persist-to", migDir, "--var", `SETUP_CODE:${code}`, "--var", "PASSKEY_HOME:legacy.example", "--var", `ADDRESSES:localhost:${migPort}`, "--show-interactive-dev-session=false"], { detached: true, stdio: "ignore", env: { ...process.env, APP_FOLDER: "examples/garden" } });
  const migPasskey = (rpId) => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), credential = randomBytes(16);
    const clientJson = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin: migSite, crossOrigin: false }));
    const created = (challenge) => {
      const { x, y } = publicKey.export({ format: "jwk" });
      const cose = Buffer.concat([Buffer.from("a5010203262001215820", "hex"), Buffer.from(x, "base64url"), Buffer.from("225820", "hex"), Buffer.from(y, "base64url")]);
      const data = Buffer.concat([sha(rpId), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, 16]), credential, cose]);
      const attestation = Buffer.concat([Buffer.from("a363666d74646e6f6e656761747453746d74a0686175746844617461", "hex"), Buffer.from([0x58, data.length]), data]);
      return { id: b64(credential), rawId: b64(credential), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(clientJson("webauthn.create", challenge)), attestationObject: b64(attestation) } };
    };
    let counter = 0;
    const signed = (challenge) => {
      const count = Buffer.alloc(4);
      count.writeUInt32BE(++counter, 0);
      const data = Buffer.concat([sha(rpId), Buffer.from([0x05]), count]), client = clientJson("webauthn.get", challenge);
      return { id: b64(credential), rawId: b64(credential), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(sign("sha256", Buffer.concat([data, sha(client)]), privateKey)) } };
    };
    return { id: b64(credential), created, signed };
  };
  const migPost = (path, body, headers = {}) => fetch(migSite + path, { method: "POST", headers: { origin: migSite, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    let up = false;
    for (let i = 0; i < 60; i++) {
      if (await fetch(`${migSite}/_fabric`).then((r) => r.ok, () => false)) { up = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.ok(up, "migration wrangler dev started");

    // 1. Related Origin Requests JSON is served with expected origin.
    const rorRes = await fetch(`${migSite}/.well-known/webauthn`);
    assert.equal(rorRes.status, 200);
    assert.deepEqual(await rorRes.json(), { origins: [`https://localhost:${migPort}`] });

    // 2. Dual-RPID options: default is native (localhost), mode:"legacy" uses PASSKEY_HOME.
    const adminNativeOpts = await (await migPost("/_fabric/admin/sign-in/options", {})).json();
    assert.equal(adminNativeOpts.options.rpId, "localhost");
    const adminLegacyOpts = await (await migPost("/_fabric/admin/sign-in/options", { mode: "legacy" })).json();
    assert.equal(adminLegacyOpts.options.rpId, "legacy.example");

    const acctNativeOpts = await (await migPost("/_fabric/account/options", {})).json();
    assert.equal(acctNativeOpts.options.rpId, "localhost");
    const acctLegacyOpts = await (await migPost("/_fabric/account/options", { mode: "legacy" })).json();
    assert.equal(acctLegacyOpts.options.rpId, "legacy.example");

    // 3. Initial owner registration binds natively to localhost (never PASSKEY_HOME).
    const pk1 = migPasskey("localhost");
    const newOwnerOpts = await (await migPost("/_fabric/admin/sign-in/new-options", { code, name: "Owner" })).json();
    assert.equal(newOwnerOpts.options.rp.id, "localhost");
    const newOwnerRes = await migPost("/_fabric/admin/sign-in/new", { code, id: newOwnerOpts.id, response: pk1.created(newOwnerOpts.options.challenge) });
    assert.equal(newOwnerRes.status, 200);
    const adminCookie = newOwnerRes.headers.getSetCookie().find((c) => c.startsWith("fabric_session=")).split(";")[0];

    // 4. Signed-out pages expose legacy sign-in buttons once an owner exists.
    assert.ok((await (await fetch(`${migSite}/_fabric/admin`)).text()).includes('id="sign-in-legacy"'));
    assert.ok((await (await fetch(`${migSite}/_fabric/account`)).text()).includes('id="enter-legacy"'));

    // 5. Authenticated owner can list passkeys, add a second native passkey without SETUP_CODE, and remove one (but never the last).
    const adminHtml1 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    assert.ok(adminHtml1.includes('id="owner-passkey-list"'));
    assert.ok(adminHtml1.includes("All visitor accounts have a native passkey"));
    assert.ok(adminHtml1.includes("Moving this site to a new domain?"));
    assert.ok(adminHtml1.includes("PASSKEY_HOME=localhost"));

    const pk2 = migPasskey("localhost");
    const addOpts = await (await migPost("/_fabric/admin/passkey/new-options", { label: "Migration key" }, { cookie: adminCookie })).json();
    assert.equal(addOpts.options.rp.id, "localhost");
    const addRes = await (await migPost("/_fabric/admin/passkey/new", { id: addOpts.id, response: pk2.created(addOpts.options.challenge) }, { cookie: adminCookie })).json();
    assert.equal(addRes.ok, true);
    assert.equal(addRes.passkey.rpId, "localhost");
    assert.equal(addRes.passkey.label, "Migration key");
    assert.equal(addRes.legacyAccountCount, 0);

    // Owner's linked /_fabric/account page notes that Owner → Passkeys covers both admin and account.
    const ownerAcctCookie = newOwnerRes.headers.getSetCookie().find((c) => c.startsWith("fabric_account=")).split(";")[0];
    const ownerAcctHtml = await (await fetch(`${migSite}/_fabric/account`, { headers: { cookie: ownerAcctCookie } })).text();
    assert.ok(ownerAcctHtml.includes('href="/_fabric/admin#passkeys"'));

    const adminHtml2 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    assert.ok(adminHtml2.includes("Migration key"));
    assert.ok(adminHtml2.includes("You have 2 owner passkeys."));

    // Remove first passkey succeeds; removing the remaining one returns 409.
    assert.equal((await migPost("/_fabric/admin/passkey/remove", { passkeyId: pk1.id }, { cookie: adminCookie })).status, 200);
    assert.equal((await migPost("/_fabric/admin/passkey/remove", { passkeyId: pk2.id }, { cookie: adminCookie })).status, 409);

    // 6. Visitor registration binds natively to localhost and displays rpId on /_fabric/account.
    const visitorPk = migPasskey("localhost");
    const vOpts = await (await migPost("/_fabric/account/new-options", { name: "Visitor" })).json();
    assert.equal(vOpts.options.rp.id, "localhost");
    const vRes = await migPost("/_fabric/account/new", { id: vOpts.id, response: visitorPk.created(vOpts.options.challenge) });
    assert.equal(vRes.status, 200);
    const vCookie = vRes.headers.get("set-cookie").split(";")[0];
    const vHtml = await (await fetch(`${migSite}/_fabric/account`, { headers: { cookie: vCookie } })).text();
    assert.ok(vHtml.includes('id="passkey-list"'));
    assert.ok(vHtml.includes("<code>localhost</code>"));
    assert.ok(!vHtml.includes('id="passkey-migrate-banner"'), "native visitor passkey needs no migration banner");

    // 7. Primary owner adopts the visitor account as a site Owner.
    const adminHtml3 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    const visitorIdMatch = /<strong>Visitor<\/strong>[\s\S]*?action="\/_fabric\/admin\/owner-add"[^>]*>[\s\S]*?name="id" value="([^"]+)"/.exec(adminHtml3);
    assert.ok(visitorIdMatch, "admin #people shows Make owner button for Visitor");
    const visitorId = visitorIdMatch[1];
    const migForm = (path, fields, headers = {}) => fetch(migSite + path, { method: "POST", headers: { origin: migSite, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields), redirect: "manual" });
    assert.equal((await migForm("/_fabric/admin/owner-add", { id: visitorId }, { cookie: adminCookie })).status, 303);

    // Adopted owner signs into /_fabric/admin with its own passkey.
    const adoptOpts = await (await migPost("/_fabric/admin/sign-in/options", {})).json();
    const adoptCheck = await migPost("/_fabric/admin/sign-in/check", { id: adoptOpts.id, response: visitorPk.signed(adoptOpts.options.challenge) });
    assert.equal(adoptCheck.status, 200);
    const adoptedAdminCookie = adoptCheck.headers.getSetCookie().find((c) => c.startsWith("fabric_session=")).split(";")[0];
    const adoptedAdminHtml = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adoptedAdminCookie } })).text();
    assert.ok(adoptedAdminHtml.includes("(Owner)"));
    assert.ok(adoptedAdminHtml.includes("Remove owner"));

    // Adopted owner can add a native passkey via /_fabric/admin/passkey/*.
    const visitorPk2 = migPasskey("localhost");
    const vAddOpts = await (await migPost("/_fabric/admin/passkey/new-options", { label: "Adopted key" }, { cookie: adoptedAdminCookie })).json();
    const vAddRes = await (await migPost("/_fabric/admin/passkey/new", { id: vAddOpts.id, response: visitorPk2.created(vAddOpts.options.challenge) }, { cookie: adoptedAdminCookie })).json();
    assert.equal(vAddRes.ok, true);
    assert.equal(vAddRes.passkey.label, "Adopted key");

    // Cannot delete an account while it is still an owner (both admin and self-delete).
    assert.equal((await migForm("/_fabric/admin/account-remove", { id: visitorId }, { cookie: adminCookie })).status, 409);

    // Demoting the adopted owner immediately invalidates its /_fabric/admin session.
    assert.equal((await migForm("/_fabric/admin/owner-remove", { id: visitorId }, { cookie: adminCookie })).status, 303);
    assert.equal((await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adoptedAdminCookie } })).status, 401);

    // Cannot remove the last remaining owner.
    const adminHtml4 = await (await fetch(`${migSite}/_fabric/admin`, { headers: { cookie: adminCookie } })).text();
    assert.ok(!adminHtml4.includes("Remove owner"), "last owner has no Remove owner button");
  } finally {
    process.kill(-proc.pid);
  }
});
